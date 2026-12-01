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
	expired := app.signSyncCursor(owner.uid, collectionSyncCursor{Observed: &syncCheckpoint{}}, time.Now().Add(-syncCursorLifetime-time.Hour))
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

func TestDesktopSyncRejectsRollbackOfAnAlreadyObservedFutureChange(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "desktop-sync-tail")
	device := newClient(t, app, base)
	auth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, owner)))
	id := uuid.NewString()
	path := "/collections/" + id
	owner.do("POST", "/collections", collectionInput(id, "note in the older backup"), uuid.NewString()).want(t, 201)
	start := desktopSyncPage(t, device, auth, "", 1)["cursor"].(string)
	edited := owner.do("PATCH", path, map[string]any{"base_content_version": 1, "manual_title": "before the delete"}, "").want(t, 200)
	tombstone := owner.do("DELETE", path, map[string]any{"base_resource_version": edited["resource_version"]}, "").want(t, 200)
	page := desktopSyncPage(t, device, auth, start, 1)
	items := page["changes"].([]any)
	if len(items) != 1 || page["has_more"] != true {
		t.Fatalf("first page should advance before the raw delete event: %v", page)
	}
	item := items[0].(map[string]any)
	if item["action"] != "delete" || item["resource_version"] != tombstone["resource_version"] {
		t.Fatalf("undersized page did not reflect the already observed delete: %v", item)
	}
	observed := page["cursor"].(string)

	// Restore the checkpoint after the edit. It keeps the first page's raw
	// position and anchor but has lost the later delete already sent to Mac.
	if _, err := app.Pool.Exec(t.Context(), `DELETE FROM change_events WHERE user_id=$1 AND seq=3`, owner.uid); err != nil {
		t.Fatal(err)
	}
	if _, err := app.Pool.Exec(t.Context(), `UPDATE user_change_counters SET last_seq=2 WHERE user_id=$1`, owner.uid); err != nil {
		t.Fatal(err)
	}
	if _, err := app.Pool.Exec(t.Context(), `UPDATE collections SET deleted_at=NULL,purge_after=NULL,resource_version=2
		WHERE user_id=$1 AND id=$2`, owner.uid, id); err != nil {
		t.Fatal(err)
	}
	read := func(cursor string) apiResponse {
		return device.withHeaders("GET", desktopSyncPath+"?cursor="+url.QueryEscape(cursor), nil, "", auth)
	}
	extensionError(t, read(observed), 410, "sync_cursor_expired")

	// Advance the new timeline to the same high watermark with a different
	// event. Comparing the sequence number alone would again miss the fork.
	owner.do("PATCH", path, map[string]any{"base_content_version": 2, "manual_title": "after the backup"}, "").want(t, 200)
	extensionError(t, read(observed), 410, "sync_cursor_expired")
	cut := desktopSyncPage(t, device, auth, "", 30)["cursor"].(string)
	read(cut).want(t, 200)
}

