package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"spark/apps/desktop/internal/api"
)

func TestSchemaV3ToV4MigrationPreservesV013PendingEditAndOutbox(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "spark-desktop.sqlite")
	origin := "http://127.0.0.1:56136"

	// Build a genuine v0.13 user_version=3 SQLite database (no ai_excluded column on outbox_items).
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(`
		CREATE TABLE outbox_items (
			id TEXT PRIMARY KEY,
			account_id TEXT NOT NULL,
			raw_text TEXT NOT NULL,
			intent TEXT NOT NULL DEFAULT '',
			original_url TEXT NOT NULL DEFAULT '',
			manual_title TEXT NOT NULL DEFAULT '',
			project_ids_json TEXT NOT NULL DEFAULT '[]',
			tag_ids_json TEXT NOT NULL DEFAULT '[]',
			idempotency_key TEXT NOT NULL,
			frozen_request_json TEXT NOT NULL DEFAULT '',
			state TEXT NOT NULL,
			ever_sent INTEGER NOT NULL DEFAULT 0,
			first_sent_at TEXT NOT NULL DEFAULT '',
			last_attempt_at TEXT NOT NULL DEFAULT '',
			next_retry_at TEXT NOT NULL DEFAULT '',
			attempt_count INTEGER NOT NULL DEFAULT 0,
			last_error_code TEXT NOT NULL DEFAULT '',
			last_error_message TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE outbox_attachments (
			id TEXT PRIMARY KEY, outbox_id TEXT NOT NULL, account_id TEXT NOT NULL, ord INTEGER NOT NULL,
			filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, local_path TEXT NOT NULL,
			upload_idempotency_key TEXT NOT NULL, upload_id TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT 'pending_local',
			upload_registered_at TEXT NOT NULL DEFAULT '', upload_expires_at TEXT NOT NULL DEFAULT '',
			grant_url TEXT NOT NULL DEFAULT '', grant_method TEXT NOT NULL DEFAULT '',
			grant_headers_json TEXT NOT NULL DEFAULT '{}', grant_expires_at TEXT NOT NULL DEFAULT '', last_error TEXT NOT NULL DEFAULT ''
		);
		CREATE TABLE cached_collections (
			account_id TEXT NOT NULL, id TEXT NOT NULL, display_title TEXT NOT NULL DEFAULT '', plain_text TEXT NOT NULL DEFAULT '',
			intent TEXT NOT NULL DEFAULT '', original_url TEXT NOT NULL DEFAULT '', primary_type TEXT NOT NULL DEFAULT 'text',
			read_at TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
			searchable_text TEXT NOT NULL DEFAULT '', summary_json TEXT NOT NULL, detail_json TEXT NOT NULL DEFAULT '',
			resource_version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (account_id, id)
		);
		CREATE TABLE cached_projects (account_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'active', collection_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '', raw_json TEXT NOT NULL, PRIMARY KEY (account_id, id));
		CREATE TABLE cached_tags (account_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, collection_count INTEGER NOT NULL DEFAULT 0, raw_json TEXT NOT NULL, PRIMARY KEY (account_id, id));
		CREATE TABLE prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE sync_state (origin TEXT NOT NULL, account_id TEXT NOT NULL, cursor TEXT NOT NULL DEFAULT '', initialized INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (origin, account_id));
		CREATE TABLE sync_tombstones (origin TEXT NOT NULL, account_id TEXT NOT NULL, id TEXT NOT NULL, deleted_version INTEGER NOT NULL DEFAULT 0, deleted_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (origin, account_id, id));
	` + pendingEditsDDL + `
		INSERT INTO outbox_items(id, account_id, raw_text, idempotency_key, state, created_at, updated_at)
			VALUES ('v013-outbox', 'acc-a', 'v0.13 离线新建', 'col-1234567890abcdef', 'local_saved', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
		INSERT INTO pending_edits(origin, account_id, collection_id, base_content_version, base_manual_title, has_manual_title, manual_title, idempotency_key, frozen_request_json, state, ever_sent, attempt_count, created_at, updated_at)
			VALUES ('http://127.0.0.1:56136', 'acc-a', 'legacy-col', 1, '旧标题', 1, 'v0.13 已保存未确认改稿', 'edit-1234567890abcdef', '{"base_content_version":1,"manual_title":"v0.13 已保存未确认改稿"}', 'pending', 1, 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
		PRAGMA user_version = 3;
	`); err != nil {
		t.Fatal(err)
	}
	_ = rawDB.Close()

	st, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatalf("v3->v4 migration failed: %v", err)
	}
	defer st.Close()

	var uv int
	if err := st.db.QueryRow(`PRAGMA user_version`).Scan(&uv); err != nil || uv != 4 {
		t.Fatalf("expected user_version=4, got %d (err=%v)", uv, err)
	}
	outItem, ok, err := st.GetOutboxItem("acc-a", "v013-outbox")
	if err != nil || !ok || outItem.RawText != "v0.13 离线新建" || outItem.AIExcluded {
		t.Fatalf("v0.13 outbox row corrupted after v4 migration: ok=%v item=%+v err=%v", ok, outItem, err)
	}
	pe, ok, err := st.GetPendingEdit(origin, "acc-a", "legacy-col")
	if err != nil || !ok || !pe.EverSent || pe.ManualTitle != "v0.13 已保存未确认改稿" {
		t.Fatalf("v0.13 pending_edit corrupted after v4 migration: ok=%v pe=%+v err=%v", ok, pe, err)
	}
}

