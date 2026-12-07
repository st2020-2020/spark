package backend

import (
	"net/url"
	"slices"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"spark/server/internal/store"
)

func createTestProject(t *testing.T, client *apiClient, name string) string {
	t.Helper()
	return client.do("POST", "/projects", map[string]any{"name": name, "description": "", "focus_points": []string{}},
		uuid.NewString()).want(t, 201)["id"].(string)
}

func saveTestNote(t *testing.T, client *apiClient, text string, projects, tags []string) string {
	t.Helper()
	id := uuid.NewString()
	req := collectionInput(id, text)
	if projects != nil {
		req["project_ids"] = projects
	}
	if tags != nil {
		req["tag_ids"] = tags
	}
	client.do("POST", "/collections", req, uuid.NewString()).want(t, 201)
	return id
}

func listedIDs(t *testing.T, client *apiClient, path string) []string {
	t.Helper()
	var ids []string
	for _, item := range client.do("GET", path, nil, "").want(t, 200)["items"].([]any) {
		ids = append(ids, item.(map[string]any)["id"].(string))
	}
	return ids
}

func TestNavigationCountsMatchListScopes(t *testing.T) {
	app, base := testBackend(t)
	ctx := t.Context()
	owner := imageTestAccount(t, app, base, "counts-owner")
	other := imageTestAccount(t, app, base, "counts-other")
	project := createTestProject(t, owner, "Counted project")

	filedUnread := saveTestNote(t, owner, "filed and unread", []string{project}, nil)
	readUnfiled := saveTestNote(t, owner, "unfiled and read", nil, nil)
	owner.do("PUT", "/collections/"+readUnfiled+"/read", map[string]any{"read": true}, "").want(t, 200)
	suggested := saveTestNote(t, owner, "only a suggested project", nil, nil)
	if _, err := app.Pool.Exec(ctx, `INSERT INTO collection_projects(user_id,collection_id,project_id,decision)
		SELECT user_id,id,$2,'suggested' FROM collections WHERE id=$1`, suggested, project); err != nil {
		t.Fatal(err)
	}
	rejected := saveTestNote(t, owner, "project rejected", nil, nil)
	owner.do("PATCH", "/collections/"+rejected+"/projects", map[string]any{"base_decision_version": 1,
		"operations": []map[string]any{{"id": project, "action": "exclude"}}}, "").want(t, 200)
	trashed := saveTestNote(t, owner, "trashed and unread", nil, nil)
	owner.do("DELETE", "/collections/"+trashed, map[string]any{"base_resource_version": 1}, "").want(t, 200)
	purged := saveTestNote(t, owner, "purge requested", nil, nil)
	owner.do("DELETE", "/collections/"+purged, map[string]any{"base_resource_version": 1}, "").want(t, 200)
	var ownerID pgtype.UUID
	if err := app.Pool.QueryRow(ctx, "SELECT user_id FROM collections WHERE id=$1", purged).Scan(&ownerID); err != nil {
		t.Fatal(err)
	}
	err := pgx.BeginFunc(ctx, app.Pool, func(tx pgx.Tx) error {
		scoped := store.New(tx)
		if _, err := scoped.LockUserChanges(ctx, ownerID); err != nil {
			return err
		}
		_, err := scoped.RequestCollectionPurge(ctx, store.RequestCollectionPurgeParams{
			ID: idPG(uuid.NewString()), UserID: ownerID, CollectionID: idPG(purged), BaseResourceVersion: 2,
		})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	saveTestNote(t, other, "another account's unread note", nil, nil)

	counts := owner.do("GET", "/me/counts", nil, "").want(t, 200)
	want := map[string]struct {
		count float64
		path  string
		ids   []string
	}{
		"unread":       {3, "/collections?read=false", []string{filedUnread, suggested, rejected}},
		"unclassified": {3, "/collections?scope=unclassified", []string{readUnfiled, suggested, rejected}},
		"trash":        {1, "/collections?scope=trash", []string{trashed}},
	}
	for key, expected := range want {
		if counts[key] != expected.count {
			t.Fatalf("%s count = %v, want %v", key, counts[key], expected.count)
		}
		ids := listedIDs(t, owner, expected.path)
		slices.Sort(ids)
		slices.Sort(expected.ids)
		if !slices.Equal(ids, expected.ids) {
			t.Fatalf("%s list %v does not match the counted notes %v", key, ids, expected.ids)
		}
	}
	if theirs := other.do("GET", "/me/counts", nil, "").want(t, 200); theirs["unread"] != float64(1) ||
		theirs["unclassified"] != float64(1) || theirs["trash"] != float64(0) {
		t.Fatalf("counts leaked across accounts: %v", theirs)
	}
}

func TestProjectActivityFollowsFiledNotes(t *testing.T) {
	app, base := testBackend(t)
	ctx := t.Context()
	owner := imageTestAccount(t, app, base, "activity-owner")
	empty := createTestProject(t, owner, "Empty project")
	busy := createTestProject(t, owner, "Busy project")
	older := saveTestNote(t, owner, "older filed note", []string{busy}, nil)
	newer := saveTestNote(t, owner, "newer filed note", []string{busy}, nil)
	olderAt := time.Date(2026, 3, 1, 8, 0, 0, 0, time.UTC)
	newerAt := time.Date(2026, 3, 2, 8, 0, 0, 0, time.UTC)
	for id, at := range map[string]time.Time{older: olderAt, newer: newerAt} {
		if _, err := app.Pool.Exec(ctx, "UPDATE collection_projects SET updated_at=$1 WHERE collection_id=$2", at, id); err != nil {
			t.Fatal(err)
		}
	}
	activity := func(project string) any {
		t.Helper()
		return owner.do("GET", "/projects/"+project, nil, "").want(t, 200)["last_activity_at"]
	}
	wantActivity := func(step, project string, want time.Time) {
		t.Helper()
		got, _ := activity(project).(string)
		at, err := time.Parse(time.RFC3339Nano, got)
		if err != nil || !at.Equal(want) {
			t.Fatalf("%s: activity = %q, want %v", step, got, want)
		}
	}
	if got := activity(empty); got != nil {
		t.Fatalf("project without notes reported activity %v", got)
	}
	wantActivity("newest filing", busy, newerAt)
	owner.do("DELETE", "/collections/"+newer, map[string]any{"base_resource_version": 1}, "").want(t, 200)
	wantActivity("after trashing the newest note", busy, olderAt)
	owner.do("POST", "/collections/"+newer+"/restore", map[string]any{"base_resource_version": 2}, "").want(t, 200)
	wantActivity("after restoring it", busy, newerAt)
}

func TestProjectActivitySortPagesWithoutGaps(t *testing.T) {
	app, base := testBackend(t)
	ctx := t.Context()
	owner := imageTestAccount(t, app, base, "activity-sort")
	var created []string
	for _, name := range []string{"Alpha", "Bravo", "Charlie", "Delta", "Echo"} {
		created = append(created, createTestProject(t, owner, name))
	}
	// Alpha and Charlie receive notes at the same moment; Echo stays empty and sorts by its creation time.
	shared := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
	for _, filing := range []struct {
		project string
		at      time.Time
	}{{created[0], shared}, {created[2], shared}, {created[1], shared.Add(-time.Hour)}, {created[3], shared.Add(time.Hour)}} {
		note := saveTestNote(t, owner, "activity note", []string{filing.project}, nil)
		if _, err := app.Pool.Exec(ctx, "UPDATE collection_projects SET updated_at=$1 WHERE collection_id=$2", filing.at, note); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := app.Pool.Exec(ctx, "UPDATE projects SET created_at=$1 WHERE id=$2", shared.Add(-2*time.Hour), created[4]); err != nil {
		t.Fatal(err)
	}

	var seen []string
	var firstCursor string
	path := "/projects?state=active&sort=activity&limit=2"
	for range 4 {
		page := owner.do("GET", path, nil, "").want(t, 200)
		for _, item := range page["items"].([]any) {
			seen = append(seen, item.(map[string]any)["id"].(string))
		}
		next, ok := page["next_cursor"].(string)
		if !ok {
			break
		}
		if firstCursor == "" {
			firstCursor = next
		}
		path = "/projects?state=active&sort=activity&limit=2&cursor=" + url.QueryEscape(next)
	}
	tied := []string{created[0], created[2]}
	slices.Sort(tied)
	slices.Reverse(tied)
	want := []string{created[3], tied[0], tied[1], created[1], created[4]}
	if !slices.Equal(seen, want) {
		t.Fatalf("activity pages = %v, want %v", seen, want)
	}
	owner.do("GET", "/projects?state=active&sort=created&limit=2&cursor="+url.QueryEscape(firstCursor), nil, "").want(t, 400)

	byCreation := listedIDs(t, owner, "/projects?state=active")
	if !slices.Equal(byCreation, listedIDs(t, owner, "/projects?state=active&sort=created")) {
		t.Fatal("the default order differs from sort=created")
	}
	want = []string{created[3], created[2], created[1], created[0], created[4]}
	if !slices.Equal(byCreation, want) {
		t.Fatalf("creation order = %v, want %v", byCreation, want)
	}
}

func TestProjectOverviewSummarisesFiledNotes(t *testing.T) {
	app, base := testBackend(t)
	ctx := t.Context()
	owner := imageTestAccount(t, app, base, "overview-owner")
	other := imageTestAccount(t, app, base, "overview-other")
	project := createTestProject(t, owner, "Overview project")
	empty := createTestProject(t, owner, "Empty overview")
	var tags []string
	for _, name := range []string{"t1", "t2", "t3", "t4", "t5", "a-t6", "rejected-only"} {
		tags = append(tags, owner.do("POST", "/tags", map[string]string{"name": name}, uuid.NewString()).want(t, 201)["id"].(string))
	}
	// Filed notes: t1 three, t2 two, a-t6 one, t3..t5 one each. a-t6 also sits on an unfiled and a trashed
	// note; counting either would move it ahead of t2.
	first := saveTestNote(t, owner, "first filed", []string{project}, []string{tags[0], tags[1], tags[2], tags[6]})
	second := saveTestNote(t, owner, "second filed", []string{project}, []string{tags[0], tags[1], tags[3]})
	saveTestNote(t, owner, "third filed", []string{project}, []string{tags[0], tags[4], tags[5]})
	saveTestNote(t, owner, "not filed", nil, []string{tags[5]})
	trashed := saveTestNote(t, owner, "trashed filed", []string{project}, []string{tags[5]})
	owner.do("DELETE", "/collections/"+trashed, map[string]any{"base_resource_version": 1}, "").want(t, 200)
	if _, err := app.Pool.Exec(ctx, "UPDATE collection_tags SET decision='rejected' WHERE collection_id=$1 AND tag_id=$2", first, tags[6]); err != nil {
		t.Fatal(err)
	}
	owner.do("PUT", "/collections/"+second+"/read", map[string]any{"read": true}, "").want(t, 200)

	overview := owner.do("GET", "/projects/"+project+"/overview", nil, "").want(t, 200)
	if overview["unread_count"] != float64(2) {
		t.Fatalf("unread_count = %v, want 2", overview["unread_count"])
	}
	if overview["last_activity_at"] == nil {
		t.Fatal("overview of a project with notes has no last activity")
	}
	// Ties sort by name, so "rejected-only" would appear before t3 if its rejected link were counted.
	type counted struct {
		id    string
		count float64
	}
	want := []counted{{tags[0], 3}, {tags[1], 2}, {tags[5], 1}, {tags[2], 1}, {tags[3], 1}}
	var got []counted
	for _, item := range overview["top_tags"].([]any) {
		tag := item.(map[string]any)
		got = append(got, counted{tag["id"].(string), tag["collection_count"].(float64)})
	}
	if !slices.Equal(got, want) {
		t.Fatalf("top_tags = %v, want %v", got, want)
	}

	if emptyOverview := owner.do("GET", "/projects/"+empty+"/overview", nil, "").want(t, 200); emptyOverview["unread_count"] != float64(0) ||
		emptyOverview["last_activity_at"] != nil || len(emptyOverview["top_tags"].([]any)) != 0 {
		t.Fatalf("empty project overview = %v", emptyOverview)
	}
	other.do("GET", "/projects/"+project+"/overview", nil, "").want(t, 404)
	owner.do("GET", "/projects/"+uuid.NewString()+"/overview", nil, "").want(t, 404)
}
