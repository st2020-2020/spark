package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"spark/apps/desktop/internal/api"
)

func strPtr(s string) *string { return &s }

func samplePlainCollection(id string, ver int, title, intent, body string) api.Collection {
	doc := api.BuildPlainParagraphDocument(body)
	return api.Collection{
		ID:              id,
		DisplayTitle:    title,
		ManualTitle:     title,
		Intent:          intent,
		Document:        &doc,
		PlainText:       body,
		OriginalURL:     "https://example.test/orig",
		ContentVersion:  ver,
		ResourceVersion: int64(ver * 10),
		Attachments:     []api.Attachment{{ID: "att-1", Filename: "pic.png"}},
		CreatedAt:       "2026-12-01T00:00:00Z",
		UpdatedAt:       "2026-12-01T00:00:00Z",
	}
}

func sampleRichCollection(id string, ver int, title, intent string) api.Collection {
	doc := api.SparkDocument{
		SchemaVersion: 1,
		Content: api.DocumentRoot{
			Type: "doc",
			Content: []api.BlockNode{{
				Type: "paragraph",
				Content: []api.InlineNode{
					{Type: "text", Text: "富文本", Marks: []api.TextMark{{Type: "bold"}}},
				},
			}},
		},
	}
	return api.Collection{
		ID:              id,
		DisplayTitle:    title,
		ManualTitle:     title,
		Intent:          intent,
		Document:        &doc,
		PlainText:       "富文本",
		ContentVersion:  ver,
		ResourceVersion: int64(ver * 10),
		CreatedAt:       "2026-12-01T00:00:00Z",
		UpdatedAt:       "2026-12-01T00:00:00Z",
	}
}