func TestEditDraftIsolationPersistenceAndRichBoundary(t *testing.T) {
	dir := t.TempDir()
	origin := "http://127.0.0.1:56136"
	st, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 2, 8, 0, 0, 0, time.UTC)

	plain := samplePlainCollection("col-1", 2, "旧标题", "旧用途", "原正文")
	draft, saved, stale, err := st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base:              plain,
		BasePlainEditable: true,
		ManualTitle:       "暂存标题",
		Intent:            "旧用途",
		PlainText:         strPtr("第一段\n\n第二段"),
		DraftSessionID:    "sid-1",
		DraftSeq:          1,
	}, now)
	if err != nil || !saved || stale {
		t.Fatalf("save draft failed: saved=%v stale=%v err=%v", saved, stale, err)
	}
	if draft.BaseContentVersion != 2 || draft.PlainText != "第一段\n\n第二段" {
		t.Fatalf("unexpected draft: %+v", draft)
	}

	// Uncommitted drafts MUST NEVER appear in syncer's due pending_edits queue!
	due, err := st.ListDuePendingEdits(origin, "acc-a", now.Add(time.Hour))
	if err != nil || len(due) != 0 {
		t.Fatalf("uncommitted draft must not enter pending_edits queue: due=%+v err=%v", due, err)
	}

	// Rich-text note keeps body unchanged even if plain text were supplied, while saving title.
	rich := sampleRichCollection("rich-1", 3, "富标题", "旧用途")
	rdraft, saved, stale, err := st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base:              rich,
		BasePlainEditable: false,
		ManualTitle:       "富文本暂存标题",
		Intent:            "旧用途",
		PlainText:         strPtr("绝不能改富文本正文"),
		DraftSessionID:    "sid-r1",
		DraftSeq:          1,
	}, now)
	if err != nil || !saved || stale || rdraft.PlainText != "富文本" || rdraft.BasePlainEditable {
		t.Fatalf("rich draft boundary violated: saved=%v stale=%v rdraft=%+v err=%v", saved, stale, rdraft, err)
	}
	_ = st.Close()

	// Cold restart: draft persists and stays isolated by (origin, account_id, collection_id).
	reopened, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()

	gotA, ok, err := reopened.GetEditDraft(origin, "acc-a", "col-1")
	if err != nil || !ok || gotA.ManualTitle != "暂存标题" || gotA.PlainText != "第一段\n\n第二段" {
		t.Fatalf("reopened draft mismatch: ok=%v got=%+v err=%v", ok, gotA, err)
	}
	if _, okB, _ := reopened.GetEditDraft(origin, "acc-b", "col-1"); okB {
		t.Fatal("account B must not see account A's draft")
	}
	if _, okOrigin, _ := reopened.GetEditDraft("https://other.example.test", "acc-a", "col-1"); okOrigin {
		t.Fatal("different origin must not see draft")
	}
}

