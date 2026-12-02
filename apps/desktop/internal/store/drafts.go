package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"spark/apps/desktop/internal/api"
)

var (
	ErrSaveAsNewEmptyBody  = errors.New("正文不能为空，请先在预览中补写正文后再另存为新笔记，或直接复制本机改稿。")
	ErrSaveAsNewNotDeleted = errors.New("仅在云端原笔记已删除且无法提交时支持另存为新笔记。")
)

// EditDraft represents a locally auto-saved, uncommitted edit draft for an existing
// cloud collection. Strictly scoped by (origin, account_id, collection_id) and NEVER
// submitted to cloud until the user explicitly saves.
type EditDraft struct {
	Origin              string    `json:"origin,omitempty"`
	AccountID           string    `json:"account_id"`
	CollectionID        string    `json:"collection_id"`
	BaseContentVersion  int       `json:"base_content_version"`
	BaseResourceVersion int64     `json:"base_resource_version,omitempty"`
	BaseManualTitle     string    `json:"base_manual_title"`
	BaseIntent          string    `json:"base_intent"`
	BasePlainText       string    `json:"base_plain_text"`
	BaseOriginalURL     string    `json:"base_original_url,omitempty"`
	BaseHasAttachments  bool      `json:"base_has_attachments,omitempty"`
	BasePlainEditable   bool      `json:"base_plain_editable"`
	ManualTitle         string    `json:"manual_title"`
	Intent              string    `json:"intent"`
	PlainText           string    `json:"plain_text"`
	DraftSessionID      string    `json:"draft_session_id"`
	DraftSeq            int64     `json:"draft_seq"`
	CreatedAt           time.Time `json:"created_at"`
	UpdatedAt           time.Time `json:"updated_at"`
}

// SaveEditDraftInput captures an auto-saved uncommitted draft snapshot from NoteEditor.
type SaveEditDraftInput struct {
	Base              api.Collection
	BasePlainEditable bool
	ManualTitle       string
	Intent            string
	PlainText         *string
	DraftSessionID    string
	DraftSeq          int64
}

// SaveDeletedAsNewInput captures user-confirmed text for saving an unsubmittable
// deleted local draft as a brand-new offline outbox note (with ai_excluded=true).
type SaveDeletedAsNewInput struct {
	SourceKind               string // "pending_edit" or "edit_draft"
	SourceCollectionID       string
	ActionKey                string
	ExpectedPendingUpdatedAt string // optional generation guard for pending_edit
	ExpectedDraftSessionID   string // optional generation guard for edit_draft
	ExpectedDraftSeq         int64  // optional generation guard for edit_draft
	ManualTitle              string
	Intent                   string
	RawText                  string
	ConfirmedDeleted         bool
	InitialState             OutboxState
}

func fenceDraftSessionTx(tx *sql.Tx, origin, accountID, collectionID, draftSessionID string, minSeq int64, now time.Time) error {
	sid := strings.TrimSpace(draftSessionID)
	if sid == "" {
		return nil
	}
	nowStr := now.UTC().Format(time.RFC3339Nano)
	_, err := tx.Exec(`
		INSERT INTO edit_draft_fences (origin, account_id, collection_id, draft_session_id, min_seq, closed_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(origin, account_id, collection_id, draft_session_id) DO UPDATE SET
			min_seq = CASE WHEN excluded.min_seq > edit_draft_fences.min_seq THEN excluded.min_seq ELSE edit_draft_fences.min_seq END,
			closed_at = excluded.closed_at`,
		origin, accountID, collectionID, sid, minSeq, nowStr,
	)
	return err
}

