package syncer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/store"
)

const (
	UploadRetention    = 24 * time.Hour
	UploadResignCutoff = 15 * time.Minute
	IdempotencyWindow  = 7 * 24 * time.Hour
	syncPageLimit      = 100
	maxSyncPages       = 500
	syncMinInterval    = 3 * time.Second
	syncBackgroundTick = 30 * time.Second
)

// BackendClient is the minimal strict whitelist interface needed by Engine.
type BackendClient interface {
	CreateCollectionRaw(ctx context.Context, session auth.StoredSession, idempotencyKey string, frozenJSON []byte) (api.Collection, bool, error)
	UpdateCollectionRaw(ctx context.Context, session auth.StoredSession, id, idempotencyKey string, frozenJSON []byte) (api.Collection, bool, error)
	GetDesktopSession(ctx context.Context, session auth.StoredSession) (api.DesktopSession, error)
	GetCollection(ctx context.Context, session auth.StoredSession, id string) (api.Collection, error)
	GetSyncChanges(ctx context.Context, session auth.StoredSession, cursor string, limit int) (api.SyncChangesPage, error)
	ListCollections(ctx context.Context, session auth.StoredSession, scope string, filter api.CollectionFilter, cursor string, limit int) (api.CollectionPage, error)
	ListProjects(ctx context.Context, session auth.StoredSession, state, query, cursor string, limit int) (api.ProjectPage, error)
	ListTags(ctx context.Context, session auth.StoredSession, query, cursor string, limit int) (api.TagPage, error)
	SearchCollections(ctx context.Context, session auth.StoredSession, query, projectID, tagID, cursor string, limit int) (api.SearchPage, error)
	CreateUpload(ctx context.Context, session auth.StoredSession, idempotencyKey string, req api.UploadRequest) (api.UploadGrant, error)
	GetUpload(ctx context.Context, session auth.StoredSession, uploadID string) (api.Upload, error)
	CompleteUpload(ctx context.Context, session auth.StoredSession, uploadID string) (api.Upload, error)
	UploadObjectToOSS(ctx context.Context, grant api.UploadGrant, data []byte) error
}

// Engine drives account-isolated outbox syncing and cache refreshing.
type Engine struct {
	store  *store.Store
	creds  *auth.Sessions
	client BackendClient
	nowFn  func() time.Time

	mu           sync.Mutex
	onChange     func()
	wakeCh       chan struct{}
	catalogCh    chan struct{}
	syncCh       chan struct{}
	catalogMu    sync.Mutex
	catalogToken string
	catalogNext  time.Time
	syncMu       sync.Mutex
	syncToken    string
	syncNext     time.Time
}

func New(st *store.Store, creds *auth.Sessions, client BackendClient) *Engine {
	return &Engine{
		store:     st,
		creds:     creds,
		client:    client,
		nowFn:     time.Now,
		wakeCh:    make(chan struct{}, 1),
		catalogCh: make(chan struct{}, 1),
		syncCh:    make(chan struct{}, 1),
	}
}

// SetClock overrides the clock for deterministic unit tests.
func (e *Engine) SetClock(fn func() time.Time) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if fn != nil {
		e.nowFn = fn
	}
}

func (e *Engine) now() time.Time {
	e.mu.Lock()
	fn := e.nowFn
	e.mu.Unlock()
	return fn().UTC()
}

func (e *Engine) SetOnChange(fn func()) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.onChange = fn
}

func (e *Engine) notifyChange() {
	e.mu.Lock()
	cb := e.onChange
	e.mu.Unlock()
	if cb != nil {
		cb()
	}
}

// HandleUnauthorized handles a 401 from any authenticated API request.
func (e *Engine) HandleUnauthorized(token string) error {
	changed, err := e.creds.Expire(token)
	if !changed || err != nil {
		return err
	}
	// Expire and the SQLite update can straddle a new login. Verify ownership
	// while holding the session read lock through the queue update.
	_, err = e.pauseExpired(token, time.Now())
	e.notifyChange()
	return err
}

func (e *Engine) pauseExpired(token string, now time.Time) (bool, error) {
	var changed bool
	err := e.creds.WithCurrent(func(current auth.StoredSession) error {
		if current.Token != token || !current.Public(now).Expired {
			return nil
		}
		outboxChanged, err := e.store.PauseAccountQueueOn401(current.AccountID, "desktop_session_expired", "桌面会话已失效，请重新登录后再同步。", now)
		if err != nil {
			return err
		}
		editsChanged, err := e.store.PauseAccountEditsOn401(current.Origin, current.AccountID, "desktop_session_expired", "桌面会话已失效，请重新登录后再同步。", now)
		if err != nil {
			return err
		}
		changed = outboxChanged || editsChanged
		return nil
	})
	return changed, err
}

// Trigger wakes the background sync loop immediately.
func (e *Engine) Trigger() {
	select {
	case e.wakeCh <- struct{}{}:
	default:
	}
}

// RequestCatalog coalesces login and panel-open events without blocking UI callbacks.
func (e *Engine) RequestCatalog() {
	select {
	case e.catalogCh <- struct{}{}:
	default:
	}
}

// RequestSync coalesces startup, login, foreground, and reconnect incremental sync triggers.
func (e *Engine) RequestSync() {
	select {
	case e.syncCh <- struct{}{}:
	default:
	}
}