func TestEditDraftLateWritesRevertAndReopenedSessionFencing(t *testing.T) {
	origin := "http://127.0.0.1:56136"
	st, err := OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Date(2026, 12, 2, 8, 0, 0, 0, time.UTC)
	base := samplePlainCollection("col-race", 1, "原标题", "原用途", "原正文")

	// Interleaving 1a: seq=1 dirty -> seq=2 reverts to original -> late seq=1 arrives -> must stay clean!
	_, saved, _, err := st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "临时改动", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-1", DraftSeq: 1,
	}, now)
	if err != nil || !saved {
		t.Fatalf("seq=1 save failed: saved=%v err=%v", saved, err)
	}
	_, saved, _, err = st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "原标题", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-1", DraftSeq: 2,
	}, now.Add(time.Second))
	if err != nil || saved {
		t.Fatalf("seq=2 revert should clear draft: saved=%v err=%v", saved, err)
	}
	// Late seq=1 arrives AFTER seq=2 revert -> MUST be treated as stale and NOT resurrect dirty draft!
	_, saved, stale, err := st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "临时改动", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-1", DraftSeq: 1,
	}, now.Add(2*time.Second))
	if err != nil || saved || !stale {
		t.Fatalf("late seq=1 after seq=2 revert must be rejected as stale: saved=%v stale=%v err=%v", saved, stale, err)
	}
	if _, exists, _ := st.GetEditDraft(origin, "acc-a", "col-race"); exists {
		t.Fatal("late seq=1 resurrected reverted draft")
	}

	// Same session seq=3 still works if user keeps typing.
	_, saved, stale, err = st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "继续输入 seq3", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-1", DraftSeq: 3,
	}, now.Add(3*time.Second))
	if err != nil || !saved || stale {
		t.Fatalf("seq=3 in same session should succeed: saved=%v stale=%v err=%v", saved, stale, err)
	}

	// Interleaving 1b: User closes sid-1, reopens new editor sid-2 and types -> late PUT & DELETE from sid-1
	// MUST NOT overwrite or delete sid-2's newer draft!
	_, saved, stale, err = st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "新一轮 sid-2 输入", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-2", DraftSeq: 1,
	}, now.Add(4*time.Second))
	if err != nil || !saved || stale {
		t.Fatalf("sid-2 save failed: saved=%v stale=%v err=%v", saved, stale, err)
	}
	// Late PUT from sid-1 with higher seq=99 -> MUST be ignored because sid-1 was fenced when sid-2 took over!
	_, saved, stale, err = st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "迟到 sid-1 覆盖", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-1", DraftSeq: 99,
	}, now.Add(5*time.Second))
	if err != nil || saved || !stale {
		t.Fatalf("late sid-1 PUT must be fenced after sid-2 took over: saved=%v stale=%v err=%v", saved, stale, err)
	}
	// Late DELETE from sid-1 -> MUST NOT delete sid-2's draft!
	deleted, err := st.DiscardEditDraft(origin, "acc-a", "col-race", "sid-1", now.Add(6*time.Second))
	if err != nil || deleted {
		t.Fatalf("late sid-1 DELETE must not delete sid-2 draft: deleted=%v err=%v", deleted, err)
	}
	got, ok, _ := st.GetEditDraft(origin, "acc-a", "col-race")
	if !ok || got.ManualTitle != "新一轮 sid-2 输入" || got.DraftSessionID != "sid-2" {
		t.Fatalf("sid-2 draft was clobbered: ok=%v got=%+v", ok, got)
	}

	// Explicit commit (SavePendingEdit with DraftSessionID=sid-2) clears draft & permanently fences sid-2.
	_, changed, err := st.SavePendingEdit(origin, "acc-a", SaveEditInput{
		Base: base, ManualTitle: strPtr("正式提交标题"), DraftSessionID: "sid-2",
	}, now.Add(7*time.Second))
	if err != nil || !changed {
		t.Fatalf("commit failed: changed=%v err=%v", changed, err)
	}
	if _, exists, _ := st.GetEditDraft(origin, "acc-a", "col-race"); exists {
		t.Fatal("commit must clear edit_draft")
	}
	// Late PUT from sid-2 after commit MUST NOT resurrect edit_draft!
	_, saved, stale, err = st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "迟到复活", Intent: "原用途", PlainText: strPtr("原正文"),
		DraftSessionID: "sid-2", DraftSeq: 2,
	}, now.Add(8*time.Second))
	if err != nil || saved || !stale {
		t.Fatalf("late sid-2 PUT after commit must be stale: saved=%v stale=%v err=%v", saved, stale, err)
	}
}