func TestSchemaV2ToV3MigrationPreservesExistingData(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "spark-desktop.sqlite")

	// Seed a genuine v0.12 user_version=2 SQLite database before opening with v0.13 Store.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(schemaSQL); err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(`
		ALTER TABLE cached_collections ADD COLUMN resource_version INTEGER NOT NULL DEFAULT 0;
		CREATE TABLE sync_state (
			origin TEXT NOT NULL, account_id TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '',
			initialized INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (origin, account_id)
		);
		CREATE TABLE sync_tombstones (
			origin TEXT NOT NULL, account_id TEXT NOT NULL, id TEXT NOT NULL,
			deleted_version INTEGER NOT NULL DEFAULT 0, deleted_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (origin, account_id, id)
		);
		INSERT INTO sync_state(origin, account_id, cursor, initialized, updated_at)
			VALUES ('http://127.0.0.1:56134', 'acc-a', 'cur-1', 1, '2026-12-01T00:00:00Z');
		INSERT INTO outbox_items(id, account_id, raw_text, idempotency_key, state, created_at, updated_at)
			VALUES ('old-draft', 'acc-a', 'v0.12 离线原稿', 'col-1234567890abcdef', 'local_saved', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
		PRAGMA user_version = 2;
	`); err != nil {
		t.Fatal(err)
	}
	_ = rawDB.Close()

	st, err := OpenWithOrigin(dir, "http://127.0.0.1:56134")
	if err != nil {
		t.Fatalf("upgrade open failed: %v", err)
	}
	defer st.Close()

	var uv int
	if err := st.db.QueryRow(`PRAGMA user_version`).Scan(&uv); err != nil || uv != 4 {
		t.Fatalf("expected user_version=4, got %d (err=%v)", uv, err)
	}
	item, ok, err := st.GetOutboxItem("acc-a", "old-draft")
	if err != nil || !ok || item.RawText != "v0.12 离线原稿" {
		t.Fatalf("expected v0.12 outbox preserved, got ok=%v item=%+v err=%v", ok, item, err)
	}
	ss, err := st.GetSyncState("http://127.0.0.1:56134", "acc-a")
	if err != nil || !ss.Initialized || ss.Cursor != "cur-1" {
		t.Fatalf("expected v0.12 sync_state preserved, got %+v err=%v", ss, err)
	}
}

func TestSavePendingEditChangedFieldsOnlyAndRestartPersistence(t *testing.T) {
	dir := t.TempDir()
	origin := "http://127.0.0.1:56134"
	st, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	base := samplePlainCollection("col-1", 3, "旧标题", "旧用途", "第一段\n\n第二段")

	// Only change manual_title to "" (explicit clear) and keep intent/body unchanged.
	saved, changed, err := st.SavePendingEdit(origin, "acc-a", SaveEditInput{
		Base:        base,
		ManualTitle: strPtr(""),
		Intent:      strPtr("旧用途"),
		PlainText:   strPtr("第一段\n\n第二段"),
	}, now)
	if err != nil || !changed {
		t.Fatalf("save failed: changed=%v err=%v", changed, err)
	}
	if !saved.HasManualTitle || saved.ManualTitle != "" || saved.HasIntent || saved.HasDocument {
		t.Fatalf("expected only manual_title changed to empty string, got %+v", saved)
	}

	var frozen map[string]any
	if err := json.Unmarshal([]byte(saved.FrozenRequestJSON), &frozen); err != nil {
		t.Fatal(err)
	}
	if int(frozen["base_content_version"].(float64)) != 3 {
		t.Fatalf("unexpected base_content_version: %+v", frozen)
	}
	if v, ok := frozen["manual_title"]; !ok || v != "" {
		t.Fatalf("expected manual_title=\"\" in frozen json, got %+v", frozen)
	}
	for _, forbidden := range []string{"intent", "document", "original_url", "attachment_ids", "upload_ids", "project_ids", "tag_ids"} {
		if _, exists := frozen[forbidden]; exists {
			t.Fatalf("frozen PATCH JSON must not include %q: %s", forbidden, saved.FrozenRequestJSON)
		}
	}

	// Whitespace-only multi-paragraph edit on note with URL/attachment must preserve paragraphs & spaces.
	wsBody := "   \n\n  "
	saved2, changed, err := st.SavePendingEdit(origin, "acc-a", SaveEditInput{
		Base:      base,
		PlainText: strPtr(wsBody),
	}, now.Add(time.Second))
	if err != nil || !changed {
		t.Fatalf("whitespace edit failed: changed=%v err=%v", changed, err)
	}
	var upd api.CollectionUpdate
	if err := json.Unmarshal([]byte(saved2.FrozenRequestJSON), &upd); err != nil {
		t.Fatal(err)
	}
	if upd.Document == nil || upd.Document.PlainText() != wsBody {
		t.Fatalf("whitespace paragraphs collapsed: got %q want %q", upd.Document.PlainText(), wsBody)
	}
	_ = st.Close()

	// Reopen DB (cold restart) and verify persistence & account/origin isolation.
	reopened, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()

	gotA, ok, err := reopened.GetPendingEdit(origin, "acc-a", "col-1")
	if err != nil || !ok || gotA.PlainText != wsBody || !gotA.HasManualTitle || gotA.ManualTitle != "" {
		t.Fatalf("reopened draft mismatch: ok=%v got=%+v err=%v", ok, gotA, err)
	}
	if _, okB, _ := reopened.GetPendingEdit(origin, "acc-b", "col-1"); okB {
		t.Fatal("account B must never see account A's pending edit")
	}
	if _, okOtherOrigin, _ := reopened.GetPendingEdit("https://other.example.test", "acc-a", "col-1"); okOtherOrigin {
		t.Fatal("different origin must never see pending edit")
	}

	// Reverting all fields back to base removes the unsent draft cleanly.
	_, changed, err = reopened.SavePendingEdit(origin, "acc-a", SaveEditInput{
		Base:        base,
		ManualTitle: strPtr("旧标题"),
		Intent:      strPtr("旧用途"),
		PlainText:   strPtr("第一段\n\n第二段"),
	}, now.Add(2*time.Second))
	if err != nil || changed {
		t.Fatalf("expected revert to delete draft with changed=false, got changed=%v err=%v", changed, err)
	}
	if _, stillThere, _ := reopened.GetPendingEdit(origin, "acc-a", "col-1"); stillThere {
		t.Fatal("reverted draft should have been deleted")
	}
}

func TestSavePendingEditRichDocumentGuardAndInFlightLock(t *testing.T) {
	st, err := OpenWithOrigin(t.TempDir(), "http://127.0.0.1:56134")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	rich := sampleRichCollection("rich-1", 2, "富标题", "旧用途")

	// Reject body edit on rich doc.
	if _, _, err := st.SavePendingEdit("", "acc-a", SaveEditInput{
		Base:      rich,
		PlainText: strPtr("覆盖正文"),
	}, now); !errors.Is(err, ErrRichDocumentReadOnly) {
		t.Fatalf("expected ErrRichDocumentReadOnly, got %v", err)
	}

	// Allow title + intent edit on rich doc without document field.
	saved, changed, err := st.SavePendingEdit("", "acc-a", SaveEditInput{
		Base:        rich,
		ManualTitle: strPtr("新富标题"),
		Intent:      strPtr("新用途"),
	}, now)
	if err != nil || !changed || saved.HasDocument {
		t.Fatalf("expected title/intent edit on rich doc to succeed, got changed=%v saved=%+v err=%v", changed, saved, err)
	}

	// Once claimed for sync, further edits are locked with ErrEditInFlight.
	claimed, ok, err := st.ClaimEditForSync("", "acc-a", "rich-1", now.Add(time.Second))
	if err != nil || !ok {
		t.Fatalf("claim failed: ok=%v err=%v", ok, err)
	}
	if _, _, err := st.SavePendingEdit("", "acc-a", SaveEditInput{
		Base:        rich,
		ManualTitle: strPtr("并发覆写"),
	}, now.Add(2*time.Second)); !errors.Is(err, ErrEditInFlight) {
		t.Fatalf("expected ErrEditInFlight while syncing, got %v", err)
	}

	// After MarkEditSent + retry backoff (pending with ever_sent=1), still locked.
	if _, err := st.MarkEditSent("", "acc-a", "rich-1", claimed.IdempotencyKey, now.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := st.MarkEditRetry("", "acc-a", "rich-1", claimed.IdempotencyKey, "net", "timeout", now.Add(10*time.Second), now.Add(4*time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := st.SavePendingEdit("", "acc-a", SaveEditInput{
		Base:        rich,
		ManualTitle: strPtr("已发出后再改"),
	}, now.Add(5*time.Second)); !errors.Is(err, ErrEditInFlight) {
		t.Fatalf("expected ErrEditInFlight when ever_sent=1, got %v", err)
	}
}

func TestResolvePendingEditReapplyCASAndRichDocGuard(t *testing.T) {
	st, err := OpenWithOrigin(t.TempDir(), "http://127.0.0.1:56134")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	base := samplePlainCollection("col-c", 1, "标题 v1", "用途 v1", "正文 v1")

	saved, _, err := st.SavePendingEdit("", "acc-a", SaveEditInput{
		Base:        base,
		ManualTitle: strPtr("本机标题"),
		PlainText:   strPtr("本机正文"),
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	cloudRichV2 := sampleRichCollection("col-c", 2, "云端富标题 v2", "用途 v1")
	if err := st.MarkEditConflict("", "acc-a", "col-c", saved.IdempotencyKey, cloudRichV2, "content_conflict", "云端已更新", now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}

	// Stale version fails with ErrEditConflictStale.
	if _, _, err := st.ResolvePendingEditReapply("", "acc-a", "col-c", 1, true, false, false, EditPending, now.Add(2*time.Second)); !errors.Is(err, ErrEditConflictStale) {
		t.Fatalf("expected ErrEditConflictStale, got %v", err)
	}
	// Attempting to keep local plain body over rich cloud doc fails with ErrRichDocumentReadOnly.
	if _, _, err := st.ResolvePendingEditReapply("", "acc-a", "col-c", 2, true, false, true, EditPending, now.Add(2*time.Second)); !errors.Is(err, ErrRichDocumentReadOnly) {
		t.Fatalf("expected ErrRichDocumentReadOnly when cloud became rich, got %v", err)
	}
	// Keeping title only succeeds with fresh idempotency key and base_content_version=2.
	reapplied, changed, err := st.ResolvePendingEditReapply("", "acc-a", "col-c", 2, true, false, false, EditPending, now.Add(3*time.Second))
	if err != nil || !changed {
		t.Fatalf("reapply title only failed: changed=%v err=%v", changed, err)
	}
	if reapplied.BaseContentVersion != 2 || reapplied.IdempotencyKey == saved.IdempotencyKey || reapplied.HasDocument || !reapplied.HasManualTitle {
		t.Fatalf("unexpected reapplied edit: %+v", reapplied)
	}
}