func clearAndFenceEditDraftTx(tx *sql.Tx, origin, accountID, collectionID, draftSessionID string, now time.Time) error {
	var existingSession string
	_ = tx.QueryRow(`
		SELECT draft_session_id FROM edit_drafts
		WHERE origin=? AND account_id=? AND collection_id=?`,
		origin, accountID, collectionID,
	).Scan(&existingSession)

	for _, sid := range []string{strings.TrimSpace(draftSessionID), strings.TrimSpace(existingSession)} {
		if err := fenceDraftSessionTx(tx, origin, accountID, collectionID, sid, math.MaxInt64, now); err != nil {
			return err
		}
	}
	_, err := tx.Exec(`DELETE FROM edit_drafts WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, collectionID)
	return err
}

func isDraftWriteStaleTx(tx *sql.Tx, origin, accountID, collectionID, draftSessionID string, seq int64) (bool, error) {
	sid := strings.TrimSpace(draftSessionID)
	if sid == "" {
		return false, nil
	}
	var minSeq int64
	err := tx.QueryRow(`
		SELECT min_seq FROM edit_draft_fences
		WHERE origin=? AND account_id=? AND collection_id=? AND draft_session_id=? LIMIT 1`,
		origin, accountID, collectionID, sid,
	).Scan(&minSeq)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if minSeq == math.MaxInt64 {
		return true, nil
	}
	return seq <= minSeq, nil
}

func scanEditDraft(scanner interface{ Scan(...any) error }) (EditDraft, error) {
	var d EditDraft
	var hasAtts, plainEd int
	var createdStr, updatedStr string
	if err := scanner.Scan(
		&d.Origin, &d.AccountID, &d.CollectionID,
		&d.BaseContentVersion, &d.BaseResourceVersion,
		&d.BaseManualTitle, &d.BaseIntent, &d.BasePlainText,
		&d.BaseOriginalURL, &hasAtts, &plainEd,
		&d.ManualTitle, &d.Intent, &d.PlainText,
		&d.DraftSessionID, &d.DraftSeq,
		&createdStr, &updatedStr,
	); err != nil {
		return EditDraft{}, err
	}
	d.BaseHasAttachments = hasAtts != 0
	d.BasePlainEditable = plainEd != 0
	d.CreatedAt = parseTimeOpt(createdStr)
	d.UpdatedAt = parseTimeOpt(updatedStr)
	return d, nil
}

func getEditDraftTx(tx *sql.Tx, origin, accountID, collectionID string) (EditDraft, bool, error) {
	row := tx.QueryRow(`
		SELECT origin, account_id, collection_id,
		       base_content_version, base_resource_version,
		       base_manual_title, base_intent, base_plain_text,
		       base_original_url, base_has_attachments, base_plain_editable,
		       manual_title, intent, plain_text,
		       draft_session_id, draft_seq,
		       created_at, updated_at
		FROM edit_drafts
		WHERE origin=? AND account_id=? AND collection_id=?`,
		origin, accountID, collectionID,
	)
	d, err := scanEditDraft(row)
	if errors.Is(err, sql.ErrNoRows) {
		return EditDraft{}, false, nil
	}
	if err != nil {
		return EditDraft{}, false, err
	}
	return d, true, nil
}

// SaveEditDraft auto-saves an uncommitted local edit draft scoped to (origin, account_id, collection_id).
// Late writes from a fenced (submitted/discarded/superseded/saved-as-new) session or out-of-order lower
// draft_seq (including after reverting back to original text) are cleanly ignored with stale=true.
func (s *Store) SaveEditDraft(origin, accountID string, in SaveEditDraftInput, now time.Time) (EditDraft, bool, bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" || in.Base.ID == "" {
		return EditDraft{}, false, false, errors.New("缺少账号或收藏编号")
	}
	if in.Base.ContentVersion < 1 {
		return EditDraft{}, false, false, ErrEditNoFullDetail
	}
	if strings.ContainsRune(in.ManualTitle, 0) || strings.ContainsRune(in.Intent, 0) || (in.PlainText != nil && strings.ContainsRune(*in.PlainText, 0)) {
		return EditDraft{}, false, false, errors.New("内容包含无效控制字符。")
	}

	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return EditDraft{}, false, false, err
	}
	defer tx.Rollback()

	sid := strings.TrimSpace(in.DraftSessionID)
	stale, err := isDraftWriteStaleTx(tx, origin, accountID, in.Base.ID, sid, in.DraftSeq)
	if err != nil {
		return EditDraft{}, false, false, err
	}
	if stale {
		return EditDraft{}, false, true, nil
	}

	pending, hasPending, err := getPendingEditTx(tx, origin, accountID, in.Base.ID)
	if err != nil {
		return EditDraft{}, false, false, err
	}
	if hasPending {
		if pending.State == EditSyncing || pending.EverSent {
			return EditDraft{}, false, false, ErrEditInFlight
		}
		if pending.State != EditPending {
			return EditDraft{}, false, false, ErrEditConflictPending
		}
	}

	existingDraft, hasDraft, err := getEditDraftTx(tx, origin, accountID, in.Base.ID)
	if err != nil {
		return EditDraft{}, false, false, err
	}
	if hasDraft && sid != "" && existingDraft.DraftSessionID == sid && in.DraftSeq > 0 && in.DraftSeq <= existingDraft.DraftSeq {
		return existingDraft, false, true, nil
	}
	// When a new editor instance supersedes an older session, permanently fence the old session
	// so late PUT/DELETE requests from the closed editor can never clobber or delete new input.
	if hasDraft && existingDraft.DraftSessionID != "" && sid != "" && existingDraft.DraftSessionID != sid {
		if err := fenceDraftSessionTx(tx, origin, accountID, in.Base.ID, existingDraft.DraftSessionID, math.MaxInt64, now); err != nil {
			return EditDraft{}, false, false, err
		}
	}

	baseVer := in.Base.ContentVersion
	baseResVer := in.Base.ResourceVersion
	baseTitle := in.Base.ManualTitle
	baseIntent := in.Base.Intent
	basePlain := collectionPlainText(in.Base)
	baseURL := in.Base.OriginalURL
	baseHasAtts := len(in.Base.Attachments) > 0
	basePlainEditable := in.BasePlainEditable
	if in.Base.Document != nil {
		basePlainEditable = api.IsPlainParagraphDocument(in.Base.Document)
	}
	createdAtStr := now.UTC().Format(time.RFC3339Nano)

	if hasDraft {
		// Preserve the exact baseline captured when this draft was first started.
		baseVer = existingDraft.BaseContentVersion
		baseResVer = existingDraft.BaseResourceVersion
		baseTitle = existingDraft.BaseManualTitle
		baseIntent = existingDraft.BaseIntent
		basePlain = existingDraft.BasePlainText
		baseURL = existingDraft.BaseOriginalURL
		baseHasAtts = existingDraft.BaseHasAttachments
		basePlainEditable = existingDraft.BasePlainEditable
		if !existingDraft.CreatedAt.IsZero() {
			createdAtStr = existingDraft.CreatedAt.UTC().Format(time.RFC3339Nano)
		}
	} else if hasPending {
		baseVer = pending.BaseContentVersion
		baseResVer = pending.BaseResourceVersion
		baseTitle = pending.BaseManualTitle
		baseIntent = pending.BaseIntent
		basePlain = pending.BasePlainText
	}

	effTitle := in.ManualTitle
	effIntent := in.Intent
	effPlain := basePlain
	if basePlainEditable && in.PlainText != nil {
		effPlain = normalizeLineEndings(*in.PlainText)
	}

	// Determine the clean opening values (pending edit if refining an unsent edit, else base).
	initTitle := baseTitle
	initIntent := baseIntent
	initPlain := basePlain
	if hasPending {
		if pending.HasManualTitle {
			initTitle = pending.ManualTitle
		}
		if pending.HasIntent {
			initIntent = pending.Intent
		}
		if pending.HasDocument {
			initPlain = pending.PlainText
		}
	}

	if effTitle == initTitle && effIntent == initIntent && effPlain == initPlain {
		// Advance monotonic seq watermark even when deleting the reverted row so an earlier
		// in-flight PUT (e.g. seq=1 arriving after revert seq=2) cannot resurrect stale dirty text.
		if sid != "" && in.DraftSeq > 0 {
			if err := fenceDraftSessionTx(tx, origin, accountID, in.Base.ID, sid, in.DraftSeq, now); err != nil {
				return EditDraft{}, false, false, err
			}
		}
		if hasDraft {
			if _, err := tx.Exec(`DELETE FROM edit_drafts WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, in.Base.ID); err != nil {
				return EditDraft{}, false, false, err
			}
		}
		return EditDraft{}, false, false, tx.Commit()
	}

	nowStr := now.UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`
		INSERT INTO edit_drafts (
			origin, account_id, collection_id,
			base_content_version, base_resource_version,
			base_manual_title, base_intent, base_plain_text,
			base_original_url, base_has_attachments, base_plain_editable,
			manual_title, intent, plain_text,
			draft_session_id, draft_seq,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(origin, account_id, collection_id) DO UPDATE SET
			manual_title=excluded.manual_title,
			intent=excluded.intent,
			plain_text=excluded.plain_text,
			draft_session_id=excluded.draft_session_id,
			draft_seq=excluded.draft_seq,
			updated_at=excluded.updated_at`,
		origin, accountID, in.Base.ID,
		baseVer, baseResVer,
		baseTitle, baseIntent, basePlain,
		baseURL, boolToInt(baseHasAtts), boolToInt(basePlainEditable),
		effTitle, effIntent, effPlain,
		sid, in.DraftSeq,
		createdAtStr, nowStr,
	); err != nil {
		return EditDraft{}, false, false, err
	}

	saved, _, err := getEditDraftTx(tx, origin, accountID, in.Base.ID)
	if err != nil {
		return EditDraft{}, false, false, err
	}
	return saved, true, false, tx.Commit()
}