func TestSaveDeletedAsNewNoteAtomicityCoexistingSourcesAndReceipt(t *testing.T) {
	origin := "http://127.0.0.1:56136"
	st, err := OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Date(2026, 12, 2, 8, 30, 0, 0, time.UTC)

	base := samplePlainCollection("col-del", 1, "原标题", "原用途", "原正文")
	// 1. User had an unsent pending edit AND a newer uncommitted edit_draft before cloud deletion!
	pe, _, err := st.SavePendingEdit(origin, "acc-a", SaveEditInput{
		Base: base, ManualTitle: strPtr("已点保存的旧标题"), PlainText: strPtr("  旧正文第一段\n\n旧正文第二段  "),
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	draft, _, _, err := st.SaveEditDraft(origin, "acc-a", SaveEditDraftInput{
		Base: base, BasePlainEditable: true, ManualTitle: "更新的未提交草稿标题", Intent: "新用途",
		PlainText: strPtr("更新草稿正文 https://user-confirmed.example.test/doc"), DraftSessionID: "sid-coexist", DraftSeq: 1,
	}, now.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	// Cloud deletes the collection -> pending_edit moves to deleted_conflict while edit_draft still coexists.
	if err := st.MarkEditDeletedConflict(origin, "acc-a", "col-del", pe.IdempotencyKey, "collection_in_trash", "已移入回收站", nil, now.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	pe, _, _ = st.GetPendingEdit(origin, "acc-a", "col-del")

	// Empty body MUST fail with ErrSaveAsNewEmptyBody and MUST NOT consume pending_edit or edit_draft!
	if _, _, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind: "pending_edit", SourceCollectionID: "col-del", ActionKey: "act-empty",
		ManualTitle: "仅标题", RawText: "   ",
	}, now.Add(3*time.Second)); !errors.Is(err, ErrSaveAsNewEmptyBody) {
		t.Fatalf("expected ErrSaveAsNewEmptyBody, got %v", err)
	}
	if _, ok, _ := st.GetPendingEdit(origin, "acc-a", "col-del"); !ok {
		t.Fatal("failed empty-body save-as-new must not consume pending_edit")
	}

	// Wrong generation guard MUST fail with ErrEditConflictStale without consuming either!
	if _, _, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind: "edit_draft", SourceCollectionID: "col-del", ActionKey: "act-stale-gen",
		ExpectedDraftSessionID: "sid-coexist", ExpectedDraftSeq: 99,
		ConfirmedDeleted: true, RawText: "valid body",
	}, now.Add(3*time.Second)); !errors.Is(err, ErrEditConflictStale) {
		t.Fatalf("expected ErrEditConflictStale on generation mismatch, got %v", err)
	}

	// Save pending_edit as new note -> MUST consume ONLY pending_edit and preserve coexisting edit_draft!
	bodyWithSpaces := "  旧正文第一段\n\n旧正文第二段  "
	item1, replayed, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind:               "pending_edit",
		SourceCollectionID:       "col-del",
		ActionKey:                "act-pe-1",
		ExpectedPendingUpdatedAt: pe.UpdatedAt.UTC().Format(time.RFC3339Nano),
		ManualTitle:              "已点保存的旧标题",
		Intent:                   "确认用途",
		RawText:                  bodyWithSpaces,
	}, now.Add(4*time.Second))
	if err != nil || replayed {
		t.Fatalf("save pending_edit as new failed: replayed=%v err=%v", replayed, err)
	}
	if item1.ID == "col-del" || !item1.AIExcluded || item1.OriginalURL != "" || len(item1.Attachments) != 0 || len(item1.ProjectIDs) != 0 || len(item1.TagIDs) != 0 {
		t.Fatalf("saved-as-new outbox violated text-only/ai_excluded invariants: %+v", item1)
	}
	// Verify frozen CollectionCreate JSON preserves ai_excluded=true, exact paragraphs & leading/trailing spaces, and NO deleted original_url!
	var frozen api.CollectionCreate
	if err := json.Unmarshal([]byte(item1.FrozenRequestJSON), &frozen); err != nil {
		t.Fatal(err)
	}
	if !frozen.AIExcluded || frozen.OriginalURL != nil || len(frozen.UploadIDs) != 0 || len(frozen.ProjectIDs) != 0 || len(frozen.TagIDs) != 0 || frozen.Document.PlainText() != bodyWithSpaces {
		t.Fatalf("frozen CollectionCreate mismatch: %+v plain=%q", frozen, frozen.Document.PlainText())
	}
	// pending_edit consumed, coexisting edit_draft STILL intact!
	if _, ok, _ := st.GetPendingEdit(origin, "acc-a", "col-del"); ok {
		t.Fatal("pending_edit should be consumed after save-as-new")
	}
	if stillDraft, ok, _ := st.GetEditDraft(origin, "acc-a", "col-del"); !ok || stillDraft.ManualTitle != "更新的未提交草稿标题" {
		t.Fatalf("saving pending_edit must NOT silently consume coexisting newer edit_draft: ok=%v draft=%+v", ok, stillDraft)
	}

	// Duplicate click with SAME action_key returns exact same outbox item (at most 1 note)!
	dupItem, replayed, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind: "pending_edit", SourceCollectionID: "col-del", ActionKey: "act-pe-1",
		ManualTitle: "已点保存的旧标题", RawText: bodyWithSpaces,
	}, now.Add(5*time.Second))
	if err != nil || !replayed || dupItem.ID != item1.ID {
		t.Fatalf("duplicate save-as-new must replay exact same item: replayed=%v id=%s want=%s err=%v", replayed, dupItem.ID, item1.ID, err)
	}
	// Second click with DIFFERENT action_key fails with ErrEditNotFound (source already consumed -> still only 1 row)!
	if _, _, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind: "pending_edit", SourceCollectionID: "col-del", ActionKey: "act-pe-2",
		ManualTitle: "已点保存的旧标题", RawText: bodyWithSpaces,
	}, now.Add(5*time.Second)); !errors.Is(err, ErrEditNotFound) {
		t.Fatalf("expected ErrEditNotFound for consumed source, got %v", err)
	}

	// Interleaving #3: If item1 enters needs_review and user discards it from outbox_items, replaying receipt
	// MUST NOT fabricate OutboxSynced!
	_ = st.MarkOutboxNeedsReview("acc-a", item1.ID, "err", "discard me", now.Add(6*time.Second))
	if err := st.DeleteOutboxItem("acc-a", item1.ID); err != nil {
		t.Fatal(err)
	}
	afterDiscard, replayed, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind: "pending_edit", SourceCollectionID: "col-del", ActionKey: "act-pe-1",
		ManualTitle: "已点保存的旧标题", RawText: bodyWithSpaces,
	}, now.Add(7*time.Second))
	if err != nil || !replayed || afterDiscard.State == OutboxSynced {
		t.Fatalf("discarded outbox item MUST NOT be falsely reported as synced on replay: replayed=%v item=%+v err=%v", replayed, afterDiscard, err)
	}

	// Now save the coexisting edit_draft as its own new note -> derives URL ONLY from user-confirmed body text!
	item2, replayed, err := st.SaveDeletedAsNewNote(origin, "acc-a", SaveDeletedAsNewInput{
		SourceKind:             "edit_draft",
		SourceCollectionID:     "col-del",
		ActionKey:              "act-draft-1",
		ExpectedDraftSessionID: draft.DraftSessionID,
		ExpectedDraftSeq:       draft.DraftSeq,
		ManualTitle:            draft.ManualTitle,
		Intent:                 draft.Intent,
		RawText:                draft.PlainText,
		ConfirmedDeleted:       true,
	}, now.Add(8*time.Second))
	if err != nil || replayed || item2.ID == item1.ID || item2.OriginalURL != "https://user-confirmed.example.test/doc" || !item2.AIExcluded {
		t.Fatalf("save edit_draft as new failed: replayed=%v item2=%+v err=%v", replayed, item2, err)
	}
	if _, stillDraft, _ := st.GetEditDraft(origin, "acc-a", "col-del"); stillDraft {
		t.Fatal("edit_draft should be consumed after save-as-new")
	}
}

