package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"spark/apps/desktop/internal/api"
)

type EditState string

const (
	EditPending         EditState = "pending"
	EditSyncing         EditState = "syncing"
	EditConflict        EditState = "conflict"
	EditDeletedConflict EditState = "deleted_conflict"
	EditAuthPaused      EditState = "auth_paused"
	EditScopeRequired   EditState = "scope_required"
	EditUnsupported     EditState = "unsupported"
	EditNeedsReview     EditState = "needs_review"
)

var (
	ErrEditNoFullDetail     = errors.New("缺少完整详情缓存，请联网打开后再编辑")
	ErrRichDocumentReadOnly = errors.New("此笔记包含富文本格式或链接，请在网页版编辑正文")
	ErrEditInFlight         = errors.New("这条笔记的修改正在提交或等待云端确认，请稍后再试")
	ErrEditConflictPending  = errors.New("这条笔记存在待处理的云端冲突，请先对照处理")
	ErrEditConflictStale    = errors.New("云端版本已更新，请核对最新差异后再提交")
	ErrEditNoChanges        = errors.New("没有需要保存的修改")
	ErrEditNotFound         = errors.New("未找到待同步改稿")
)

// PendingEdit represents an isolated offline/pending edit to an existing cloud collection,
// strictly scoped by (origin, account_id, collection_id).
type PendingEdit struct {
	Origin              string          `json:"origin,omitempty"`
	AccountID           string          `json:"account_id"`
	CollectionID        string          `json:"collection_id"`
	BaseContentVersion  int             `json:"base_content_version"`
	BaseResourceVersion int64           `json:"base_resource_version,omitempty"`
	BaseManualTitle     string          `json:"base_manual_title"`
	BaseIntent          string          `json:"base_intent"`
	BasePlainText       string          `json:"base_plain_text"`
	HasManualTitle      bool            `json:"has_manual_title"`
	ManualTitle         string          `json:"manual_title"`
	HasIntent           bool            `json:"has_intent"`
	Intent              string          `json:"intent"`
	HasDocument         bool            `json:"has_document"`
	PlainText           string          `json:"plain_text"`
	IdempotencyKey      string          `json:"-"`
	FrozenRequestJSON   string          `json:"-"`
	State               EditState       `json:"state"`
	EverSent            bool            `json:"ever_sent"`
	FirstSentAt         time.Time       `json:"first_sent_at,omitempty"`
	LastAttemptAt       time.Time       `json:"last_attempt_at,omitempty"`
	NextRetryAt         time.Time       `json:"next_retry_at,omitempty"`
	AttemptCount        int             `json:"attempt_count"`
	LastErrorCode       string          `json:"last_error_code,omitempty"`
	LastErrorMessage    string          `json:"last_error_message,omitempty"`
	CloudSnapshot       *api.Collection `json:"cloud_snapshot,omitempty"`
	CloudPlainEditable  bool            `json:"cloud_plain_editable,omitempty"`
	CreatedAt           time.Time       `json:"created_at"`
	UpdatedAt           time.Time       `json:"updated_at"`
}

// SaveEditInput captures the user's requested field values against the exact collection
// version the user viewed when opening the editor.
type SaveEditInput struct {
	Base              api.Collection
	BasePlainEditable bool
	ManualTitle       *string
	Intent            *string
	PlainText         *string
	DraftSessionID    string
	InitialState      EditState
	CloudSnapshot     *api.Collection
	LastErrorCode     string
	LastErrorMessage  string
}

func newEditIdempotencyKey() (string, error) {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "edit-" + base64.RawURLEncoding.EncodeToString(b[:]), nil
}

func normalizeLineEndings(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	return strings.ReplaceAll(s, "\r", "\n")
}

func collectionPlainText(c api.Collection) string {
	if c.Document != nil {
		return normalizeLineEndings(c.Document.PlainText())
	}
	return normalizeLineEndings(c.PlainText)
}