func (s *Store) GetEditDraft(origin, accountID, collectionID string) (EditDraft, bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" || collectionID == "" {
		return EditDraft{}, false, nil
	}
	row := s.db.QueryRow(`
		SELECT origin, account_id, collection_id,
		       base_content_version, base_resource_version,
		       base_manual_title, base_intent, base_plain_text,
		       base_original_url, base_has_attachments, base_plain_editable,
		       manual_title, intent, plain_text,
		       draft_session_id, draft_seq,
		       created_at, updated_at
		FROM edit_drafts
		WHERE origin=? AND account_id=? AND collection_id=?`,
		origin, accountID, collectionID,
	)
	d, err := scanEditDraft(row)
	if errors.Is(err, sql.ErrNoRows) {
		return EditDraft{}, false, nil
	}
	if err != nil {
		return EditDraft{}, false, err
	}
	return d, true, nil
}

func (s *Store) ListEditDrafts(origin, accountID string) ([]EditDraft, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return []EditDraft{}, nil
	}
	rows, err := s.db.Query(`
		SELECT origin, account_id, collection_id,
		       base_content_version, base_resource_version,
		       base_manual_title, base_intent, base_plain_text,
		       base_original_url, base_has_attachments, base_plain_editable,
		       manual_title, intent, plain_text,
		       draft_session_id, draft_seq,
		       created_at, updated_at
		FROM edit_drafts
		WHERE origin=? AND account_id=?
		ORDER BY updated_at DESC`,
		origin, accountID,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]EditDraft, 0)
	for rows.Next() {
		d, err := scanEditDraft(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) CountEditDrafts(origin, accountID string) (int, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return 0, nil
	}
	var n int
	if err := s.db.QueryRow(`SELECT count(*) FROM edit_drafts WHERE origin=? AND account_id=?`, origin, accountID).Scan(&n); err != nil {
		return 0, err
	}
	return n, nil
}