// Run starts the background outbox + cache refresh loop until ctx is cancelled.
func (e *Engine) Run(ctx context.Context) {
	if sess, err := e.creds.Load(); err == nil && sess.AccountID != "" {
		now := e.now()
		_ = e.store.ResetInterruptedSyncing(sess.AccountID, now)
		_ = e.store.ResetInterruptedSyncingEdits(sess.Origin, sess.AccountID, now)
	}
	ticker := time.NewTicker(8 * time.Second)
	defer ticker.Stop()
	// Directory pagination may be slow. It must not hold up the offline outbox.
	catalogDone := make(chan struct{})
	go func() {
		defer close(catalogDone)
		for {
			select {
			case <-ctx.Done():
				return
			case <-e.catalogCh:
				if s, err := e.creds.Load(); err == nil && s.Public(e.now()).Connected {
					if err := e.refreshCatalog(ctx, s, false); err != nil && ctx.Err() == nil {
						slog.Warn("桌面目录刷新失败，保留本机缓存")
					}
				}
			}
		}
	}()
	defer func() { <-catalogDone }()

	// Incremental collection sync runs on its own serialized worker so network latency
	// never blocks offline capture or outbox delivery.
	syncDone := make(chan struct{})
	go func() {
		defer close(syncDone)
		syncTicker := time.NewTicker(syncBackgroundTick)
		defer syncTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-e.syncCh:
				if _, err := e.SyncChanges(ctx, false); err != nil && ctx.Err() == nil && !isUnauthorized(err) {
					slog.Warn("桌面增量同步失败，保留本机缓存", "error", err)
				}
			case <-syncTicker.C:
				if _, err := e.SyncChanges(ctx, false); err != nil && ctx.Err() == nil && !isUnauthorized(err) {
					slog.Warn("桌面定时增量同步失败，保留本机缓存", "error", err)
				}
			}
		}
	}()
	defer func() { <-syncDone }()

	e.RequestCatalog()
	e.RequestSync()
	var lastToken string
	for {
		now := e.now()
		var switched bool
		var switchedSess auth.StoredSession
		err := e.creds.WithCurrent(func(s auth.StoredSession) error {
			if s.Token == lastToken || !s.Public(now).Connected {
				return nil
			}
			if err := e.store.ResumeAuthPaused(s.AccountID, now); err != nil {
				return err
			}
			if _, err := e.store.ResumeAccountEdits(s.Origin, s.AccountID, s.CanEdit, now); err != nil {
				return err
			}
			lastToken = s.Token
			switched = true
			switchedSess = s
			return nil
		})
		if err != nil {
			slog.Warn("无法恢复当前账号的发件箱", "error", err)
		}
		if switched {
			if switchedSess.CanEdit == nil {
				_ = e.RefreshSessionCapability(ctx, switchedSess)
			}
			e.RequestSync()
			e.RequestCatalog()
		}
		e.SyncOnce(ctx)
		select {
		case <-ctx.Done():
			return
		case <-e.wakeCh:
		case <-ticker.C:
		}
	}
}

// SyncOnce processes all due outbox items for the currently active account only.
// Stops immediately on 401 and never crosses accounts.
func (e *Engine) SyncOnce(ctx context.Context) {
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
			slog.Warn("无法暂停已到期账号的发件箱", "error", err)
		}
		if changed {
			e.notifyChange()
		}
		return
	}

	items, err := e.store.ListDueOutbox(sess.AccountID, now)
	if err == nil {
		for _, item := range items {
			if ctx.Err() != nil {
				return
			}
			// Re-check active session before every item so an account switch mid-tick never crosses queues.
			curSess, err := e.creds.Load()
			if err != nil || curSess.Token != sess.Token || !curSess.Public(e.now()).Connected {
				return
			}
			if stop := e.processItem(ctx, curSess, item); stop {
				e.notifyChange()
				return
			}
			e.notifyChange()
		}
	}

	e.SyncPendingEdits(ctx)
}

// RefreshRemoteCache pulls incremental collection changes (with legacy fallback)
// and refreshes active projects and tags into local SQLite.
func (e *Engine) RefreshRemoteCache(ctx context.Context) error {
	if e.client == nil {
		return nil
	}
	sess, err := e.creds.Load()
	if err != nil || sess.Token == "" || sess.AccountID == "" {
		return nil
	}
	now := e.now()
	if !sess.ExpiresAt.IsZero() && !sess.ExpiresAt.After(now) {
		return &api.APIError{Status: http.StatusUnauthorized, Code: "desktop_session_expired", Message: "桌面会话已到期，请重新登录。"}
	}

	if err := e.RefreshSessionCapability(ctx, sess); isUnauthorized(err) {
		return err
	}
	if _, err := e.SyncChanges(ctx, true); err != nil {
		return err
	}
	return e.refreshCatalog(ctx, sess, true)
}

