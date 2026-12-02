package backend

import (
	"context"
	"maps"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
	"spark/server/internal/purgearchive"
)

func desktopEditLogin(client *apiClient, email string, enable bool) apiResponse {
	headers := map[string]string{}
	if enable {
		headers["X-Spark-Desktop-Capabilities"] = "collections:edit"
	}
	return client.withHeaders("POST", "/desktop/login", map[string]string{
		"email": email, "password": "test-password-12345",
	}, "", headers)
}

func TestDesktopCollectionEditRequiresExplicitPasswordLogin(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "desktop-edit-login")
	target := uuid.NewString()
	owner.do("POST", "/collections", collectionInput(target, "original paragraph"), uuid.NewString()).want(t, 201)
	client := newClient(t, app, base)
	path := "/collections/" + target
	input := map[string]any{"base_content_version": 1, "manual_title": "desktop edited title"}
	legacy := desktopEditLogin(client, "desktop-edit-login@example.test", false)
	paired := exchangeTestDesktop(client, approveTestDesktop(t, owner))
	issued := desktopEditLogin(client, "desktop-edit-login@example.test", true)
	editor := extensionHeaders(t, issued)
	if saved := client.withHeaders("PATCH", path, input, uuid.NewString(), editor).want(t, 200); saved["manual_title"] != "desktop edited title" || saved["content_version"] != float64(2) {
		t.Fatal("the explicitly authorized session did not save the edit")
	}
	current := client.withHeaders("GET", "/desktop/session", nil, "", editor).want(t, 200)
	if issued.body["can_edit"] != true || current["can_edit"] != true || current["expires_at"] != issued.body["expires_at"] {
		t.Fatal("the issued session did not report the scope with its original expiry")
	}

	for _, restricted := range []apiResponse{legacy, paired} {
		auth := extensionHeaders(t, restricted)
		if session := client.withHeaders("GET", "/desktop/session", nil, "", auth).want(t, 200); session["can_edit"] != false {
			t.Fatal("existing read/capture session gained editing permission")
		}
		client.withHeaders("GET", path, nil, "", auth).want(t, 200)
		client.withHeaders("POST", "/collections", collectionInput(uuid.NewString(), "a new desktop capture"), uuid.NewString(), auth).want(t, 201)
		auth["X-Spark-Desktop-Capabilities"] = "collections:edit"
		extensionError(t, client.withHeaders("PATCH", path, input, uuid.NewString(), auth), 403, "desktop_scope_forbidden")
	}
	extensionError(t, owner.withHeaders("PATCH", path, input, uuid.NewString(), editor), 400, "mixed_credentials")
	extensionError(t, client.withHeaders("POST", "/desktop/login", map[string]string{
		"email": "desktop-edit-login@example.test", "password": "test-password-12345",
	}, "", map[string]string{"X-Spark-Desktop-Capabilities": "collections:edit, other:edit"}), 400, "invalid_request")
	extensionError(t, client.withHeaders("PATCH", path+"/projects", input, uuid.NewString(), editor), 403, "desktop_scope_forbidden")
	extensionError(t, client.withHeaders("PATCH", path, input, "", editor), 400, "invalid_request")
	extensionError(t, client.withHeaders("PATCH", path, input, "short", editor), 400, "invalid_request")
}