func buildFrozenEditJSON(baseContentVersion int, hasTitle bool, title string, hasIntent bool, intent string, hasDoc bool, plainText string) (string, error) {
	req := api.CollectionUpdate{
		BaseContentVersion: baseContentVersion,
	}
	if hasTitle {
		v := title
		req.ManualTitle = &v
	}
	if hasIntent {
		v := intent
		req.Intent = &v
	}
	if hasDoc {
		doc := api.BuildPlainParagraphDocument(plainText)
		req.Document = &doc
	}
	raw, err := json.Marshal(req)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// HasCollectionTombstone reports whether collectionID has been recorded as deleted in sync_tombstones.
func (s *Store) HasCollectionTombstone(origin, accountID, collectionID string) (bool, error) {
	resolved := s.resolveOrigin(origin)
	var exists int
	err := s.db.QueryRow(
		`SELECT 1 FROM sync_tombstones WHERE (origin=? OR origin=?) AND account_id=? AND id=? LIMIT 1`,
		resolved, s.origin, accountID, collectionID,
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// SavePendingEdit validates and persists a local edit against the exact collection baseline
// the user viewed. Only actually changed fields are frozen into the PATCH payload. If an
// unsent local edit already exists for the same collection, it updates in place relative to
// the original base (deleting the row and returning saved=false if every field was reverted
// back to base). In-flight/already-sent edits and unresolved conflicts are explicitly locked.
func (s *Store) SavePendingEdit(origin, accountID string, in SaveEditInput, now time.Time) (PendingEdit, bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" || in.Base.ID == "" {
		return PendingEdit{}, false, errors.New("缺少账号或收藏编号")
	}
	if in.Base.ContentVersion < 1 {
		return PendingEdit{}, false, ErrEditNoFullDetail
	}
	basePlainEditable := in.BasePlainEditable
	if in.Base.Document != nil {
		basePlainEditable = api.IsPlainParagraphDocument(in.Base.Document)
	}
	if in.PlainText != nil && !basePlainEditable {
		return PendingEdit{}, false, ErrRichDocumentReadOnly
	}

	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return PendingEdit{}, false, err
	}
	defer tx.Rollback()

	baseVer := in.Base.ContentVersion
	baseResVer := in.Base.ResourceVersion
	baseTitle := in.Base.ManualTitle
	baseIntent := in.Base.Intent
	basePlain := collectionPlainText(in.Base)
	createdAtStr := now.UTC().Format(time.RFC3339Nano)

	existing, found, err := getPendingEditTx(tx, origin, accountID, in.Base.ID)
	if err != nil {
		return PendingEdit{}, false, err
	}
	if found {
		if existing.State == EditSyncing || existing.EverSent {
			return PendingEdit{}, false, ErrEditInFlight
		}
		if existing.State == EditConflict || existing.State == EditDeletedConflict {
			return PendingEdit{}, false, ErrEditConflictPending
		}
		// Preserve original base snapshot while accumulating unsent offline edits.
		baseVer = existing.BaseContentVersion
		baseResVer = existing.BaseResourceVersion
		baseTitle = existing.BaseManualTitle
		baseIntent = existing.BaseIntent
		basePlain = existing.BasePlainText
		if !existing.CreatedAt.IsZero() {
			createdAtStr = existing.CreatedAt.UTC().Format(time.RFC3339Nano)
		}
	}

	effTitle := baseTitle
	if found && existing.HasManualTitle {
		effTitle = existing.ManualTitle
	}
	if in.ManualTitle != nil {
		effTitle = *in.ManualTitle
	}

	effIntent := baseIntent
	if found && existing.HasIntent {
		effIntent = existing.Intent
	}
	if in.Intent != nil {
		effIntent = *in.Intent
	}

	effPlain := basePlain
	if found && existing.HasDocument {
		effPlain = existing.PlainText
	}
	if in.PlainText != nil {
		effPlain = normalizeLineEndings(*in.PlainText)
	}

	hasTitle := effTitle != baseTitle
	hasIntent := effIntent != baseIntent
	hasDoc := effPlain != basePlain

	if hasDoc && !basePlainEditable {
		return PendingEdit{}, false, ErrRichDocumentReadOnly
	}

	if !hasTitle && !hasIntent && !hasDoc {
		if err := clearAndFenceEditDraftTx(tx, origin, accountID, in.Base.ID, in.DraftSessionID, now); err != nil {
			return PendingEdit{}, false, err
		}
		if found {
			if _, err := tx.Exec(`DELETE FROM pending_edits WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, in.Base.ID); err != nil {
				return PendingEdit{}, false, err
			}
			return PendingEdit{}, false, tx.Commit()
		}
		if err := tx.Commit(); err != nil {
			return PendingEdit{}, false, err
		}
		return PendingEdit{}, false, ErrEditNoChanges
	}

	if err := api.ValidateEditInput(effTitle, effIntent, effPlain, in.Base.OriginalURL, len(in.Base.Attachments) > 0); err != nil {
		return PendingEdit{}, false, err
	}

	idemKey, err := newEditIdempotencyKey()
	if err != nil {
		return PendingEdit{}, false, err
	}
	frozenJSON, err := buildFrozenEditJSON(baseVer, hasTitle, effTitle, hasIntent, effIntent, hasDoc, effPlain)
	if err != nil {
		return PendingEdit{}, false, err
	}

	state := in.InitialState
	if state == "" {
		state = EditPending
	}
	var snapJSON string
	if in.CloudSnapshot != nil {
		raw, err := json.Marshal(in.CloudSnapshot)
		if err != nil {
			return PendingEdit{}, false, err
		}
		snapJSON = string(raw)
	}
	nowStr := now.UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`
		INSERT INTO pending_edits (
			origin, account_id, collection_id,
			base_content_version, base_resource_version,
			base_manual_title, base_intent, base_plain_text,
			has_manual_title, manual_title,
			has_intent, intent,
			has_document, plain_text,
			idempotency_key, frozen_request_json,
			state, ever_sent, first_sent_at, last_attempt_at, next_retry_at,
			attempt_count, last_error_code, last_error_message, cloud_snapshot_json,
			created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', '', '', 0, ?, ?, ?, ?, ?)
		ON CONFLICT(origin, account_id, collection_id) DO UPDATE SET
			has_manual_title=excluded.has_manual_title,
			manual_title=excluded.manual_title,
			has_intent=excluded.has_intent,
			intent=excluded.intent,
			has_document=excluded.has_document,
			plain_text=excluded.plain_text,
			idempotency_key=excluded.idempotency_key,
			frozen_request_json=excluded.frozen_request_json,
			state=excluded.state,
			ever_sent=0,
			first_sent_at='',
			next_retry_at='',
			attempt_count=0,
			last_error_code=excluded.last_error_code,
			last_error_message=excluded.last_error_message,
			cloud_snapshot_json=excluded.cloud_snapshot_json,
			updated_at=excluded.updated_at`,
		origin, accountID, in.Base.ID,
		baseVer, baseResVer,
		baseTitle, baseIntent, basePlain,
		boolToInt(hasTitle), effTitle,
		boolToInt(hasIntent), effIntent,
		boolToInt(hasDoc), effPlain,
		idemKey, frozenJSON,
		string(state),
		in.LastErrorCode, in.LastErrorMessage, snapJSON,
		createdAtStr, nowStr,
	); err != nil {
		return PendingEdit{}, false, err
	}

	if err := clearAndFenceEditDraftTx(tx, origin, accountID, in.Base.ID, in.DraftSessionID, now); err != nil {
		return PendingEdit{}, false, err
	}

	saved, _, err := getPendingEditTx(tx, origin, accountID, in.Base.ID)
	if err != nil {
		return PendingEdit{}, false, err
	}
	return saved, true, tx.Commit()
}

// ResolvePendingEditReapply re-bases selected local fields onto the exact reviewed cloud
// content_version, freezing a new PATCH payload and Idempotency-Key for submission.
// Returns saved=false if the selected fields already match the cloud version.
func (s *Store) ResolvePendingEditReapply(
	origin, accountID, collectionID string,
	expectedCloudContentVersion int,
	keepManualTitle, keepIntent, keepDocument bool,
	nextState EditState,
	now time.Time,
) (PendingEdit, bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" || collectionID == "" {
		return PendingEdit{}, false, ErrEditNotFound
	}
	if !keepManualTitle && !keepIntent && !keepDocument {
		return PendingEdit{}, false, errors.New("请至少选择一项要提交的本机修改，或选择保留云端版本。")
	}

	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return PendingEdit{}, false, err
	}
	defer tx.Rollback()

	existing, found, err := getPendingEditTx(tx, origin, accountID, collectionID)
	if err != nil {
		return PendingEdit{}, false, err
	}
	if !found {
		return PendingEdit{}, false, ErrEditNotFound
	}
	if existing.State != EditConflict || existing.CloudSnapshot == nil {
		return PendingEdit{}, false, ErrEditConflictStale
	}
	cloud := *existing.CloudSnapshot
	if cloud.DeletedAt != nil {
		return PendingEdit{}, false, ErrEditConflictStale
	}
	if cloud.ContentVersion != expectedCloudContentVersion || cloud.ContentVersion < 1 {
		return PendingEdit{}, false, ErrEditConflictStale
	}
	if keepDocument && !api.IsPlainParagraphDocument(cloud.Document) {
		return PendingEdit{}, false, ErrRichDocumentReadOnly
	}

	cloudPlain := collectionPlainText(cloud)
	newTitle := cloud.ManualTitle
	if keepManualTitle && existing.HasManualTitle {
		newTitle = existing.ManualTitle
	}
	newIntent := cloud.Intent
	if keepIntent && existing.HasIntent {
		newIntent = existing.Intent
	}
	newPlain := cloudPlain
	if keepDocument && existing.HasDocument {
		newPlain = normalizeLineEndings(existing.PlainText)
	}

	hasTitle := newTitle != cloud.ManualTitle
	hasIntent := newIntent != cloud.Intent
	hasDoc := newPlain != cloudPlain
	if !hasTitle && !hasIntent && !hasDoc {
		if _, err := tx.Exec(`DELETE FROM pending_edits WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, collectionID); err != nil {
			return PendingEdit{}, false, err
		}
		return PendingEdit{}, false, tx.Commit()
	}

	if err := api.ValidateEditInput(newTitle, newIntent, newPlain, cloud.OriginalURL, len(cloud.Attachments) > 0); err != nil {
		return PendingEdit{}, false, err
	}

	idemKey, err := newEditIdempotencyKey()
	if err != nil {
		return PendingEdit{}, false, err
	}
	frozenJSON, err := buildFrozenEditJSON(cloud.ContentVersion, hasTitle, newTitle, hasIntent, newIntent, hasDoc, newPlain)
	if err != nil {
		return PendingEdit{}, false, err
	}
	if nextState == "" {
		nextState = EditPending
	}
	nowStr := now.UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`
		UPDATE pending_edits SET
			base_content_version=?,
			base_resource_version=?,
			base_manual_title=?,
			base_intent=?,
			base_plain_text=?,
			has_manual_title=?,
			manual_title=?,
			has_intent=?,
			intent=?,
			has_document=?,
			plain_text=?,
			idempotency_key=?,
			frozen_request_json=?,
			state=?,
			ever_sent=0,
			first_sent_at='',
			next_retry_at='',
			attempt_count=0,
			last_error_code='',
			last_error_message='',
			cloud_snapshot_json='',
			updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=?`,
		cloud.ContentVersion, cloud.ResourceVersion,
		cloud.ManualTitle, cloud.Intent, cloudPlain,
		boolToInt(hasTitle), newTitle,
		boolToInt(hasIntent), newIntent,
		boolToInt(hasDoc), newPlain,
		idemKey, frozenJSON,
		string(nextState), nowStr,
		origin, accountID, collectionID,
	); err != nil {
		return PendingEdit{}, false, err
	}

	saved, _, err := getPendingEditTx(tx, origin, accountID, collectionID)
	if err != nil {
		return PendingEdit{}, false, err
	}
	return saved, true, tx.Commit()
}

// DiscardPendingEdit removes a pending edit unless it is actively syncing.
func (s *Store) DiscardPendingEdit(origin, accountID, collectionID string) error {
	origin = s.resolveOrigin(origin)
	if accountID == "" || collectionID == "" {
		return nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	existing, found, err := getPendingEditTx(tx, origin, accountID, collectionID)
	if err != nil {
		return err
	}
	if !found {
		return nil
	}
	if existing.State == EditSyncing {
		return ErrEditInFlight
	}
	if _, err := tx.Exec(`DELETE FROM pending_edits WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, collectionID); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) GetPendingEdit(origin, accountID, collectionID string) (PendingEdit, bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" || collectionID == "" {
		return PendingEdit{}, false, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	row := s.db.QueryRow(selectPendingEditSQL+` WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, collectionID)
	return scanPendingEditRow(row)
}

func (s *Store) ListPendingEdits(origin, accountID string) ([]PendingEdit, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return []PendingEdit{}, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	rows, err := s.db.Query(selectPendingEditSQL+` WHERE origin=? AND account_id=? ORDER BY updated_at DESC`, origin, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]PendingEdit, 0)
	for rows.Next() {
		item, err := scanPendingEditRows(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) ListDuePendingEdits(origin, accountID string, now time.Time) ([]PendingEdit, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return nil, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	nowStr := now.UTC().Format(time.RFC3339Nano)
	rows, err := s.db.Query(selectPendingEditSQL+`
		WHERE origin=? AND account_id=? AND state='pending'
		  AND (next_retry_at='' OR next_retry_at<=?)
		ORDER BY created_at ASC`, origin, accountID, nowStr)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []PendingEdit
	for rows.Next() {
		item, err := scanPendingEditRows(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) EditCounts(origin, accountID string) (map[EditState]int, error) {
	origin = s.resolveOrigin(origin)
	counts := map[EditState]int{}
	if accountID == "" {
		return counts, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	rows, err := s.db.Query(`SELECT state, COUNT(*) FROM pending_edits WHERE origin=? AND account_id=? GROUP BY state`, origin, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var st EditState
		var n int
		if err := rows.Scan(&st, &n); err != nil {
			return nil, err
		}
		counts[st] = n
	}
	return counts, rows.Err()
}

func (s *Store) ResetInterruptedSyncingEdits(origin, accountID string, now time.Time) error {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err := s.db.Exec(`
		UPDATE pending_edits SET state='pending', next_retry_at='', updated_at=?
		WHERE origin=? AND account_id=? AND state='syncing'`,
		now.UTC().Format(time.RFC3339Nano), origin, accountID)
	return err
}

// ClaimEditForSync atomically transitions a due pending edit into syncing and returns
// the exact claimed row (with its authoritative IdempotencyKey and FrozenRequestJSON)
// from the same SQLite transaction, preventing a race where a newer offline save lands
// between ListDuePendingEdits and claim.
func (s *Store) ClaimEditForSync(origin, accountID, collectionID string, now time.Time) (PendingEdit, bool, error) {
	origin = s.resolveOrigin(origin)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return PendingEdit{}, false, err
	}
	defer tx.Rollback()

	nowStr := now.UTC().Format(time.RFC3339Nano)
	res, err := tx.Exec(`
		UPDATE pending_edits
		SET state='syncing', last_attempt_at=?, attempt_count=attempt_count+1, updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND state='pending'
		  AND (next_retry_at='' OR next_retry_at<=?)`,
		nowStr, nowStr, origin, accountID, collectionID, nowStr)
	if err != nil {
		return PendingEdit{}, false, err
	}
	n, err := res.RowsAffected()
	if err != nil || n == 0 {
		return PendingEdit{}, false, err
	}
	claimed, found, err := getPendingEditTx(tx, origin, accountID, collectionID)
	if err != nil || !found {
		return PendingEdit{}, false, err
	}
	return claimed, true, tx.Commit()
}

// MarkEditSent records ever_sent=1 BEFORE dispatching PATCH so a crash or lost 200
// response preserves the exact frozen JSON and Idempotency-Key for safe replay.
func (s *Store) MarkEditSent(origin, accountID, collectionID, expectedIdemKey string, now time.Time) (bool, error) {
	origin = s.resolveOrigin(origin)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	nowStr := now.UTC().Format(time.RFC3339Nano)
	res, err := s.db.Exec(`
		UPDATE pending_edits
		SET ever_sent=1,
			first_sent_at=CASE WHEN first_sent_at='' THEN ? ELSE first_sent_at END,
			updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?`,
		nowStr, nowStr, origin, accountID, collectionID, expectedIdemKey)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

func (s *Store) MarkEditRetry(origin, accountID, collectionID, expectedIdemKey, errCode, errMsg string, nextRetry, now time.Time) error {
	origin = s.resolveOrigin(origin)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err := s.db.Exec(`
		UPDATE pending_edits
		SET state='pending', next_retry_at=?, last_error_code=?, last_error_message=?, updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=? AND state IN ('pending', 'syncing')`,
		nextRetry.UTC().Format(time.RFC3339Nano), errCode, errMsg, now.UTC().Format(time.RFC3339Nano),
		origin, accountID, collectionID, expectedIdemKey)
	return err
}

func (s *Store) MarkEditConflict(origin, accountID, collectionID, expectedIdemKey string, cloud api.Collection, errCode, errMsg string, now time.Time) error {
	origin = s.resolveOrigin(origin)
	raw, err := json.Marshal(cloud)
	if err != nil {
		return err
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err = s.db.Exec(`
		UPDATE pending_edits
		SET state='conflict',
			ever_sent=0,
			cloud_snapshot_json=?,
			next_retry_at='',
			last_error_code=?,
			last_error_message=?,
			updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?`,
		string(raw), errCode, errMsg, now.UTC().Format(time.RFC3339Nano),
		origin, accountID, collectionID, expectedIdemKey)
	return err
}

func (s *Store) MarkEditDeletedConflict(origin, accountID, collectionID, expectedIdemKey, errCode, errMsg string, cloud *api.Collection, now time.Time) error {
	origin = s.resolveOrigin(origin)
	cloudRaw := ""
	if cloud != nil {
		if b, err := json.Marshal(cloud); err == nil {
			cloudRaw = string(b)
		}
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err := s.db.Exec(`
		UPDATE pending_edits
		SET state='deleted_conflict',
			ever_sent=0,
			cloud_snapshot_json=?,
			next_retry_at='',
			last_error_code=?,
			last_error_message=?,
			updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?`,
		cloudRaw, errCode, errMsg, now.UTC().Format(time.RFC3339Nano),
		origin, accountID, collectionID, expectedIdemKey)
	return err
}

// A late GET can describe a deletion that has already been superseded by a restore.
// Change the draft only while the cache still agrees and the same edit is waiting.
func (s *Store) MarkEditMissingOnRead(origin, accountID, collectionID, expectedIdemKey string, now time.Time) (bool, error) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	result, err := s.db.Exec(`
		UPDATE pending_edits
		SET state='deleted_conflict', ever_sent=0, cloud_snapshot_json='', next_retry_at='',
			last_error_code='not_found', last_error_message=?, updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?
			AND state NOT IN ('syncing','deleted_conflict')
			AND NOT EXISTS (
				SELECT 1 FROM cached_collections
				WHERE account_id=pending_edits.account_id AND id=pending_edits.collection_id
			)`, "这条收藏已在云端移入回收站或被删除，本机改稿已完整保留供复制。",
		now.UTC().Format(time.RFC3339Nano), s.resolveOrigin(origin), accountID, collectionID, expectedIdemKey)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	return n > 0, err
}

func (s *Store) MarkEditNeedsReview(origin, accountID, collectionID, expectedIdemKey, errCode, errMsg string, now time.Time) error {
	origin = s.resolveOrigin(origin)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err := s.db.Exec(`
		UPDATE pending_edits
		SET state='needs_review',
			next_retry_at='',
			last_error_code=?,
			last_error_message=?,
			updated_at=?
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?`,
		errCode, errMsg, now.UTC().Format(time.RFC3339Nano),
		origin, accountID, collectionID, expectedIdemKey)
	return err
}

// DeleteSyncedEdit deletes the completed pending edit ONLY if its idempotency_key matches
// the exact request that succeeded, preventing a late receipt from deleting a newer draft.
func (s *Store) DeleteSyncedEdit(origin, accountID, collectionID, expectedIdemKey string) (bool, error) {
	origin = s.resolveOrigin(origin)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	res, err := s.db.Exec(`
		DELETE FROM pending_edits
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?`,
		origin, accountID, collectionID, expectedIdemKey)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// ClearRejectedEditEverSent clears ever_sent ONLY on the specific request that was
// provably rejected before executing updateCollection (e.g., 403 desktop_scope_forbidden
// or 405/501 on an old server), without altering ever_sent on any other pending edits.
func (s *Store) ClearRejectedEditEverSent(origin, accountID, collectionID, expectedIdemKey string) error {
	origin = s.resolveOrigin(origin)
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err := s.db.Exec(`
		UPDATE pending_edits SET ever_sent=0, first_sent_at=''
		WHERE origin=? AND account_id=? AND collection_id=? AND idempotency_key=?`,
		origin, accountID, collectionID, expectedIdemKey)
	return err
}

func (s *Store) PauseAccountEditsOn401(origin, accountID, errCode, errMsg string, now time.Time) (bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return false, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	res, err := s.db.Exec(`
		UPDATE pending_edits
		SET state='auth_paused', next_retry_at='', last_error_code=?, last_error_message=?, updated_at=?
		WHERE origin=? AND account_id=? AND state IN ('pending', 'syncing')`,
		errCode, errMsg, now.UTC().Format(time.RFC3339Nano), origin, accountID)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// MarkAccountEditsState transitions pending/syncing edits for an account to scope_required
// or unsupported WITHOUT resetting ever_sent on any row whose prior outcome is unknown.
func (s *Store) MarkAccountEditsState(origin, accountID string, nextState EditState, errCode, errMsg string, now time.Time) (bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return false, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	res, err := s.db.Exec(`
		UPDATE pending_edits
		SET state=?, next_retry_at='', last_error_code=?, last_error_message=?, updated_at=?
		WHERE origin=? AND account_id=? AND state IN ('pending', 'syncing', 'unsupported', 'scope_required')`,
		string(nextState), errCode, errMsg, now.UTC().Format(time.RFC3339Nano), origin, accountID)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// ResumeAccountEdits resumes paused edits when a fresh session or upgraded server becomes available.
// If canEdit is true, auth_paused, scope_required, and unsupported edits all return to pending.
// If canEdit is false, auth_paused/unsupported move to scope_required (preserving drafts cleanly).
// If canEdit is nil (legacy v0.12 server), auth_paused moves to unsupported (no retry loop).
func (s *Store) ResumeAccountEdits(origin, accountID string, canEdit *bool, now time.Time) (bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return false, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	nowStr := now.UTC().Format(time.RFC3339Nano)
	var res sql.Result
	var err error
	switch {
	case canEdit != nil && *canEdit:
		res, err = s.db.Exec(`
			UPDATE pending_edits
			SET state='pending', next_retry_at='', last_error_code='', last_error_message='', updated_at=?
			WHERE origin=? AND account_id=? AND state IN ('auth_paused', 'scope_required', 'unsupported')`,
			nowStr, origin, accountID)
	case canEdit != nil && !*canEdit:
		res, err = s.db.Exec(`
			UPDATE pending_edits
			SET state='scope_required', next_retry_at='',
				last_error_code='desktop_scope_forbidden',
				last_error_message='当前会话仅授权保存与读取，请在应用内重新登录同一账号以启用编辑同步。',
				updated_at=?
			WHERE origin=? AND account_id=? AND state IN ('pending', 'syncing', 'auth_paused', 'unsupported')`,
			nowStr, origin, accountID)
	default:
		res, err = s.db.Exec(`
			UPDATE pending_edits
			SET state='pending', next_retry_at='', last_error_code='', last_error_message='', updated_at=?
			WHERE origin=? AND account_id=? AND state='auth_paused'`,
			nowStr, origin, accountID)
	}
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

const selectPendingEditSQL = `
SELECT
	origin, account_id, collection_id,
	base_content_version, base_resource_version,
	base_manual_title, base_intent, base_plain_text,
	has_manual_title, manual_title,
	has_intent, intent,
	has_document, plain_text,
	idempotency_key, frozen_request_json,
	state, ever_sent, first_sent_at, last_attempt_at, next_retry_at,
	attempt_count, last_error_code, last_error_message, cloud_snapshot_json,
	created_at, updated_at
FROM pending_edits`

func getPendingEditTx(tx *sql.Tx, origin, accountID, collectionID string) (PendingEdit, bool, error) {
	row := tx.QueryRow(selectPendingEditSQL+` WHERE origin=? AND account_id=? AND collection_id=?`, origin, accountID, collectionID)
	return scanPendingEditRow(row)
}

func scanPendingEditRow(row *sql.Row) (PendingEdit, bool, error) {
	item, err := scanPendingEdit(row.Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return PendingEdit{}, false, nil
	}
	if err != nil {
		return PendingEdit{}, false, err
	}
	return item, true, nil
}

func scanPendingEditRows(rows *sql.Rows) (PendingEdit, error) {
	return scanPendingEdit(rows.Scan)
}

func scanPendingEdit(scan func(...any) error) (PendingEdit, error) {
	var e PendingEdit
	var hasTitle, hasIntent, hasDoc, everSent int
	var stateStr, firstSent, lastAttempt, nextRetry, cloudJSON, created, updated string
	if err := scan(
		&e.Origin, &e.AccountID, &e.CollectionID,
		&e.BaseContentVersion, &e.BaseResourceVersion,
		&e.BaseManualTitle, &e.BaseIntent, &e.BasePlainText,
		&hasTitle, &e.ManualTitle,
		&hasIntent, &e.Intent,
		&hasDoc, &e.PlainText,
		&e.IdempotencyKey, &e.FrozenRequestJSON,
		&stateStr, &everSent, &firstSent, &lastAttempt, &nextRetry,
		&e.AttemptCount, &e.LastErrorCode, &e.LastErrorMessage, &cloudJSON,
		&created, &updated,
	); err != nil {
		return PendingEdit{}, err
	}
	e.HasManualTitle = hasTitle != 0
	e.HasIntent = hasIntent != 0
	e.HasDocument = hasDoc != 0
	e.EverSent = everSent != 0
	e.State = EditState(stateStr)
	e.FirstSentAt = parseTimeOpt(firstSent)
	e.LastAttemptAt = parseTimeOpt(lastAttempt)
	e.NextRetryAt = parseTimeOpt(nextRetry)
	e.CreatedAt = parseTimeOpt(created)
	e.UpdatedAt = parseTimeOpt(updated)
	if cloudJSON != "" {
		var c api.Collection
		if json.Unmarshal([]byte(cloudJSON), &c) == nil {
			e.CloudSnapshot = &c
			e.CloudPlainEditable = api.IsPlainParagraphDocument(c.Document)
		}
	}
	return e, nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// FormatDraftText formats the preserved local edit draft for one-click clipboard copy.
func (e PendingEdit) FormatDraftText() string {
	var parts []string
	if e.HasManualTitle {
		parts = append(parts, fmt.Sprintf("标题：%s", e.ManualTitle))
	}
	if e.HasIntent {
		parts = append(parts, fmt.Sprintf("用途：%s", e.Intent))
	}
	if e.HasDocument {
		parts = append(parts, e.PlainText)
	}
	return strings.Join(parts, "\n\n")
}