// SyncChanges synchronizes the currently connected account's collection cache via
// GET /api/v1/sync/changes. On first sync or cursor expiration (410/400 invalid_cursor),
// it performs a full high-watermark + pagination + catch-up rebuild and atomically
// replaces the old cache only after the rebuild completes. When connected to an older
// server that does not expose /sync/changes (404/405/501), it falls back to the legacy
// latest-50 active collection refresh.
func (e *Engine) SyncChanges(ctx context.Context, force bool) (bool, error) {
	if e.client == nil {
		return false, nil
	}
	e.syncMu.Lock()
	defer e.syncMu.Unlock()

	sess, err := e.creds.Load()
	if err != nil || sess.Token == "" || sess.AccountID == "" {
		return false, nil
	}
	now := e.now()
	if !sess.Public(now).Connected {
		if force {
			return false, &api.APIError{Status: http.StatusUnauthorized, Code: "desktop_session_expired", Message: "桌面会话已到期，请重新登录。"}
		}
		return false, nil
	}
	if !force && e.syncToken == sess.Token && now.Before(e.syncNext) {
		return false, nil
	}
	e.syncToken = sess.Token
	e.syncNext = now.Add(syncMinInterval)

	state, err := e.store.GetSyncState(sess.Origin, sess.AccountID)
	if err != nil {
		return false, err
	}
	if !state.Initialized || state.Cursor == "" {
		changed, supported, err := e.rebuildSyncCache(ctx, sess)
		if !supported {
			return e.legacyRefreshCollections(ctx, sess)
		}
		return changed, err
	}

	cur := state.Cursor
	var anyChanged bool
	var notifiedByRebuild bool
	defer func() {
		if anyChanged && !notifiedByRebuild {
			e.notifyChange()
		}
	}()

	conflictRetries := 0
	for range maxSyncPages {
		if ctx.Err() != nil {
			return anyChanged, ctx.Err()
		}
		if !e.isSessionStillActive(sess) {
			return anyChanged, nil
		}
		syncRead := e.store.BeginCollectionRead(sess.AccountID)
		page, err := e.client.GetSyncChanges(ctx, sess, cur, syncPageLimit)
		if err != nil {
			syncRead.Close()
			if isUnauthorized(err) {
				_ = e.HandleUnauthorized(sess.Token)
				return anyChanged, err
			}
			if isSyncUnsupported(err) {
				return e.legacyRefreshCollections(ctx, sess)
			}
			if isSyncRebuildError(err) {
				rebuilt, supported, rerr := e.rebuildSyncCache(ctx, sess)
				if !supported {
					return e.legacyRefreshCollections(ctx, sess)
				}
				if rebuilt {
					notifiedByRebuild = true
				}
				return anyChanged || rebuilt, rerr
			}
			return anyChanged, err
		}
		if page.Cursor == "" {
			syncRead.Close()
			return anyChanged, errors.New("增量同步响应缺少游标")
		}
		if page.HasMore && page.Cursor == cur {
			syncRead.Close()
			return anyChanged, errors.New("增量同步游标未前进")
		}
		var pageChanged bool
		err = e.withActiveSession(sess, e.now(), func() error {
			var aerr error
			pageChanged, aerr = e.store.ApplySyncChangesPageWithRead(sess.Origin, sess.AccountID, cur, syncRead, page, e.now())
			return aerr
		})
		syncRead.Close()
		if err != nil {
			if errors.Is(err, store.ErrSyncForegroundConflict) {
				conflictRetries++
				if conflictRetries > 5 {
					return anyChanged, err
				}
				// Re-read from cur without advancing the cursor so foreground delete/write takes precedence.
				continue
			}
			if errors.Is(err, errSessionReplaced) || errors.Is(err, store.ErrSyncCursorConflict) {
				return anyChanged, nil
			}
			return anyChanged, err
		}
		conflictRetries = 0
		if pageChanged {
			anyChanged = true
		}
		cur = page.Cursor
		if !page.HasMore {
			break
		}
	}
	return anyChanged, nil
}

func (e *Engine) legacyRefreshCollections(ctx context.Context, sess auth.StoredSession) (bool, error) {
	if !e.isSessionStillActive(sess) {
		return false, nil
	}
	page, err := e.CollectionPage(ctx, sess, api.CollectionFilter{}, "", 50)
	if err != nil {
		return false, err
	}
	if len(page.Items) > 0 {
		e.notifyChange()
	}
	return len(page.Items) > 0, nil
}

var errSessionReplaced = errors.New("desktop session replaced")

func (e *Engine) isSessionStillActive(sess auth.StoredSession) bool {
	current, err := e.creds.Load()
	return err == nil &&
		current.Token == sess.Token &&
		current.AccountID == sess.AccountID &&
		current.Origin == sess.Origin &&
		current.Public(e.now()).Connected
}

// withActiveSession verifies credential ownership under Sessions' read lock before
// executing a local SQLite sync mutation, preventing writes across account/session swaps.
func (e *Engine) withActiveSession(sess auth.StoredSession, now time.Time, fn func() error) error {
	return e.creds.WithCurrent(func(current auth.StoredSession) error {
		if current.Token != sess.Token ||
			current.AccountID != sess.AccountID ||
			current.Origin != sess.Origin ||
			!current.Public(now).Connected {
			return errSessionReplaced
		}
		return fn()
	})
}