func TestDesktopCollectionEditReplaysOneRevisionAndCurrentContent(t *testing.T) {
	app, base := testBackend(t)
	app.Config.URLExtractEnabled = true
	owner := signedExportAccount(t, app, base, "desktop-edit-replay")
	client := newClient(t, app, base)
	auth := extensionHeaders(t, desktopEditLogin(client, "desktop-edit-replay@example.test", true))
	target, key := uuid.NewString(), uuid.NewString()
	path := "/collections/" + target
	initial := collectionInput(target, "first paragraph")
	initial["original_url"] = "https://desktop-edit.example.test/resource"
	owner.do("POST", "/collections", initial, uuid.NewString()).want(t, 201)
	cursor := desktopSyncPage(t, client, auth, "", 30)["cursor"].(string)
	input := map[string]any{"base_content_version": 1, "document": textDocument("edited paragraph")}

	// Lose the successful response and retry the exact edit with the same key.
	first := client.withHeaders("PATCH", path, input, key, auth)
	saved := first.want(t, 200)
	replayed := client.withHeaders("PATCH", "/collections/"+strings.ToUpper(target), input, key, auth)
	if replayed.header.Get("Idempotent-Replayed") != "true" ||
		!equalJSON(replayed.want(t, 200), saved) || saved["content_version"] != float64(2) {
		t.Fatal("the original key did not acknowledge the saved edit")
	}
	if saved["original_url"] != initial["original_url"] || saved["intent"] != initial["intent"] {
		t.Fatal("omitted fields changed during the edit")
	}
	changedInput := maps.Clone(input)
	changedInput["base_content_version"] = 2
	extensionError(t, client.withHeaders("PATCH", path, changedInput, key, auth), 409, "idempotency_mismatch")

	sameParagraph := textDocument("edited paragraph")
	sameParagraph["content"] = map[string]any{"type": "doc", "content": []any{
		map[string]any{"type": "paragraph", "content": []any{
			map[string]any{"type": "text", "text": "edited "}, map[string]any{"type": "text", "text": "paragraph", "marks": []any{}},
		}},
	}}
	unchanged := client.withHeaders("PATCH", path, map[string]any{"base_content_version": 2, "document": sameParagraph}, uuid.NewString(), auth).want(t, 200)
	if !equalJSON(unchanged, saved) {
		t.Fatal("equivalent paragraph text rewrote the document or version")
	}
	page := desktopSyncPage(t, client, auth, cursor, 1)
	if changes := page["changes"].([]any); len(changes) != 1 || page["has_more"] != false ||
		changes[0].(map[string]any)["resource_version"] != saved["resource_version"] {
		t.Fatalf("expected exactly one journaled edit: %v", page)
	}
	var revisions, jobs, receipts int
	err := app.Pool.QueryRow(t.Context(), `SELECT
		(SELECT count(*) FROM collection_revisions WHERE user_id=$1 AND collection_id=$2),
		(SELECT count(*) FROM river_job WHERE kind='spark_extract_url' AND args->>'collection_id'=$2::uuid::text),
		(SELECT count(*) FROM idempotency_keys WHERE user_id=$1 AND operation=$3 AND response_json='null'::jsonb)`,
		owner.uid, target, "PATCH /api/v1"+path).Scan(&revisions, &jobs, &receipts)
	if err != nil || revisions != 2 || jobs != 2 || receipts != 2 {
		t.Fatalf("want one revision and River job for the edit and two small acknowledgments, got revisions=%d jobs=%d receipts=%d: %v", revisions, jobs, receipts, err)
	}

	cloud := owner.do("PATCH", path, map[string]any{"base_content_version": 2, "intent": "newer cloud value"}, "").want(t, 200)
	current := client.withHeaders("PATCH", path, input, key, auth)
	if current.header.Get("Idempotent-Replayed") != "true" || !equalJSON(current.want(t, 200), cloud) {
		t.Fatal("a replay returned the stale collection instead of the current one")
	}
	if _, err := app.Pool.Exec(t.Context(), `UPDATE idempotency_keys SET expires_at=now()-interval '1 second'
		WHERE user_id=$1 AND operation=$2 AND key=$3`, owner.uid, "PATCH /api/v1"+path, key); err != nil {
		t.Fatal(err)
	}
	conflict := client.withHeaders("PATCH", path, input, key, auth)
	extensionError(t, conflict, 409, "content_conflict")
	if conflict.body["error"].(map[string]any)["details"].(map[string]any)["current_content_version"] != float64(3) {
		t.Fatal("the expired receipt did not fall back to the current version check")
	}
}

