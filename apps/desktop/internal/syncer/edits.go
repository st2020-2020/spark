package syncer

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/store"
)

// SyncPendingEdits submits due pending_edits for the currently connected account only.
// Strictly isolated from new-capture outbox_items, stops immediately on 401/scope/unsupported,
// and never crosses accounts.
func (e *Engine) SyncPendingEdits(ctx context.Context) {
	if e.client == nil {
		return
	}
	sess, err := e.creds.Load()
	if err != nil || sess.Token == "" || sess.AccountID == "" {
		return
	}
	now := e.now()
	if !sess.ExpiresAt.IsZero() && !sess.ExpiresAt.After(now) {
		changed, err := e.pauseExpired(sess.Token, now)
		if err != nil {
			slog.Warn("无法暂停已到期账号的待同步改稿", "error", err)
		}
		if changed {
			e.notifyChange()
		}
		return
	}

	due, err := e.store.ListDuePendingEdits(sess.Origin, sess.AccountID, now)
	if err != nil || len(due) == 0 {
		return
	}

	for _, candidate := range due {
		if ctx.Err() != nil {
			return
		}
		curSess, err := e.creds.Load()
		if err != nil || curSess.Token != sess.Token || curSess.AccountID != sess.AccountID || !curSess.Public(e.now()).Connected {
			return
		}
		if stop := e.processEdit(ctx, curSess, candidate.CollectionID); stop {
			e.notifyChange()
			return
		}
		e.notifyChange()
	}
}

// RefreshSessionCapability probes GET /api/v1/desktop/session to detect whether the server
// supports desktop editing and whether this session was authorized for edits (true / false / nil).
func (e *Engine) RefreshSessionCapability(ctx context.Context, sess auth.StoredSession) error {
	if e.client == nil || sess.Token == "" || sess.AccountID == "" {
		return nil
	}
	if !sess.Public(e.now()).Connected {
		return nil
	}
	ds, err := e.client.GetDesktopSession(ctx, sess)
	if err != nil {
		if isUnauthorized(err) {
			_ = e.HandleUnauthorized(sess.Token)
		}
		return err
	}
	capChanged, err := e.creds.UpdateCanEdit(sess.Token, ds.CanEdit)
	if err != nil {
		return err
	}
	var resumed bool
	_ = e.withActiveSession(sess, e.now(), func() error {
		var rerr error
		resumed, rerr = e.store.ResumeAccountEdits(sess.Origin, sess.AccountID, ds.CanEdit, e.now())
		return rerr
	})
	if capChanged || resumed {
		e.notifyChange()
		if ds.CanEdit != nil && *ds.CanEdit {
			e.Trigger()
		}
	}
	return nil
}