// rebuildSyncCache obtains the current high-watermark cursor, streams all active
// summaries page-by-page into SQLite staging tables via GET /api/v1/collections,
// catches up deltas from the high-watermark into staging, and atomically swaps
// cached_collections + sync_tombstones + sync_state inside SQLite only after success.
// Any failure, cancellation, or foreground-write conflict preserves the existing cache
// and outbox; foreground-write conflicts trigger a bounded restart so newer foreground
// versions or deletions are never clobbered or resurrected.
func (e *Engine) rebuildSyncCache(ctx context.Context, sess auth.StoredSession) (changed bool, supported bool, err error) {
	defer e.store.AbortSyncRebuild(sess.Origin, sess.AccountID)

	for range 3 {
		if ctx.Err() != nil {
			return false, true, ctx.Err()
		}
		var fgGen uint64
		if err := e.withActiveSession(sess, e.now(), func() error {
			var berr error
			fgGen, berr = e.store.BeginSyncRebuild(sess.Origin, sess.AccountID)
			return berr
		}); err != nil {
			if errors.Is(err, errSessionReplaced) {
				return false, true, nil
			}
			return false, true, err
		}

		wmPage, err := e.client.GetSyncChanges(ctx, sess, "", 0)
		if err != nil {
			if isUnauthorized(err) {
				_ = e.HandleUnauthorized(sess.Token)
				return false, true, err
			}
			if isSyncUnsupported(err) {
				return false, false, nil
			}
			return false, true, err
		}
		if wmPage.Cursor == "" {
			return false, true, errors.New("同步高水位游标为空")
		}

		// Stream all active summaries page-by-page directly into SQLite staging tables
		// so full rebuilds never buffer the entire collection library in Go memory.
		for listCursor := ""; ; {
			if ctx.Err() != nil {
				return false, true, ctx.Err()
			}
			if !e.isSessionStillActive(sess) {
				return false, true, nil
			}
			page, err := e.client.ListCollections(ctx, sess, "active", api.CollectionFilter{}, listCursor, syncPageLimit)
			if err != nil {
				if isUnauthorized(err) {
					_ = e.HandleUnauthorized(sess.Token)
				}
				return false, true, err
			}
			if err := e.withActiveSession(sess, e.now(), func() error {
				return e.store.StageRebuildCollectionsPage(sess.Origin, sess.AccountID, page.Items)
			}); err != nil {
				if errors.Is(err, errSessionReplaced) {
					return false, true, nil
				}
				return false, true, err
			}
			if page.NextCursor == "" {
				break
			}
			if page.NextCursor == listCursor {
				return false, true, errors.New("收藏重建分页游标未前进")
			}
			listCursor = page.NextCursor
		}

		// Catch up every change that happened during enumeration starting from the high-watermark.
		cur := wmPage.Cursor
		expiredDuringCatchUp := false
		caughtUp := false
		for range maxSyncPages {
			if ctx.Err() != nil {
				return false, true, ctx.Err()
			}
			if !e.isSessionStillActive(sess) {
				return false, true, nil
			}
			page, err := e.client.GetSyncChanges(ctx, sess, cur, syncPageLimit)
			if err != nil {
				if isUnauthorized(err) {
					_ = e.HandleUnauthorized(sess.Token)
					return false, true, err
				}
				if isSyncUnsupported(err) {
					return false, false, nil
				}
				if isSyncRebuildError(err) {
					expiredDuringCatchUp = true
					break
				}
				return false, true, err
			}
			if page.Cursor == "" {
				return false, true, errors.New("增量追赶响应缺少游标")
			}
			if page.HasMore && page.Cursor == cur {
				return false, true, errors.New("增量追赶游标未前进")
			}
			if len(page.Changes) > 0 {
				if err := e.withActiveSession(sess, e.now(), func() error {
					return e.store.StageRebuildChangesPage(sess.Origin, sess.AccountID, page.Changes, e.now())
				}); err != nil {
					if errors.Is(err, errSessionReplaced) {
						return false, true, nil
					}
					return false, true, err
				}
			}
			cur = page.Cursor
			if !page.HasMore {
				caughtUp = true
				break
			}
		}
		if expiredDuringCatchUp {
			continue
		}
		if !caughtUp {
			return false, true, errors.New("增量追赶页数超出上限")
		}

		if err := e.withActiveSession(sess, e.now(), func() error {
			return e.store.CommitSyncRebuild(sess.Origin, sess.AccountID, cur, fgGen, e.now())
		}); err != nil {
			if errors.Is(err, errSessionReplaced) {
				return false, true, nil
			}
			if errors.Is(err, store.ErrRebuildStale) {
				// A foreground read/write/delete landed during this rebuild; restart with a fresh watermark.
				continue
			}
			return false, true, err
		}
		e.notifyChange()
		return true, true, nil
	}
	return false, true, errors.New("同步重建期间发生并发变更或游标连续过期，保留现有缓存稍后重试")
}

func isSyncUnsupported(err error) bool {
	ae, ok := api.AsAPIError(err)
	return ok && (ae.Status == http.StatusNotFound || ae.Status == http.StatusMethodNotAllowed || ae.Status == http.StatusNotImplemented)
}

func isSyncRebuildError(err error) bool {
	ae, ok := api.AsAPIError(err)
	if !ok {
		return false
	}
	if ae.Status == http.StatusGone {
		return true
	}
	return ae.Status == http.StatusBadRequest && ae.Code == "invalid_cursor"
}

