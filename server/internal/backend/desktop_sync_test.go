package backend

import (
	"context"
	"net/url"
	"os"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"spark/server/internal/purgearchive"
)

const desktopSyncPath = "/sync/changes"

func desktopSyncPage(t *testing.T, client *apiClient, auth map[string]string, cursor string, limit int) map[string]any {
	t.Helper()
	path := desktopSyncPath + "?limit=" + strconv.Itoa(limit)
	if cursor != "" {
		path += "&cursor=" + url.QueryEscape(cursor)
	}
	return client.withHeaders("GET", path, nil, "", auth).want(t, 200)
}

func TestDesktopSyncTracksChangesAcrossRebuildAndPurge(t *testing.T) {
	app, base := testBackend(t)
	app.Config.PurgeEnabled = true
	owner := signedExportAccount(t, app, base, "desktop-sync-owner")
	other := signedExportAccount(t, app, base, "desktop-sync-other")
	device := newClient(t, app, base)
	auth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, owner)))
	otherAuth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, other)))
	save := func(account exportAccount, text string) string {
		t.Helper()
		id := uuid.NewString()
		account.do("POST", "/collections", collectionInput(id, text), uuid.NewString()).want(t, 201)
		return id
	}
	old := save(owner, "synthetic old material")
	recent := save(owner, "synthetic recently saved note")
	foreign := save(other, "another account's synthetic note")
	tag := owner.do("POST", "/tags", map[string]string{"name": "Synthetic tag"}, uuid.NewString()).want(t, 201)["id"].(string)
	watermark := desktopSyncPage(t, device, auth, "", 1)
	cursor := watermark["cursor"].(string)
	if len(watermark["changes"].([]any)) != 0 || watermark["has_more"] != false || cursor == "" {
		t.Fatalf("initial sync did not return an empty high-watermark page: %v", watermark)
	}
	extensionError(t, device.withHeaders("GET", desktopSyncPath+"?cursor="+url.QueryEscape(cursor), nil, "", otherAuth), 400, "invalid_cursor")
	extensionError(t, owner.do("GET", desktopSyncPath, nil, ""), 401, "desktop_session_expired")
	extensionError(t, owner.withHeaders("GET", desktopSyncPath, nil, "", auth), 400, "mixed_credentials")
	extAuth := extensionHeaders(t, exchangeTestExtension(device, approveTestExtension(t, owner)))
	extensionError(t, device.withHeaders("GET", desktopSyncPath, nil, "", extAuth), 401, "desktop_session_expired")
	extensionError(t, device.withHeaders("POST", "/collections/lookup-url",
		map[string]string{"original_url": "https://example.test/"}, "", auth), 403, "desktop_scope_forbidden")

	// Enumerate an initial page, then edit, file, delete and create before
	// reading its continuation. The journal must close the scan window.
	list := device.withHeaders("GET", "/collections?limit=1", nil, "", auth).want(t, 200)
	local := map[string]map[string]any{}
	storeListPage := func(page map[string]any) {
		t.Helper()
		for _, item := range page["items"].([]any) {
			row := item.(map[string]any)
			local[row["id"].(string)] = row
		}
	}
	storeListPage(list)
	if local[recent] == nil || local[old] != nil {
		t.Fatal("fixture should place the old note outside the first page")
	}
	skipCursor := list["next_cursor"].(string)

	project := projectForNote(t, owner.apiClient, "Synthetic project")
	oldPath, recentPath := "/collections/"+old, "/collections/"+recent
	owner.do("PATCH", oldPath, map[string]any{"base_content_version": 1, "manual_title": "Updated older title"}, "").want(t, 200)
	owner.do("PATCH", oldPath+"/projects", map[string]any{"base_decision_version": 1,
		"operations": []map[string]string{{"id": project, "action": "include"}}}, "").want(t, 200)
	owner.do("PATCH", oldPath+"/tags", map[string]any{"base_decision_version": 2,
		"operations": []map[string]string{{"id": tag, "action": "include"}}}, "").want(t, 200)
	owner.do("DELETE", recentPath, map[string]int{"base_resource_version": 1}, "").want(t, 200)
	newID := save(owner, "synthetic note created during rebuild")
	storeListPage(device.withHeaders("GET", "/collections?limit=1&cursor="+url.QueryEscape(skipCursor), nil, "", auth).want(t, 200))

	var firstPage bool
	for i := 0; ; i++ {
		if i >= 12 {
			t.Fatal("sync pagination did not reach the current high watermark")
		}
		page := desktopSyncPage(t, device, auth, cursor, 1)
		next := page["cursor"].(string)
		chunks := page["changes"].([]any)
		if i == 0 {
			firstPage = len(chunks) == 0 && page["has_more"] == true && next != cursor
		}
		for _, item := range chunks {
			entry := item.(map[string]any)
			id := entry["id"].(string)
			if id == foreign {
				t.Fatal("a foreign resource entered the sync feed")
			}
			if entry["action"] == "delete" {
				if _, exists := entry["collection"]; exists {
					t.Fatal("a tombstone included collection content")
				}
				delete(local, id)
				continue
			}
			row := entry["collection"].(map[string]any)
			if row["id"] != id || row["resource_version"] != entry["resource_version"] {
				t.Fatalf("collection and sync version disagree: %v", entry)
			}
			local[id] = row
		}
		cursor = next
		if page["has_more"] == false {
			break
		}
	}
	if !firstPage || len(local) != 2 || local[recent] != nil || local[newID] == nil || local[old]["display_title"] != "Updated older title" {
		t.Fatalf("rebuild plus catch-up diverged from the active list: %v", local)
	}
	if projects := local[old]["projects"].([]any); len(projects) != 1 || projects[0].(map[string]any)["project_id"] != project {
		t.Fatalf("sync lost a manual project decision: %v", projects)
	}
	if tags := local[old]["tags"].([]any); len(tags) != 1 || tags[0].(map[string]any)["tag_id"] != tag {
		t.Fatalf("sync lost an explicit tag decision: %v", tags)
	}

	verifyChange := func(action, id string) map[string]any {
		t.Helper()
		page := desktopSyncPage(t, device, auth, cursor, 30)
		cursor = page["cursor"].(string)
		changes := page["changes"].([]any)
		if len(changes) != 1 {
			t.Fatalf("expected one current change, got %v", changes)
		}
		entry := changes[0].(map[string]any)
		if _, hasSummary := entry["collection"]; entry["id"] != id || entry["action"] != action ||
			hasSummary != (action == "upsert") {
			t.Fatalf("unexpected %s for %s: %v", action, id, entry)
		}
		return entry
	}
	// A stale upsert is already in the history when the note enters trash.
	// Reading across both changes must not expose its earlier content.
	owner.do("PUT", oldPath+"/read", map[string]bool{"read": true}, "").want(t, 200)
	detail := owner.do("GET", oldPath, nil, "").want(t, 200)
	trashed := owner.do("DELETE", oldPath, map[string]any{"base_resource_version": detail["resource_version"]}, "").want(t, 200)
	gone := verifyChange("delete", old)
	restored := owner.do("POST", oldPath+"/restore", map[string]any{"base_resource_version": trashed["resource_version"]}, "").want(t, 200)
	back := verifyChange("upsert", old)
	if back["resource_version"].(float64) <= gone["resource_version"].(float64) {
		t.Fatal("restored version did not advance beyond its tombstone")
	}

	trashed = owner.do("DELETE", oldPath, map[string]any{"base_resource_version": restored["resource_version"]}, "").want(t, 200)
	owner.do("POST", oldPath+"/purge", map[string]any{"base_resource_version": trashed["resource_version"]}, uuid.NewString()).want(t, 202)
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	archive, err := purgearchive.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = archive.Close() })
	worker, err := StartPurgeWorker(context.Background(), app.Pool, archive, nil, pgtype.Timestamptz{})
	if err != nil {
		t.Fatal(err)
	}
	stopImageTestWorker(t, worker)
	checkPurgeEventually(t, "permanent deletion during a desktop disconnect", func() bool {
		return owner.do("GET", oldPath+"/purge", nil, "").want(t, 200)["status"] == "completed"
	})
	purged := verifyChange("delete", old)
	if purged["resource_version"].(float64) <= back["resource_version"].(float64) {
		t.Fatal("permanent deletion must send a newer tombstone")
	}
	other.do("GET", "/collections/"+foreign, nil, "").want(t, 200)
	device.withHeaders("DELETE", "/desktop/session", nil, "", auth).want(t, 204)
	extensionError(t, device.withHeaders("GET", desktopSyncPath+"?cursor="+url.QueryEscape(cursor), nil, "", auth), 401, "desktop_session_expired")
}