// processEdit atomically claims the latest pending row for collectionID inside SQLite,
// sends ONLY that claimed request (CAS-keyed by idempotency_key), and never lets a
// stale response or error overwrite or delete a newer local edit.
func (e *Engine) processEdit(ctx context.Context, sess auth.StoredSession, collectionID string) (stop bool) {
	now := e.now()

	// If session is already known to lack edit scope on a v0.13+ server, pause cleanly without looping.
	if sess.CanEdit != nil && !*sess.CanEdit {
		_ = e.withActiveSession(sess, now, func() error {
			_, err := e.store.MarkAccountEditsState(
				sess.Origin, sess.AccountID, store.EditScopeRequired,
				"desktop_scope_forbidden",
				"当前会话仅授权保存与读取，本机改稿已保留。请在应用内重新登录同一账号以启用跨端编辑。",
				now,
			)
			return err
		})
		return true
	}

	var edit store.PendingEdit
	var claimed bool
	if err := e.withActiveSession(sess, now, func() error {
		var cerr error
		edit, claimed, cerr = e.store.ClaimEditForSync(sess.Origin, sess.AccountID, collectionID, now)
		return cerr
	}); err != nil || !claimed {
		return false
	}

	wasEverSent := edit.EverSent

	// Record outbound attempt BEFORE PATCH so a crash or dropped 200 preserves
	// ever_sent=1, frozen_request_json, and idempotency_key for lossless retry.
	marked, err := e.store.MarkEditSent(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, e.now())
	if err != nil || !marked {
		return false
	}

	read := e.store.BeginCollectionRead(sess.AccountID)
	defer read.Close()
	col, replayed, err := e.client.UpdateCollectionRaw(ctx, sess, edit.CollectionID, edit.IdempotencyKey, []byte(edit.FrozenRequestJSON))
	if err == nil {
		if replayed {
			return e.verifyReplayedEdit(ctx, sess, edit)
		}
		return e.completeEditReceipt(sess, read, edit, col)
	}

	if ctx.Err() != nil {
		// Interrupted during shutdown: startup ResetInterruptedSyncingEdits returns this row to pending with same key.
		return true
	}
	if isUnauthorized(err) {
		_ = e.HandleUnauthorized(sess.Token)
		return true
	}

	if ae, ok := api.AsAPIError(err); ok {
		switch {
		case (ae.Status == http.StatusForbidden && ae.Code == "desktop_scope_forbidden") ||
			ae.Status == http.StatusMethodNotAllowed ||
			ae.Status == http.StatusNotImplemented:
			return e.classifyEditPermissionError(ctx, sess, edit, wasEverSent)

		case ae.Status == http.StatusConflict && ae.Code == "content_conflict":
			return e.handleEditConflict(ctx, sess, edit)

		case ae.Status == http.StatusUnprocessableEntity && ae.Code == "desktop_document_unsupported":
			// Cloud document may have gained rich text since our cached snapshot; fetch latest cloud copy for conflict UI.
			return e.handleEditConflict(ctx, sess, edit)

		case ae.Status == http.StatusConflict && ae.Code == "operation_in_progress":
			wait := ae.RetryAfter
			if wait <= 0 {
				wait = 3 * time.Second
			}
			_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, ae.Message, e.now().Add(wait), e.now())
			return false

		case ae.Status == http.StatusNotFound ||
			ae.Status == http.StatusGone ||
			(ae.Status == http.StatusConflict && isDeletedEditCode(ae.Code)):
			return e.handleEditDeleted(ctx, sess, edit, ae)

		case ae.Status == http.StatusConflict ||
			ae.Status == http.StatusBadRequest ||
			ae.Status == http.StatusForbidden ||
			ae.Status == http.StatusUnprocessableEntity ||
			ae.Status == http.StatusRequestEntityTooLarge:
			msg := ae.Message
			if msg == "" {
				msg = "云端拒绝了此次修改，已保留本机改稿供核对与复制。"
			}
			_ = e.store.MarkEditNeedsReview(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, msg, e.now())
			return false

		case ae.Status == http.StatusTooManyRequests || ae.Status >= 500:
			wait := ae.RetryAfter
			if wait <= 0 {
				wait = backoffDuration(edit.AttemptCount)
			}
			_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, ae.Message, e.now().Add(wait), e.now())
			return false
		}
	}

	// Transient network error / dropped 200 response: retry later using exact same frozen JSON + Idempotency-Key.
	_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "network_error", err.Error(), e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
	return false
}

// completeEditReceipt persists a successful PATCH receipt into local cache and removes
// the matching pending_edit row ONLY when cache persistence succeeds and the collection
// was not concurrently deleted or rejected as stale.
func (e *Engine) completeEditReceipt(sess auth.StoredSession, read *store.CollectionRead, edit store.PendingEdit, col api.Collection) bool {
	if col.ID != edit.CollectionID {
		_ = e.store.MarkEditNeedsReview(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "receipt_mismatch", "云端编辑回执编号不符，已保留本机改稿供核对。", e.now())
		return false
	}
	if col.DeletedAt != nil {
		_, _ = read.DeleteVersion(col.ID, col.ResourceVersion)
		_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "collection_deleted", "该收藏已在云端删除，本机改稿已保留供复制。", &col, e.now())
		return false
	}

	var accepted bool
	err := e.withActiveSession(sess, e.now(), func() error {
		var aerr error
		accepted, aerr = read.ApplyDetail(col)
		if aerr != nil {
			return aerr
		}
		if accepted {
			_, aerr = e.store.DeleteSyncedEdit(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey)
			return aerr
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, errSessionReplaced) {
			// Session switched mid-flight; leave row recoverable under its original account for next resume.
			_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "session_switched", "账号已切换，原修改记录已保留。", e.now(), e.now())
			return true
		}
		// Local DB persistence failed: keep recoverable state so next tick retries idempotently.
		_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "local_db_error", "未能写入本机回执，稍后自动重试。", e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
		return false
	}
	if accepted {
		return false
	}

	// Cache rejected col (!accepted): either the item was deleted/tombstoned concurrently,
	// or a newer cloud version is already cached. Never falsely claim synced without verifying!
	curSum, stillLive, serr := e.store.GetCachedCollectionSummary(sess.AccountID, edit.CollectionID)
	if serr != nil {
		_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "local_db_error", "正在重新核对本机缓存状态。", e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
		return false
	}
	if !stillLive {
		_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "collection_deleted", "该收藏已在云端移入回收站或被删除，本机改稿已保留供复制。", nil, e.now())
		return false
	}
	if col.ResourceVersion > 0 && curSum.ResourceVersion > col.ResourceVersion {
		// Newer cloud version already exists locally; keep draft as needs_review rather than silently dropping it
		// without knowing whether the newer cloud version superseded or overwrote our fields.
		_ = e.store.MarkEditNeedsReview(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "newer_cloud_version", "云端已有更新版本，本机回执未覆盖新版，原改稿留在本机供核对。", e.now())
		return false
	}
	_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "cache_fenced", "缓存正在刷新，稍后重新核对修改回执。", e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
	return false
}