// DiscardEditDraft fences draftSessionID and deletes the uncommitted draft ONLY if it belongs
// to draftSessionID (or draftSessionID is empty, indicating an explicit out-of-editor discard).
// A late DELETE from a closed editor session can NEVER delete a newer reopened session's draft.
func (s *Store) DiscardEditDraft(origin, accountID, collectionID, draftSessionID string, now time.Time) (bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" || collectionID == "" {
		return false, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	sid := strings.TrimSpace(draftSessionID)
	if sid != "" {
		if err := fenceDraftSessionTx(tx, origin, accountID, collectionID, sid, math.MaxInt64, now); err != nil {
			return false, err
		}
	}

	existing, existed, err := getEditDraftTx(tx, origin, accountID, collectionID)
	if err != nil {
		return false, err
	}
	if !existed {
		return false, tx.Commit()
	}
	// If a newer editor session already owns the draft, ignore this stale session's DELETE!
	if sid != "" && existing.DraftSessionID != "" && existing.DraftSessionID != sid {
		return false, tx.Commit()
	}

	if err := fenceDraftSessionTx(tx, origin, accountID, collectionID, existing.DraftSessionID, math.MaxInt64, now); err != nil {
		return false, err
	}
	if _, err := tx.Exec(`DELETE FROM edit_drafts WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, collectionID); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

// SaveDeletedAsNewNote atomically enqueues a brand-new text-only offline outbox item
// (with ai_excluded=true, fresh UUID/idempotency key, zero attachments/projects/tags,
// and never carrying the deleted note's original_url) and consumes ONLY the exact verified
// source (pending_edit OR edit_draft, never clobbering a coexisting newer draft) in ONE
// SQLite transaction. Duplicate clicks/retries return the exact same outbox item without
// fabricating synced status for discarded outbox rows.
func (s *Store) SaveDeletedAsNewNote(origin, accountID string, in SaveDeletedAsNewInput, now time.Time) (OutboxItem, bool, error) {
	origin = s.resolveOrigin(origin)
	if !filepath.IsLocal(accountID) || filepath.Base(accountID) != accountID || accountID == "." {
		return OutboxItem{}, false, errors.New("请先登录 Spark 账号。")
	}
	if in.SourceCollectionID == "" {
		return OutboxItem{}, false, ErrEditNotFound
	}
	if in.SourceKind != "pending_edit" && in.SourceKind != "edit_draft" {
		return OutboxItem{}, false, errors.New("未知的改稿来源类型。")
	}

	normalizedBody := normalizeLineEndings(in.RawText)
	trimmedTitle := strings.TrimSpace(in.ManualTitle)
	if strings.ContainsRune(trimmedTitle, 0) || strings.ContainsRune(in.Intent, 0) || strings.ContainsRune(normalizedBody, 0) {
		return OutboxItem{}, false, errors.New("内容包含无效控制字符。")
	}
	if utf8.RuneCountInString(trimmedTitle) > 200 {
		return OutboxItem{}, false, errors.New("标题最多 200 字。")
	}
	if strings.TrimSpace(normalizedBody) == "" {
		return OutboxItem{}, false, ErrSaveAsNewEmptyBody
	}
	if utf8.RuneCountInString(normalizedBody)+utf8.RuneCountInString(in.Intent) > api.MaxContentRunes {
		return OutboxItem{}, false, errors.New("正文与用途说明合计不能超过 50,000 字。")
	}
	// Derive URL strictly from user-confirmed body text per standard create semantics (NEVER from deleted source).
	derivedURL := api.ExtractFirstURL(normalizedBody)
	if err := api.ValidateCaptureInput(normalizedBody, in.Intent, derivedURL, 0); err != nil {
		return OutboxItem{}, false, err
	}

	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return OutboxItem{}, false, err
	}
	defer tx.Rollback()

	lookupReceipt := func(key string) (OutboxItem, bool, error) {
		key = strings.TrimSpace(key)
		if key == "" {
			return OutboxItem{}, false, nil
		}
		var outboxID string
		err := tx.QueryRow(`
			SELECT outbox_id FROM edit_save_as_new_receipts
			WHERE origin=? AND account_id=? AND action_key=?`,
			origin, accountID, key,
		).Scan(&outboxID)
		if errors.Is(err, sql.ErrNoRows) {
			return OutboxItem{}, false, nil
		}
		if err != nil {
			return OutboxItem{}, false, err
		}
		row := tx.QueryRow(`
			SELECT id, account_id, raw_text, intent, original_url, manual_title,
			       project_ids_json, tag_ids_json, ai_excluded, idempotency_key, frozen_request_json,
			       state, ever_sent, first_sent_at, last_attempt_at, next_retry_at,
			       attempt_count, last_error_code, last_error_message, created_at, updated_at
			FROM outbox_items WHERE account_id=? AND id=?`, accountID, outboxID)
		item, err := scanOutboxItem(row)
		if errors.Is(err, sql.ErrNoRows) {
			// Never fabricate OutboxSynced if the row was deleted/discarded from outbox!
			// Only report OutboxSynced if confirmed present in cached_collections.
			var cachedOne int
			cerr := tx.QueryRow(`SELECT 1 FROM cached_collections WHERE account_id=? AND id=? LIMIT 1`, accountID, outboxID).Scan(&cachedOne)
			if cerr == nil {
				return OutboxItem{ID: outboxID, AccountID: accountID, State: OutboxSynced, AIExcluded: true}, true, nil
			}
			return OutboxItem{ID: outboxID, AccountID: accountID, State: "", AIExcluded: true}, true, nil
		}
		if err != nil {
			return OutboxItem{}, false, err
		}
		return item, true, nil
	}

	actionKey := strings.TrimSpace(in.ActionKey)
	if existingItem, hit, err := lookupReceipt(actionKey); err != nil {
		return OutboxItem{}, false, err
	} else if hit {
		return existingItem, true, nil
	}

	var sourceKey string
	var draftSessionToFence string
	switch in.SourceKind {
	case "pending_edit":
		pe, found, err := getPendingEditTx(tx, origin, accountID, in.SourceCollectionID)
		if err != nil {
			return OutboxItem{}, false, err
		}
		if !found {
			return OutboxItem{}, false, ErrEditNotFound
		}
		if pe.State != EditDeletedConflict {
			return OutboxItem{}, false, ErrSaveAsNewNotDeleted
		}
		if in.ExpectedPendingUpdatedAt != "" && pe.UpdatedAt.UTC().Format(time.RFC3339Nano) != in.ExpectedPendingUpdatedAt {
			// Also accept RFC3339 format match from JS JSON serialization.
			if parsed, perr := time.Parse(time.RFC3339Nano, in.ExpectedPendingUpdatedAt); perr != nil || !pe.UpdatedAt.Equal(parsed) {
				return OutboxItem{}, false, ErrEditConflictStale
			}
		}
		sourceKey = "source:pending:" + in.SourceCollectionID + ":" + pe.IdempotencyKey
	case "edit_draft":
		if !in.ConfirmedDeleted {
			return OutboxItem{}, false, ErrSaveAsNewNotDeleted
		}
		draft, found, err := getEditDraftTx(tx, origin, accountID, in.SourceCollectionID)
		if err != nil {
			return OutboxItem{}, false, err
		}
		if !found {
			return OutboxItem{}, false, ErrEditNotFound
		}
		if in.ExpectedDraftSessionID != "" && draft.DraftSessionID != in.ExpectedDraftSessionID {
			return OutboxItem{}, false, ErrEditConflictStale
		}
		if in.ExpectedDraftSeq > 0 && draft.DraftSeq != in.ExpectedDraftSeq {
			return OutboxItem{}, false, ErrEditConflictStale
		}
		draftSessionToFence = draft.DraftSessionID
		sourceKey = fmt.Sprintf("source:draft:%s:%s:%d", in.SourceCollectionID, draft.DraftSessionID, draft.DraftSeq)
	}

	if existingItem, hit, err := lookupReceipt(sourceKey); err != nil {
		return OutboxItem{}, false, err
	} else if hit {
		return existingItem, true, nil
	}

	document := api.BuildPlainParagraphDocument(normalizedBody)
	// Count the root, paragraphs and text nodes as server documentText does.
	nodes := 1 + len(document.Content.Content)
	for _, paragraph := range document.Content.Content {
		nodes += len(paragraph.Content)
	}
	if nodes > 10_000 {
		return OutboxItem{}, false, errors.New("正文段落过多，请在预览中合并段落后重试。")
	}

	newID := uuid.NewString()
	idemKey, err := newIdempotencyKey("col")
	if err != nil {
		return OutboxItem{}, false, fmt.Errorf("generate idempotency key: %w", err)
	}

	// Freeze exact CollectionCreate JSON immediately inside this transaction so retries
	// and even older syncer paths preserve ai_excluded=true and exact paragraphs byte-for-byte.
	createReq := api.CollectionCreate{
		ID:         newID,
		Document:   document,
		Intent:     in.Intent,
		UploadIDs:  []string{},
		ProjectIDs: []string{},
		TagIDs:     []string{},
		AIExcluded: true,
	}
	if derivedURL != "" {
		v := derivedURL
		createReq.OriginalURL = &v
	}
	if trimmedTitle != "" {
		v := trimmedTitle
		createReq.ManualTitle = &v
	}
	frozenBytes, err := json.Marshal(createReq)
	if err != nil {
		return OutboxItem{}, false, err
	}

	state := in.InitialState
	if state == "" {
		state = OutboxLocalSaved
	}
	ts := now.UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`
		INSERT INTO outbox_items (
			id, account_id, raw_text, intent, original_url, manual_title,
			project_ids_json, tag_ids_json, ai_excluded, idempotency_key, frozen_request_json,
			state, ever_sent, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', 1, ?, ?, ?, 0, ?, ?)`,
		newID, accountID, normalizedBody, in.Intent, derivedURL, trimmedTitle,
		idemKey, string(frozenBytes), string(state), ts, ts,
	); err != nil {
		return OutboxItem{}, false, fmt.Errorf("insert saved-as-new outbox item: %w", err)
	}

	keysToRecord := []string{sourceKey}
	if actionKey != "" && actionKey != sourceKey {
		keysToRecord = append(keysToRecord, actionKey)
	}
	for _, k := range keysToRecord {
		if _, err := tx.Exec(`
			INSERT OR IGNORE INTO edit_save_as_new_receipts (
				origin, account_id, action_key, source_kind, source_collection_id, outbox_id, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			origin, accountID, k, in.SourceKind, in.SourceCollectionID, newID, ts,
		); err != nil {
			return OutboxItem{}, false, err
		}
	}

	// Strictly consume ONLY the exact confirmed source — never silently delete a coexisting
	// pending_edit when saving edit_draft, nor a coexisting edit_draft when saving pending_edit!
	if in.SourceKind == "pending_edit" {
		if _, err := tx.Exec(`DELETE FROM pending_edits WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, in.SourceCollectionID); err != nil {
			return OutboxItem{}, false, err
		}
	} else {
		if err := clearAndFenceEditDraftTx(tx, origin, accountID, in.SourceCollectionID, draftSessionToFence, now); err != nil {
			return OutboxItem{}, false, err
		}
	}

	if err := tx.Commit(); err != nil {
		return OutboxItem{}, false, err
	}

	item, _, err := s.GetOutboxItem(accountID, newID)
	return item, false, err
}