func TestDesktopSyncTracksChangesToAssociatedNames(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "desktop-sync-renames")
	device := newClient(t, app, base)
	auth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, owner)))

	project := projectForNote(t, owner.apiClient, "Old synthetic project")
	tag := owner.do("POST", "/tags", map[string]string{"name": "Old synthetic tag"}, uuid.NewString()).want(t, 201)["id"].(string)
	req := collectionInput(uuid.NewString(), "note with manual associations")
	req["project_ids"], req["tag_ids"] = []string{project}, []string{tag}
	note := owner.do("POST", "/collections", req, uuid.NewString()).want(t, 201)
	cursor := desktopSyncPage(t, device, auth, "", 30)["cursor"].(string)

	owner.do("PATCH", "/projects/"+project, map[string]any{"base_version": 1, "name": "New synthetic project"}, "").want(t, 200)
	owner.do("PATCH", "/tags/"+tag, map[string]string{"expected_name": "Old synthetic tag", "name": "New synthetic tag"}, "").want(t, 200)
	page := desktopSyncPage(t, device, auth, cursor, 30)
	items := page["changes"].([]any)
	if len(items) != 1 {
		t.Fatalf("renaming associated names did not refresh the existing note: %v", items)
	}
	change := items[0].(map[string]any)
	current := change["collection"].(map[string]any)
	projectRow := current["projects"].([]any)[0].(map[string]any)
	tagRow := current["tags"].([]any)[0].(map[string]any)
	if change["id"] != note["id"] || projectRow["name"] != "New synthetic project" || tagRow["path"] != "New synthetic tag" ||
		projectRow["decision"] != "manual" || tagRow["decision"] != "manual" ||
		change["resource_version"].(float64) <= note["resource_version"].(float64) {
		t.Fatalf("sync did not publish current names and preserve decisions: %v", change)
	}
	id := note["id"].(string)
	if detail := owner.do("GET", "/collections/"+id, nil, "").want(t, 200); detail["decision_version"] != note["decision_version"] {
		t.Fatal("renaming an association's label changed the stored decision version")
	}
}