// CollectionPage applies the same deletion ordering to foreground and background reads.
func (e *Engine) CollectionPage(ctx context.Context, sess auth.StoredSession, filter api.CollectionFilter, cursor string, limit int) (api.CollectionPage, error) {
	read := e.store.BeginCollectionRead(sess.AccountID)
	defer read.Close()
	page, err := e.client.ListCollections(ctx, sess, "active", filter, cursor, limit)
	if err == nil {
		page.Items, err = read.ApplyPage(page.Items)
	}
	return page, err
}

func (e *Engine) refreshCatalog(ctx context.Context, sess auth.StoredSession, force bool) error {
	e.catalogMu.Lock()
	defer e.catalogMu.Unlock()
	now := e.now()
	if e.client == nil || (!force && e.catalogToken == sess.Token && now.Before(e.catalogNext)) {
		return nil
	}
	current, err := e.creds.Load()
	if err != nil || current.Token != sess.Token || current.AccountID != sess.AccountID || !current.Public(now).Connected {
		return nil
	}
	e.catalogToken = sess.Token
	// A repeated menu click while offline should use the existing directory immediately.
	e.catalogNext = now.Add(15 * time.Second)
	projects := []api.Project{}
	for cursor := ""; ; {
		page, err := e.client.ListProjects(ctx, sess, "active", "", cursor, 100)
		if err != nil {
			return err
		}
		projects = append(projects, page.Items...)
		if page.NextCursor == "" {
			break
		}
		if page.NextCursor == cursor {
			return errors.New("项目分页游标未前进")
		}
		cursor = page.NextCursor
	}
	tags := []api.Tag{}
	for cursor := ""; ; {
		page, err := e.client.ListTags(ctx, sess, "", cursor, 100)
		if err != nil {
			return err
		}
		tags = append(tags, page.Items...)
		if page.NextCursor == "" {
			break
		}
		if page.NextCursor == cursor {
			return errors.New("标签分页游标未前进")
		}
		cursor = page.NextCursor
	}
	if err := e.withActiveSession(sess, e.now(), func() error {
		if err := e.store.ReplaceCachedProjects(sess.AccountID, projects); err != nil {
			return err
		}
		return e.store.ReplaceCachedTags(sess.AccountID, tags)
	}); err != nil {
		if errors.Is(err, errSessionReplaced) {
			return nil
		}
		return err
	}
	e.catalogNext = e.now().Add(5 * time.Minute)
	e.notifyChange()
	return nil
}