// verifyReplayedEdit checks current cloud state via GET /collections/{id} whenever PATCH
// returns Idempotent-Replayed: true so an old replayed 200 never overwrites a newer cloud
// revision and never silently drops a draft for an item deleted after the original PATCH.
func (e *Engine) verifyReplayedEdit(ctx context.Context, sess auth.StoredSession, edit store.PendingEdit) (stop bool) {
	verifyRead := e.store.BeginCollectionRead(sess.AccountID)
	defer verifyRead.Close()
	curCol, err := e.client.GetCollection(ctx, sess, edit.CollectionID)
	if err == nil {
		if curCol.ID != edit.CollectionID {
			_ = e.store.MarkEditNeedsReview(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "receipt_mismatch", "云端回执编号不符，已保留本机改稿供核对。", e.now())
			return false
		}
		if curCol.DeletedAt != nil {
			_, _ = verifyRead.DeleteVersion(curCol.ID, curCol.ResourceVersion)
			_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "collection_deleted", "原修改曾写入云端，但该收藏当前已在回收站。本机改稿已保留供复制。", &curCol, e.now())
			return false
		}
		return e.completeEditReceipt(sess, verifyRead, edit, curCol)
	}
	if isUnauthorized(err) {
		_ = e.HandleUnauthorized(sess.Token)
		return true
	}
	if ae, ok := api.AsAPIError(err); ok && (ae.Status == http.StatusNotFound || ae.Status == http.StatusGone) {
		_, _ = verifyRead.Delete(edit.CollectionID)
		_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, "原修改曾写入云端，但该收藏当前已被永久删除。本机改稿已保留供复制。", nil, e.now())
		return false
	}
	_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "verify_retry", err.Error(), e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
	return false
}

func (e *Engine) classifyEditPermissionError(ctx context.Context, sess auth.StoredSession, edit store.PendingEdit, wasEverSent bool) (stop bool) {
	// Only clear ever_sent if this exact request had never been sent prior to this
	// rejected attempt (never resetting ever_sent on rows with unknown earlier outcomes).
	if !wasEverSent {
		_ = e.store.ClearRejectedEditEverSent(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey)
	}

	ds, err := e.client.GetDesktopSession(ctx, sess)
	if err != nil {
		if isUnauthorized(err) {
			_ = e.HandleUnauthorized(sess.Token)
			return true
		}
		_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "capability_probe_retry", err.Error(), e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
		return false
	}
	_, _ = e.creds.UpdateCanEdit(sess.Token, ds.CanEdit)
	now := e.now()
	switch {
	case ds.CanEdit != nil && !*ds.CanEdit:
		_ = e.withActiveSession(sess, now, func() error {
			_, err := e.store.MarkAccountEditsState(
				sess.Origin, sess.AccountID, store.EditScopeRequired,
				"desktop_scope_forbidden",
				"当前会话来自早期版本或旧网页配对，仅授权保存与读取。本机改稿已安全保留，请在应用内重新登录同一账号以启用编辑同步。",
				now,
			)
			return err
		})
		return true
	case ds.CanEdit == nil:
		_ = e.withActiveSession(sess, now, func() error {
			_, err := e.store.MarkAccountEditsState(
				sess.Origin, sess.AccountID, store.EditUnsupported,
				"desktop_edit_unsupported",
				"当前连接的服务端尚未开放桌面端编辑，本机改稿已安全保留，升级服务端后可自动同步，或复制改稿前往网页版编辑。",
				now,
			)
			return err
		})
		return true
	default:
		// Session already has can_edit=true: 403 indicates forbidden write fields, NOT missing session scope.
		_ = e.store.MarkEditNeedsReview(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "desktop_scope_forbidden", "服务端拒绝了此次编辑字段，本机改稿已保留供核对与复制。", now)
		return false
	}
}