func TestDesktopCollectionEditPreservesRichTextAndUnsentFields(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "desktop-edit-fields")
	client := newClient(t, app, base)
	auth := extensionHeaders(t, desktopEditLogin(client, "desktop-edit-fields@example.test", true))
	project := projectForNote(t, owner.apiClient, "Manual filing")
	tag := owner.do("POST", "/tags", map[string]string{"name": "Manual tag"}, uuid.NewString()).want(t, 201)["id"].(string)
	objects, _, storage := newUploadStorageFixture(t)
	app.Assets = storage

	id := uuid.NewString()
	original := collectionInput(id, "synthetic formatted paragraph")
	rich := original["document"].(map[string]any)["content"].(map[string]any)["content"].([]any)[0].(map[string]any)
	rich["content"].([]any)[0].(map[string]any)["marks"] = []any{
		map[string]any{"type": "bold"},
		map[string]any{"type": "link", "attrs": map[string]string{"href": "https://desktop-edit.example.test/formatted"}},
	}
	original["upload_ids"] = []string{confirmedImageTestUpload(t, app, owner.uid, objects), confirmedImageTestUpload(t, app, owner.uid, objects)}
	original["project_ids"], original["tag_ids"] = []string{project}, []string{tag}
	saved := owner.do("POST", "/collections", original, uuid.NewString()).want(t, 201)
	path := "/collections/" + id
	attachments := saved["attachments"].([]any)
	reversed := []any{attachments[1].(map[string]any)["id"], attachments[0].(map[string]any)["id"]}
	webEdit := map[string]any{"base_content_version": 1, "attachment_ids": reversed, "intent": "cloud purpose"}
	extensionError(t, owner.withHeaders("PATCH", path, webEdit, "", map[string]string{"Origin": "https://foreign.example.test"}), 403, "csrf_failed")
	extensionError(t, owner.withHeaders("PATCH", path, webEdit, "", map[string]string{"X-CSRF-Token": "invalid"}), 403, "csrf_failed")
	web := owner.do("PATCH", path, webEdit, "").want(t, 200)
	native := map[string]any{"base_content_version": 1, "manual_title": "offline title"}
	stale := client.withHeaders("PATCH", path, native, uuid.NewString(), auth)
	extensionError(t, stale, 409, "content_conflict")
	native["base_content_version"] = 2
	for field, value := range map[string]any{"original_url": "", "upload_ids": []string{}, "attachment_ids": []string{}} {
		forbidden := maps.Clone(native)
		forbidden[field] = value
		extensionError(t, client.withHeaders("PATCH", path, forbidden, uuid.NewString(), auth), 403, "desktop_scope_forbidden")
	}
	unknown := maps.Clone(native)
	unknown["project_ids"] = []string{}
	extensionError(t, client.withHeaders("PATCH", path, unknown, uuid.NewString(), auth), 422, "validation_failed")
	nullAttachmentOrder := maps.Clone(native)
	nullAttachmentOrder["attachment_ids"] = nil
	extensionError(t, client.withHeaders("PATCH", path, nullAttachmentOrder, uuid.NewString(), auth), 422, "validation_failed")
	flatten := maps.Clone(native)
	flatten["document"] = textDocument("replacement would lose the rich text")
	extensionError(t, client.withHeaders("PATCH", path, flatten, uuid.NewString(), auth), 422, "desktop_document_unsupported")
	after := client.withHeaders("PATCH", path, native, uuid.NewString(), auth).want(t, 200)
	for _, field := range []string{"document", "intent", "attachments", "projects", "tags", "original_url", "decision_version"} {
		if !equalJSON(after[field], web[field]) {
			t.Fatalf("desktop title edit changed Web's %s", field)
		}
	}
	if after["manual_title"] != native["manual_title"] || after["content_version"] != float64(3) {
		t.Fatal("desktop did not update the title on the inspected version")
	}

	plainID := uuid.NewString()
	owner.do("POST", "/collections", collectionInput(plainID, "a plain note without a source URL"), uuid.NewString()).want(t, 201)
	plainPath := "/collections/" + plainID
	for _, unsupported := range []any{saved["document"], textDocument("an inline\nline break")} {
		extensionError(t, client.withHeaders("PATCH", plainPath, map[string]any{
			"base_content_version": 1, "document": unsupported,
		}, uuid.NewString(), auth), 422, "desktop_document_unsupported")
	}
	plain := map[string]any{"schema_version": 1, "content": map[string]any{"type": "doc", "content": []any{
		map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": "  项目备忘  "}}},
		map[string]any{"type": "paragraph"},
		map[string]any{"type": "paragraph", "content": []any{map[string]any{"type": "text", "text": "See https://desktop-edit.example.test/literal"}}},
	}}}
	edited := client.withHeaders("PATCH", plainPath, map[string]any{
		"base_content_version": 1, "document": plain, "intent": "",
	}, uuid.NewString(), auth).want(t, 200)
	if edited["original_url"] != "" || edited["intent"] != "" || !equalJSON(edited["document"], plain) {
		t.Fatal("editing a plain paragraph derived a source URL or failed to clear the purpose")
	}
}