// processItem returns stop=true when a 401 requires pausing the entire account queue immediately.
func (e *Engine) processItem(ctx context.Context, sess auth.StoredSession, item store.OutboxItem) (stop bool) {
	now := e.now()
	if err := e.store.MarkOutboxSyncing(sess.AccountID, item.ID, now); err != nil {
		return false
	}

	// Step 1: If the collection request is not frozen yet, upload and verify all staged attachments first.
	if item.FrozenRequestJSON == "" {
		uploadIDs := make([]string, 0, len(item.Attachments))
		for _, att := range item.Attachments {
			upID, stopQueue, waitRetry, terminalErr := e.ensureAttachmentReady(ctx, sess, att)
			if ctx.Err() != nil {
				// Startup requeues syncing items using their already-persisted attachment stage.
				return true
			}
			if stopQueue {
				return true
			}
			if terminalErr != nil {
				code, msg := extractErrorCodeMessage(terminalErr, "attachment_failed")
				_ = e.store.MarkOutboxNeedsReview(sess.AccountID, item.ID, code, msg, e.now())
				return false
			}
			if waitRetry > 0 {
				_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "upload_in_progress", "图片正在云端校验，稍后自动继续同步。", e.now().Add(waitRetry), e.now())
				return false
			}
			uploadIDs = append(uploadIDs, upID)
		}

		// Freeze exact UUID + final CollectionCreate JSON BEFORE the first outbound POST /collections.
		req := api.CollectionCreate{
			ID:         item.ID,
			Document:   api.BuildDocument(item.RawText),
			UploadIDs:  uploadIDs,
			ProjectIDs: item.ProjectIDs,
			TagIDs:     item.TagIDs,
			AIExcluded: item.AIExcluded,
		}
		req.Intent = item.Intent
		if item.OriginalURL != "" {
			v := item.OriginalURL
			req.OriginalURL = &v
		}
		if item.ManualTitle != "" {
			v := item.ManualTitle
			req.ManualTitle = &v
		}
		frozenBytes, err := json.Marshal(req)
		if err != nil {
			_ = e.store.MarkOutboxNeedsReview(sess.AccountID, item.ID, "marshal_failed", err.Error(), e.now())
			return false
		}
		if err := e.store.FreezeOutboxRequest(sess.AccountID, item.ID, string(frozenBytes), e.now()); err != nil {
			_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "local_db_error", err.Error(), e.now().Add(5*time.Second), e.now())
			return false
		}
		item.FrozenRequestJSON = string(frozenBytes)
	}

	// Step 2: Check 7-day idempotency window rule:
	// - Never-sent offline drafts (!item.EverSent) CAN make their first send even if CreatedAt > 7 days ago.
	// - Previously-sent items (item.EverSent) whose FirstSentAt is >= 7 days ago MUST verify by GET /collections/{id} first;
	//   never automatically swap UUID, overwrite, or resurrect.
	if item.EverSent && !item.FirstSentAt.IsZero() && e.now().Sub(item.FirstSentAt) >= IdempotencyWindow {
		read := e.store.BeginCollectionRead(sess.AccountID)
		defer read.Close()
		col, err := e.client.GetCollection(ctx, sess, item.ID)
		if err == nil {
			e.acceptReceipt(read, item, col)
			return false
		}
		if isUnauthorized(err) {
			return true
		}
		if ae, ok := api.AsAPIError(err); ok {
			if ae.Status == http.StatusNotFound || ae.Status == http.StatusConflict || ae.Status == http.StatusForbidden {
				if ae.Status == http.StatusNotFound {
					if _, err := read.Delete(item.ID); err != nil {
						_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "local_db_error", "无法更新本机缓存，稍后重新核对。", e.now().Add(backoffDuration(item.AttemptCount)), e.now())
						return false
					}
				}
				_ = e.store.MarkOutboxNeedsReview(
					sess.AccountID,
					item.ID,
					"idempotency_window_expired",
					"曾尝试发送且已超过 7 天幂等窗口，按原 ID 未查到云端记录（可能未写入或已删除）。为防重复或误复活，已保留本机原稿供核对。",
					e.now(),
				)
				return false
			}
		}
		// Transient network error while verifying: retry verification later without creating a new ID.
		_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "verify_retry", err.Error(), e.now().Add(backoffDuration(item.AttemptCount)), e.now())
		return false
	}

	// Step 3: Record outbound attempt BEFORE POST so a crash mid-flight preserves EverSent & FirstSentAt.
	if err := e.store.MarkOutboxSent(sess.AccountID, item.ID, e.now()); err != nil {
		return false
	}

	read := e.store.BeginCollectionRead(sess.AccountID)
	defer read.Close()
	col, replayed, err := e.client.CreateCollectionRaw(ctx, sess, item.IdempotencyKey, []byte(item.FrozenRequestJSON))
	if err == nil {
		if replayed {
			return e.verifyReplayedReceipt(ctx, sess, item)
		}
		e.acceptReceipt(read, item, col)
		return false
	}

	if isUnauthorized(err) {
		return true
	}

	if ae, ok := api.AsAPIError(err); ok {
		switch {
		case ae.Status == http.StatusConflict && ae.Code == "operation_in_progress":
			wait := ae.RetryAfter
			if wait <= 0 {
				wait = 3 * time.Second
			}
			_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, ae.Code, ae.Message, e.now().Add(wait), e.now())
			return false
		case ae.Status == http.StatusConflict:
			// 409 duplicate_resource / tombstone / idempotency_mismatch: NEVER swap ID, overwrite, or resurrect.
			msg := ae.Message
			if msg == "" {
				msg = "云端返回冲突（可能已存在或已永久删除），已保留本机原稿供核对。"
			}
			_ = e.store.MarkOutboxNeedsReview(sess.AccountID, item.ID, ae.Code, msg, e.now())
			return false
		case ae.Status == http.StatusNotFound || ae.Status == http.StatusForbidden ||
			ae.Status == http.StatusUnprocessableEntity || ae.Status == http.StatusRequestEntityTooLarge ||
			ae.Status == http.StatusBadRequest:
			_ = e.store.MarkOutboxNeedsReview(sess.AccountID, item.ID, ae.Code, ae.Message, e.now())
			return false
		case ae.Status == http.StatusTooManyRequests || ae.Status >= 500:
			wait := ae.RetryAfter
			if wait <= 0 {
				wait = backoffDuration(item.AttemptCount)
			}
			_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, ae.Code, ae.Message, e.now().Add(wait), e.now())
			return false
		}
	}

	// Network timeout / offline / lost response: retry later using the exact same frozen UUID, JSON, and Idempotency-Key.
	_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "network_error", err.Error(), e.now().Add(backoffDuration(item.AttemptCount)), e.now())
	return false
}

// verifyReplayedReceipt verifies the current cloud state via GET /collections/{id}
// whenever POST /collections returns Idempotent-Replayed: true, because the replayed
// v1 creation receipt may no longer reflect edits, trash, or purge on the server.
func (e *Engine) verifyReplayedReceipt(ctx context.Context, sess auth.StoredSession, item store.OutboxItem) (stop bool) {
	verifyRead := e.store.BeginCollectionRead(sess.AccountID)
	defer verifyRead.Close()
	curCol, err := e.client.GetCollection(ctx, sess, item.ID)
	if err == nil {
		e.acceptReceipt(verifyRead, item, curCol)
		return false
	}
	if isUnauthorized(err) {
		_ = e.HandleUnauthorized(sess.Token)
		return true
	}
	if ae, ok := api.AsAPIError(err); ok {
		if ae.Status == http.StatusNotFound || ae.Status == http.StatusConflict || ae.Status == http.StatusForbidden {
			if ae.Status == http.StatusNotFound {
				if _, derr := verifyRead.Delete(item.ID); derr != nil {
					_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "local_db_error", "无法更新本机缓存，稍后重新核对。", e.now().Add(backoffDuration(item.AttemptCount)), e.now())
					return false
				}
			}
			_ = e.store.MarkOutboxNeedsReview(
				sess.AccountID,
				item.ID,
				"replayed_receipt_missing",
				"云端重放了旧创建回执，但按原编号未查到当前活跃记录（可能已删除或清除），已保留本机原稿供核对。",
				e.now(),
			)
			return false
		}
	}
	// Transient network error while verifying replayed receipt: keep UUID, frozen JSON, and staged images for retry.
	_ = e.store.MarkOutboxRetry(sess.AccountID, item.ID, "verify_retry", err.Error(), e.now().Add(backoffDuration(item.AttemptCount)), e.now())
	return false
}