func TestDesktopSyncRejectsExpiredAndDiscontinuousCursors(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "desktop-sync-history")
	device := newClient(t, app, base)
	auth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, owner)))
	save := func() {
		t.Helper()
		owner.do("POST", "/collections", collectionInput(uuid.NewString(), "synthetic synchronization history"), uuid.NewString()).want(t, 201)
	}
	save()
	start := desktopSyncPage(t, device, auth, "", 30)["cursor"].(string)
	expired := app.signSyncCursor(owner.uid, collectionSyncCursor{}, time.Now().Add(-syncCursorLifetime-time.Hour))
	read := func(cursor string) apiResponse {
		t.Helper()
		return device.withHeaders("GET", desktopSyncPath+"?cursor="+url.QueryEscape(cursor), nil, "", auth)
	}
	extensionError(t, read(expired), 410, "sync_cursor_expired")
	for _, raw := range []string{"", "not-signed", "broken%ZZ", start + "&cursor=" + start} {
		extensionError(t, device.withHeaders("GET", desktopSyncPath+"?cursor="+raw, nil, "", auth), 400, "invalid_cursor")
	}

	save()
	save()
	save()
	// Simulate retaining a later part of history while losing one event in
	// between. First page is continuous, but it cannot acknowledge the gap.
	if _, err := app.Pool.Exec(t.Context(), `DELETE FROM change_events
		WHERE user_id=$1 AND seq=(SELECT last_seq-1 FROM user_change_counters WHERE user_id=$1)`, owner.uid); err != nil {
		t.Fatal(err)
	}
	page := desktopSyncPage(t, device, auth, start, 1)
	if page["has_more"] != true || len(page["changes"].([]any)) != 1 {
		t.Fatalf("continuous prefix did not page correctly: %v", page)
	}
	extensionError(t, read(page["cursor"].(string)), 410, "sync_cursor_expired")
	rebuilt := desktopSyncPage(t, device, auth, "", 30)["cursor"].(string)
	if fresh := read(rebuilt).want(t, 200); len(fresh["changes"].([]any)) != 0 || fresh["has_more"] != false {
		t.Fatalf("new high-watermark needs no unavailable history: %v", fresh)
	}
	// A server restored to an old timeline can reuse an event's sequence.
	// The old signed checkpoint must still be rejected.
	if _, err := app.Pool.Exec(t.Context(), `UPDATE change_events SET created_at=created_at+interval '1 second'
		WHERE user_id=$1 AND seq=(SELECT last_seq FROM user_change_counters WHERE user_id=$1)`, owner.uid); err != nil {
		t.Fatal(err)
	}
	extensionError(t, read(rebuilt), 410, "sync_cursor_expired")
	reused := desktopSyncPage(t, device, auth, "", 30)["cursor"].(string)
	if _, err := app.Pool.Exec(t.Context(), `UPDATE user_change_counters SET last_seq=last_seq-1 WHERE user_id=$1`, owner.uid); err != nil {
		t.Fatal(err)
	}
	extensionError(t, read(reused), 410, "sync_cursor_expired")
	if _, err := app.Pool.Exec(t.Context(), `UPDATE users SET status='disabled' WHERE id=$1`, owner.uid); err != nil {
		t.Fatal(err)
	}
	extensionError(t, read(start), 401, "desktop_session_expired")
}