func TestDesktopCollectionEditReplayCannotReachTrashedOrPurgedContent(t *testing.T) {
	app, base := testBackend(t)
	app.Config.PurgeEnabled = true
	owner := signedExportAccount(t, app, base, "desktop-edit-deletion")
	signedExportAccount(t, app, base, "desktop-edit-other")
	client := newClient(t, app, base)
	auth := extensionHeaders(t, desktopEditLogin(client, "desktop-edit-deletion@example.test", true))
	other := extensionHeaders(t, desktopEditLogin(client, "desktop-edit-other@example.test", true))
	target, key := uuid.NewString(), uuid.NewString()
	path := "/collections/" + target
	owner.do("POST", "/collections", collectionInput(target, "synthetic to be cleared"), uuid.NewString()).want(t, 201)
	input := map[string]any{"base_content_version": 1, "manual_title": "outline to be cleared"}
	edited := client.withHeaders("PATCH", path, input, key, auth).want(t, 200)
	extensionError(t, client.withHeaders("PATCH", path, input, key, other), 404, "not_found")
	trashed := owner.do("DELETE", path, map[string]any{"base_resource_version": edited["resource_version"]}, "").want(t, 200)
	extensionError(t, client.withHeaders("PATCH", path, input, key, auth), 409, "collection_in_trash")
	owner.do("POST", path+"/purge", map[string]any{"base_resource_version": trashed["resource_version"]}, uuid.NewString()).want(t, 202)
	extensionError(t, client.withHeaders("PATCH", path, input, key, auth), 410, "collection_purged")
	extensionError(t, client.withHeaders("PATCH", path, input, key, other), 404, "not_found")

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
	checkPurgeEventually(t, "physical purge of desktop-edited note", func() bool {
		return owner.do("GET", path+"/purge", nil, "").want(t, 200)["status"] == "completed"
	})
	extensionError(t, client.withHeaders("PATCH", path, input, key, auth), 410, "collection_purged")
	extensionError(t, client.withHeaders("PATCH", path, input, key, other), 404, "not_found")
	var hasReceipt bool
	if err := app.Pool.QueryRow(t.Context(), `SELECT EXISTS (SELECT FROM idempotency_keys
		WHERE user_id=$1 AND operation=$2)`, owner.uid, "PATCH /api/v1"+path).Scan(&hasReceipt); err != nil || hasReceipt {
		t.Fatalf("permanent cleanup kept the desktop editing receipt: %v", err)
	}
	client.withHeaders("DELETE", "/desktop/session", nil, "", auth).want(t, 204)
	extensionError(t, client.withHeaders("PATCH", path, input, key, auth), 401, "desktop_session_expired")
}

func TestDesktopCollectionEditSerializesDuplicateAndRechecksRevocation(t *testing.T) {
	app, base := testBackend(t)
	owner := signedExportAccount(t, app, base, "desktop-edit-race")
	client := newClient(t, app, base)
	auth := extensionHeaders(t, desktopEditLogin(client, "desktop-edit-race@example.test", true))
	target, key := uuid.NewString(), uuid.NewString()
	path := "/collections/" + target
	owner.do("POST", "/collections", collectionInput(target, "concurrent edit fixture"), uuid.NewString()).want(t, 201)
	input := map[string]any{"base_content_version": 1, "intent": "details from the first edit"}
	patch := func() apiResponse {
		return client.withHeaders("PATCH", path, input, key, auth)
	}
	ctx := t.Context()
	holdEdit := func() (<-chan apiResponse, func()) {
		t.Helper()
		tx, err := app.Pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = tx.Rollback(context.Background()) })
		var blocker int32
		if err := tx.QueryRow(ctx, `SELECT pg_backend_pid() FROM user_change_counters
			WHERE user_id=$1 FOR UPDATE`, owner.uid).Scan(&blocker); err != nil {
			t.Fatal(err)
		}
		result := make(chan apiResponse, 1)
		go func() { result <- patch() }()
		checkPurgeEventually(t, "desktop edit waiting on account lock", func() bool {
			var waiting bool
			if err := app.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM pg_stat_activity
				WHERE $1=ANY(pg_blocking_pids(pid)))`, blocker).Scan(&waiting); err != nil {
				t.Fatal(err)
			}
			return waiting
		})
		return result, func() {
			t.Helper()
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
		}
	}
	first, release := holdEdit()
	busy := patch()
	extensionError(t, busy, 409, "operation_in_progress")
	if busy.header.Get("Retry-After") == "" {
		t.Fatal("concurrent retry did not supply a retry interval")
	}
	release()
	original := (<-first).want(t, 200)

	retry, release := holdEdit()
	client.withHeaders("DELETE", "/desktop/session", nil, "", auth).want(t, 204)
	release()
	extensionError(t, <-retry, 401, "desktop_session_expired")
	readback := owner.do("GET", path, nil, "").want(t, 200)
	if readback["content_version"] != float64(2) || readback["resource_version"] != original["resource_version"] {
		t.Fatal("concurrent or revoked retry changed the saved note")
	}
	renewed := extensionHeaders(t, desktopEditLogin(client, "desktop-edit-race@example.test", true))
	replayed := client.withHeaders("PATCH", path, input, key, renewed)
	if replayed.header.Get("Idempotent-Replayed") != "true" || !equalJSON(replayed.want(t, 200), original) {
		t.Fatal("the same account could not recover the original acknowledgment after signing in again")
	}
}