func (e *Engine) handleEditConflict(ctx context.Context, sess auth.StoredSession, edit store.PendingEdit) (stop bool) {
	verifyRead := e.store.BeginCollectionRead(sess.AccountID)
	defer verifyRead.Close()
	curCol, err := e.client.GetCollection(ctx, sess, edit.CollectionID)
	if err == nil {
		if curCol.DeletedAt != nil {
			_, _ = verifyRead.DeleteVersion(curCol.ID, curCol.ResourceVersion)
			_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "collection_deleted", "这条收藏已在云端移入回收站，本机改稿已保留供复制，不会自动恢复。", &curCol, e.now())
			return false
		}
		_, _ = verifyRead.ApplyDetail(curCol)
		_ = e.store.MarkEditConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, curCol, "content_conflict", "云端内容已更新，请对照本地修改与云端最新版后再决定保留或重新提交。", e.now())
		return false
	}
	if isUnauthorized(err) {
		_ = e.HandleUnauthorized(sess.Token)
		return true
	}
	if ae, ok := api.AsAPIError(err); ok && (ae.Status == http.StatusNotFound || ae.Status == http.StatusGone) {
		_, _ = verifyRead.Delete(edit.CollectionID)
		_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, "这条收藏已在云端永久删除，本机改稿已保留供复制，不会自动复活。", nil, e.now())
		return false
	}
	_ = e.store.MarkEditRetry(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, "conflict_fetch_retry", err.Error(), e.now().Add(backoffDuration(edit.AttemptCount)), e.now())
	return false
}

func (e *Engine) handleEditDeleted(ctx context.Context, sess auth.StoredSession, edit store.PendingEdit, ae *api.APIError) (stop bool) {
	read := e.store.BeginCollectionRead(sess.AccountID)
	defer read.Close()
	if ae.Status == http.StatusNotFound || ae.Status == http.StatusGone {
		_, _ = read.Delete(edit.CollectionID)
		msg := "这条收藏已在云端永久删除或不存在，无法提交修改。本机改稿已完整保留供复制。"
		if ae.Status == http.StatusGone || ae.Code == "collection_purged" {
			msg = "这条收藏已在云端永久清除，无法提交修改，也不会自动复活。本机改稿已完整保留供复制。"
		}
		_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, msg, nil, e.now())
		return false
	}
	// For 409 collection_in_trash / collection_deleted, read current detail to record its true deleted_at resource_version tombstone.
	curCol, err := e.client.GetCollection(ctx, sess, edit.CollectionID)
	if err == nil && curCol.DeletedAt != nil {
		_, _ = read.DeleteVersion(curCol.ID, curCol.ResourceVersion)
		_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, "这条收藏已在云端移入回收站，无法直接提交修改。本机改稿已完整保留供复制。", &curCol, e.now())
		return false
	}
	if isUnauthorized(err) {
		_ = e.HandleUnauthorized(sess.Token)
		return true
	}
	_, _ = read.Delete(edit.CollectionID)
	_ = e.store.MarkEditDeletedConflict(sess.Origin, sess.AccountID, edit.CollectionID, edit.IdempotencyKey, ae.Code, "这条收藏已在云端移入回收站或被删除，本机改稿已完整保留供复制。", nil, e.now())
	return false
}

func isDeletedEditCode(code string) bool {
	switch code {
	case "collection_deleted", "already_deleted", "in_trash", "collection_in_trash", "not_active":
		return true
	default:
		return false
	}
}