func TestSaveDeletedAsNewNotePreservesDraftAboveDocumentNodeLimit(t *testing.T) {
	const origin, accountID, collectionID = "http://127.0.0.1:56136", "acc-a", "col-node-limit"
	st, err := OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)

	// 5,000 nonempty paragraphs plus their text nodes and the document root.
	atLimit := strings.Repeat("字\n", 4999)
	tooLarge := atLimit + "字"
	draft, saved, stale, err := st.SaveEditDraft(origin, accountID, SaveEditDraftInput{
		Base:              samplePlainCollection(collectionID, 1, "原笔记", "", "原正文"),
		BasePlainEditable: true, ManualTitle: "本机改稿", PlainText: &tooLarge,
		DraftSessionID: "node-limit", DraftSeq: 1,
	}, now)
	if err != nil || !saved || stale {
		t.Fatalf("could not store the draft: saved=%v stale=%v err=%v", saved, stale, err)
	}
	input := SaveDeletedAsNewInput{
		SourceKind: "edit_draft", SourceCollectionID: collectionID, ActionKey: "save-node-limit",
		ExpectedDraftSessionID: draft.DraftSessionID, ExpectedDraftSeq: draft.DraftSeq,
		ManualTitle: draft.ManualTitle, RawText: draft.PlainText, ConfirmedDeleted: true,
	}
	if _, _, err := st.SaveDeletedAsNewNote(origin, accountID, input, now.Add(time.Second)); err == nil || !strings.Contains(err.Error(), "合并") {
		t.Fatalf("expected an actionable error for a 10,001-node document, got %v", err)
	}
	if items, err := st.ListOutbox(accountID, 10); err != nil || len(items) != 0 {
		t.Fatalf("over-limit save left %d outbox items: %v", len(items), err)
	}
	preserved, ok, err := st.GetEditDraft(origin, accountID, collectionID)
	if err != nil || !ok || preserved.PlainText != tooLarge || preserved.DraftSeq != draft.DraftSeq {
		t.Fatalf("over-limit save did not preserve the original draft: found=%v err=%v", ok, err)
	}

	// Removing the last character leaves the final paragraph empty, for exactly 10,000 nodes.
	input.RawText = atLimit
	item, replayed, err := st.SaveDeletedAsNewNote(origin, accountID, input, now.Add(2*time.Second))
	if err != nil || replayed {
		t.Fatalf("the 10,000-node preview should save once: replayed=%v err=%v", replayed, err)
	}
	var frozen api.CollectionCreate
	if err := json.Unmarshal([]byte(item.FrozenRequestJSON), &frozen); err != nil {
		t.Fatal(err)
	}
	if frozen.Document.PlainText() != atLimit || len(frozen.Document.Content.Content) != 5000 {
		t.Fatal("the queued document did not preserve the shortened preview and its final empty paragraph")
	}
	if items, err := st.ListOutbox(accountID, 10); err != nil || len(items) != 1 || items[0].ID != item.ID {
		t.Fatalf("expected exactly one outbox item, got %d: %v", len(items), err)
	}
}