func TestDesktopSyncDropsHiddenImageSuggestionsAfterConsentChange(t *testing.T) {
	for _, policy := range []struct {
		name, method, path string
		body               map[string]bool
	}{
		{"withdraw image consent", "PUT", "/me/image-analysis", map[string]bool{"enabled": false}},
		{"disable text AI", "PATCH", "/me/preferences", map[string]bool{"ai_enabled": false}},
	} {
		t.Run(policy.name, func(t *testing.T) {
			app, base := testBackend(t)
			ctx := t.Context()
			web, uid, objects, _ := setupImageOrganization(t, app, base)
			owner := exportAccount{web, uid}
			owner.do("PATCH", "/me/preferences", map[string]any{"ai_enabled": true, "consent_version": textImageConsentVersion}, "").want(t, 200)

			manual := projectForNote(t, owner.apiClient, "User selected project")
			suggested := projectForNote(t, owner.apiClient, "Image suggested project")
			cid := uuid.NewString()
			body := collectionInput(cid, "synthetic note and picture")
			body["project_ids"] = []string{manual}
			body["upload_ids"] = []string{confirmedImageTestUpload(t, app, uid, objects)}
			saved := owner.do("POST", "/collections", body, uuid.NewString()).want(t, 201)
			attachment := saved["attachments"].([]any)[0].(map[string]any)["id"].(string)
			run := uuid.NewString()
			if _, err := app.Pool.Exec(ctx, `INSERT INTO organization_runs
				(id,user_id,collection_id,content_version,user_policy_version,collection_policy_version,image_user_policy_version,status,applied_at)
				SELECT $3,u.id,c.id,c.content_version,u.ai_policy_version,c.ai_policy_version,u.image_policy_version,'succeeded',now()
				FROM collections c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1 AND c.id=$2`, uid, cid, run); err != nil {
				t.Fatal(err)
			}
			evidence := []map[string]string{{"source_id": "image_text:" + attachment, "quote": "synthetic image quote"}}
			if _, err := app.Pool.Exec(ctx, `INSERT INTO collection_projects
				(user_id,collection_id,project_id,decision,reason,evidence,project_version,run_id)
				VALUES ($1,$2,$3,'suggested','synthetic image reason',$4,1,$5)`, uid, cid, suggested, jsonBytes(evidence), run); err != nil {
				t.Fatal(err)
			}
			unrelated := uuid.NewString()
			owner.do("POST", "/collections", collectionInput(unrelated, "unrelated owner note"), uuid.NewString()).want(t, 201)
			other := signedExportAccount(t, app, base, "desktop-sync-other-policy")
			other.do("POST", "/collections", collectionInput(uuid.NewString(), "another account's note"), uuid.NewString()).want(t, 201)
			device := newClient(t, app, base)
			auth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, owner)))
			otherAuth := extensionHeaders(t, exchangeTestDesktop(device, approveTestDesktop(t, other)))
			cursor := desktopSyncPage(t, device, auth, "", 30)["cursor"].(string)
			otherCursor := desktopSyncPage(t, device, otherAuth, "", 30)["cursor"].(string)
			active := device.withHeaders("GET", "/collections", nil, "", auth).want(t, 200)["items"].([]any)
			found := false
			for _, item := range active {
				row := item.(map[string]any)
				if row["id"] != cid || row["has_suggestion"] != true || len(row["projects"].([]any)) != 2 {
					continue
				}
				for _, item := range row["projects"].([]any) {
					link := item.(map[string]any)
					if link["project_id"] == suggested && link["decision"] == "suggested" {
						found = equalJSON(link["evidence"], evidence)
					}
				}
			}
			if !found {
				t.Fatal("fixture did not expose the image suggestion and quote before withdrawal")
			}

			owner.do(policy.method, policy.path, policy.body, "").want(t, 200)
			readback := owner.do("GET", "/collections/"+cid, nil, "").want(t, 200)
			if readback["has_suggestion"] != false || len(readback["projects"].([]any)) != 1 {
				t.Fatalf("Web still showed the revoked image suggestion: %v", readback["projects"])
			}
			page := desktopSyncPage(t, device, auth, cursor, 30)
			changes := page["changes"].([]any)
			if len(changes) != 1 {
				t.Fatalf("expected only the affected note in the desktop update: %v", changes)
			}
			change := changes[0].(map[string]any)
			collection := change["collection"].(map[string]any)
			projects := collection["projects"].([]any)
			if change["id"] != cid || change["action"] != "upsert" || collection["has_suggestion"] != false || len(projects) != 1 ||
				projects[0].(map[string]any)["project_id"] != manual || projects[0].(map[string]any)["decision"] != "manual" ||
				change["resource_version"].(float64) <= saved["resource_version"].(float64) ||
				readback["decision_version"] != saved["decision_version"] {
				t.Fatalf("desktop retained invalid evidence or changed the user decision: %v", change)
			}
			owner.do(policy.method, policy.path, policy.body, "").want(t, 200)
			next := desktopSyncPage(t, device, auth, page["cursor"].(string), 30)
			if len(next["changes"].([]any)) != 0 ||
				len(desktopSyncPage(t, device, otherAuth, otherCursor, 30)["changes"].([]any)) != 0 {
				t.Fatal("repeat withdrawal or another account produced extra changes")
			}
		})
	}
}