// Keep the original and its staged files until the matching live receipt has been cached.
func (e *Engine) acceptReceipt(read *store.CollectionRead, item store.OutboxItem, col api.Collection) {
	now := e.now()
	if col.ID != item.ID {
		_ = e.store.MarkOutboxNeedsReview(item.AccountID, item.ID, "receipt_mismatch", "云端回执编号不符，原稿留在本机供核对。", now)
		return
	}
	live, err := read.ApplyDetail(col)
	if err == nil && !live {
		msg := "云端记录已更新或状态已变化，原稿留在本机供核对。"
		if col.DeletedAt != nil {
			msg = "云端记录已删除，原稿留在本机供核对。"
		}
		_ = e.store.MarkOutboxNeedsReview(item.AccountID, item.ID, "receipt_mismatch", msg, now)
		return
	}
	if err == nil {
		err = e.store.MarkOutboxSynced(item.AccountID, item.ID, now)
	}
	if err != nil {
		_ = e.store.MarkOutboxRetry(item.AccountID, item.ID, "local_db_error", "正在重新保存本机回执。", now.Add(backoffDuration(item.AttemptCount)), now)
	}
}

func (e *Engine) ensureAttachmentReady(
	ctx context.Context,
	sess auth.StoredSession,
	att store.OutboxAttachment,
) (uploadID string, stopQueue bool, waitRetry time.Duration, terminalErr error) {
	if att.Stage == store.StageReady && att.UploadID != "" {
		if !att.UploadExpiresAt.IsZero() && !att.UploadExpiresAt.After(e.now()) {
			_, err := e.store.RotateExpiredAttachmentRegistration(sess.AccountID, att.ID)
			return "", false, time.Second, err
		}
		return att.UploadID, false, 0, nil
	}

	now := e.now()

	// Already submitted complete (202): poll GET /uploads/{id} until ready.
	if att.Stage == store.StageVerifying && att.UploadID != "" {
		up, err := e.client.GetUpload(ctx, sess, att.UploadID)
		if err != nil {
			if isUnauthorized(err) {
				return "", true, 0, nil
			}
			if isTransientError(err) {
				return "", false, 3 * time.Second, nil
			}
			return "", false, 0, err
		}
		switch up.Status {
		case "ready", "attached":
			_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageReady, up.ExpiresAt, "")
			return up.ID, false, 0, nil
		case "verifying":
			_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageVerifying, up.ExpiresAt, "")
			return "", false, 2 * time.Second, nil
		case "expired":
			// Registration expired before collection freeze -> rotate to a fresh registration.
			if _, err := e.store.RotateExpiredAttachmentRegistration(sess.AccountID, att.ID); err != nil {
				return "", false, 0, err
			}
			return "", false, time.Second, nil
		default:
			errCode := "upload_rejected"
			if up.ErrorCode != nil && *up.ErrorCode != "" {
				errCode = *up.ErrorCode
			}
			_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageFailed, up.ExpiresAt, errCode)
			return "", false, 0, &api.APIError{Status: http.StatusUnprocessableEntity, Code: errCode, Message: "图片未能通过云端校验，请核对后重试。"}
		}
	}

	// If already registered, enforce the 24h retention and 15m re-sign cutoff before attempting re-signing.
	if att.UploadID != "" && !att.UploadExpiresAt.IsZero() && !att.UploadExpiresAt.Add(-UploadResignCutoff).After(now) {
		if att.Stage == store.StagePendingLocal || att.Stage == store.StageGrantIssued {
			// Stop re-signing within 15m of 24h expiry; rotate registration since collection is not yet frozen.
			newKey, err := e.store.RotateExpiredAttachmentRegistration(sess.AccountID, att.ID)
			if err != nil {
				return "", false, 0, err
			}
			att.UploadIdempotencyKey = newKey
			att.UploadID = ""
			att.Stage = store.StagePendingLocal
			att.UploadRegisteredAt = time.Time{}
			att.UploadExpiresAt = time.Time{}
			att.GrantURL = ""
			att.GrantExpiresAt = time.Time{}
		}
	}

	// Step A: Register or re-sign upload if not yet uploaded to OSS.
	if att.Stage == store.StagePendingLocal || att.Stage == store.StageGrantIssued {
		needGrant := att.UploadID == "" || att.GrantURL == "" || !att.GrantExpiresAt.After(now.Add(15*time.Second))
		var grant api.UploadGrant
		if needGrant {
			var err error
			grant, err = e.client.CreateUpload(ctx, sess, att.UploadIdempotencyKey, api.UploadRequest{
				Filename:  att.Filename,
				MimeType:  att.MimeType,
				SizeBytes: att.SizeBytes,
			})
			if err != nil {
				if isUnauthorized(err) {
					return "", true, 0, nil
				}
				if ae, ok := api.AsAPIError(err); ok {
					if ae.Status == http.StatusConflict && ae.Code == "upload_not_pending" {
						_, _ = e.store.RotateExpiredAttachmentRegistration(sess.AccountID, att.ID)
						return "", false, time.Second, nil
					}
					if ae.Status == http.StatusTooManyRequests || ae.Status >= 500 {
						wait := ae.RetryAfter
						if wait <= 0 {
							wait = 5 * time.Second
						}
						return "", false, wait, nil
					}
					return "", false, 0, err
				}
				return "", false, 5 * time.Second, nil
			}
			regAt := att.UploadRegisteredAt
			if regAt.IsZero() {
				regAt = now
			}
			upExp := att.UploadExpiresAt
			if upExp.IsZero() {
				upExp = regAt.Add(UploadRetention)
			}
			if err := e.store.UpdateAttachmentGrant(sess.AccountID, att.ID, grant.ID, store.StageGrantIssued, regAt, upExp, grant); err != nil {
				return "", false, 0, err
			}
			att.UploadID = grant.ID
			att.UploadRegisteredAt = regAt
			att.UploadExpiresAt = upExp
			att.GrantURL = grant.URL
			att.GrantMethod = grant.Method
			att.GrantHeaders = grant.Headers
			att.GrantExpiresAt = grant.ExpiresAt
		} else {
			grant = api.UploadGrant{
				ID:        att.UploadID,
				URL:       att.GrantURL,
				Method:    att.GrantMethod,
				Headers:   att.GrantHeaders,
				ExpiresAt: att.GrantExpiresAt,
			}
		}

		// Step B: Direct PUT to OSS with explicit Content-Length and zero Spark auth headers.
		rawBytes, err := e.store.ReadAttachmentBytes(att)
		if err != nil {
			return "", false, 0, fmt.Errorf("read staged attachment: %w", err)
		}
		if err := e.client.UploadObjectToOSS(ctx, grant, rawBytes); err != nil {
			if ae, ok := api.AsAPIError(err); ok && (ae.Status == http.StatusForbidden || ae.Status == http.StatusBadRequest) {
				// Signed PUT URL may have expired; clear cached grant so next tick re-signs if >15m left.
				_ = e.store.UpdateAttachmentGrant(sess.AccountID, att.ID, att.UploadID, store.StagePendingLocal, att.UploadRegisteredAt, att.UploadExpiresAt, api.UploadGrant{})
				return "", false, 2 * time.Second, nil
			}
			if isTransientError(err) {
				return "", false, 5 * time.Second, nil
			}
			return "", false, 0, err
		}
		_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageUploadedOSS, att.UploadExpiresAt, "")
		att.Stage = store.StageUploadedOSS
	}

	// Step C: Complete upload (202) and persist stage=verifying (or ready).
	if att.Stage == store.StageUploadedOSS {
		up, err := e.client.CompleteUpload(ctx, sess, att.UploadID)
		if err != nil {
			if isUnauthorized(err) {
				return "", true, 0, nil
			}
			if ae, ok := api.AsAPIError(err); ok && ae.Status == http.StatusConflict && ae.Code == "upload_not_pending" {
				// Check current state via GET /uploads/{id}.
				_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageVerifying, att.UploadExpiresAt, "")
				return "", false, time.Second, nil
			}
			if isTransientError(err) {
				return "", false, 5 * time.Second, nil
			}
			return "", false, 0, err
		}
		if up.Status == "ready" || up.Status == "attached" {
			_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageReady, up.ExpiresAt, "")
			return up.ID, false, 0, nil
		}
		_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageVerifying, up.ExpiresAt, "")
		// Poll once right away in case verification completed synchronously in fast/synthetic backends.
		checked, err := e.client.GetUpload(ctx, sess, att.UploadID)
		if isUnauthorized(err) {
			return "", true, 0, nil
		}
		if err == nil && (checked.Status == "ready" || checked.Status == "attached") {
			_ = e.store.UpdateAttachmentStage(sess.AccountID, att.ID, store.StageReady, checked.ExpiresAt, "")
			return checked.ID, false, 0, nil
		}
		return "", false, 2 * time.Second, nil
	}

	return "", false, 2 * time.Second, nil
}

func isUnauthorized(err error) bool {
	ae, ok := api.AsAPIError(err)
	return ok && ae.Status == http.StatusUnauthorized
}

func isTransientError(err error) bool {
	if err == nil {
		return false
	}

	if ae, ok := api.AsAPIError(err); ok {
		return ae.Status == http.StatusTooManyRequests || ae.Status >= 500
	}
	return true
}

func extractErrorCodeMessage(err error, fallbackCode string) (string, string) {
	if ae, ok := api.AsAPIError(err); ok {
		msg := ae.Message
		if msg == "" {
			msg = ae.Error()
		}
		return ae.Code, msg
	}
	return fallbackCode, err.Error()
}

func backoffDuration(attempts int) time.Duration {
	if attempts < 0 {
		attempts = 0
	}
	d := 3 * time.Second
	for i := 0; i < attempts && i < 6; i++ {
		d *= 2
	}
	if d > 2*time.Minute {
		return 2 * time.Minute
	}
	return d
}
