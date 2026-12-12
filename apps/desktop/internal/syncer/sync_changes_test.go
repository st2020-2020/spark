package syncer

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/store"
)

type scriptedSyncBackend struct {
	BackendClient
	mu             sync.Mutex
	onSyncChanges  func(ctx context.Context, session auth.StoredSession, cursor string, limit int) (api.SyncChangesPage, error)
	onList         func(ctx context.Context, session auth.StoredSession, scope string, filter api.CollectionFilter, cursor string, limit int) (api.CollectionPage, error)
	syncCalls      int
	listCalls      int
	seenSyncCursor []string
}

func (b *scriptedSyncBackend) GetSyncChanges(ctx context.Context, session auth.StoredSession, cursor string, limit int) (api.SyncChangesPage, error) {
	b.mu.Lock()
	b.syncCalls++
	b.seenSyncCursor = append(b.seenSyncCursor, cursor)
	fn := b.onSyncChanges
	b.mu.Unlock()
	if fn == nil {
		return api.SyncChangesPage{}, &api.APIError{Status: http.StatusNotFound, Code: "not_found"}
	}
	return fn(ctx, session, cursor, limit)
}

func (b *scriptedSyncBackend) ListCollections(ctx context.Context, session auth.StoredSession, scope string, filter api.CollectionFilter, cursor string, limit int) (api.CollectionPage, error) {
	b.mu.Lock()
	b.listCalls++
	fn := b.onList
	b.mu.Unlock()
	if fn == nil {
		return api.CollectionPage{}, nil
	}
	return fn(ctx, session, scope, filter, cursor, limit)
}

func (b *scriptedSyncBackend) ListProjects(context.Context, auth.StoredSession, string, string, string, int) (api.ProjectPage, error) {
	return api.ProjectPage{}, nil
}

func (b *scriptedSyncBackend) ListTags(context.Context, auth.StoredSession, string, string, int) (api.TagPage, error) {
	return api.TagPage{}, nil
}

func TestIncrementalSyncLifecycleEmptyPagesAndResumeAfterInterrupt(t *testing.T) {
	dir := t.TempDir()
	origin := "https://sync.example"
	st, err := store.OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	creds := testSessions(t, origin)
	sess := auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)}
	if err := creds.Save(sess); err != nil {
		t.Fatal(err)
	}

	// Build 60 active collections across 2 list pages (col-01 is older than latest 50!).
	page1 := make([]api.CollectionSummary, 0, 30)
	page2 := make([]api.CollectionSummary, 0, 30)
	for i := 1; i <= 60; i++ {
		item := api.CollectionSummary{
			ID:              fmt.Sprintf("col-%02d", i),
			DisplayTitle:    fmt.Sprintf("条目 %02d", i),
			PlainText:       fmt.Sprintf("正文 %02d", i),
			PrimaryType:     "text",
			ResourceVersion: 1,
			CreatedAt:       now.Add(time.Duration(i) * time.Second).Format(time.RFC3339),
			UpdatedAt:       ts,
		}
		if i <= 30 {
			page2 = append(page2, item)
		} else {
			page1 = append(page1, item)
		}
	}

	failPage3 := true
	editedOld := api.CollectionSummary{
		ID: "col-01", DisplayTitle: "旧笔记改名", PlainText: "旧笔记新正文",
		PrimaryType: "text", ResourceVersion: 2,
		CreatedAt: page2[0].CreatedAt, UpdatedAt: now.Add(2 * time.Minute).Format(time.RFC3339),
		Projects: []api.ProjectAssociation{{ProjectID: "p-new", ProjectName: "归属项目", Decision: "manual"}},
	}
	restoredItem := api.CollectionSummary{
		ID: "col-02", DisplayTitle: "恢复的条目", PlainText: "恢复正文",
		PrimaryType: "text", ResourceVersion: 3,
		CreatedAt: page2[1].CreatedAt, UpdatedAt: now.Add(3 * time.Minute).Format(time.RFC3339),
	}

	backend := &scriptedSyncBackend{
		onList: func(_ context.Context, _ auth.StoredSession, _ string, _ api.CollectionFilter, cursor string, _ int) (api.CollectionPage, error) {
			if cursor == "" {
				return api.CollectionPage{Items: page1, NextCursor: "list-p2"}, nil
			}
			return api.CollectionPage{Items: page2, NextCursor: ""}, nil
		},
		onSyncChanges: func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
			switch cursor {
			case "":
				return api.SyncChangesPage{Cursor: "wm-100", Changes: []api.SyncChange{}, HasMore: false}, nil
			case "wm-100":
				// Empty page that STILL advances cursor with has_more=true (e.g. non-collection project events).
				return api.SyncChangesPage{Cursor: "wm-101", Changes: []api.SyncChange{}, HasMore: true}, nil
			case "wm-101":
				// Page 2: edit old item #1 (beyond 50), trash item #2 (v2), purge item #3 (v2).
				return api.SyncChangesPage{
					Cursor:  "wm-102",
					HasMore: true,
					Changes: []api.SyncChange{
						{ID: "col-01", ResourceVersion: 2, Action: "upsert", Collection: &editedOld},
						{ID: "col-02", ResourceVersion: 2, Action: "delete"},
						{ID: "col-03", ResourceVersion: 2, Action: "delete"},
					},
				}, nil
			case "wm-102":
				if failPage3 {
					failPage3 = false
					return api.SyncChangesPage{}, errors.New("network dropped mid-sync")
				}
				// Page 3: restore item #2 (v3 > v2).
				return api.SyncChangesPage{
					Cursor:  "wm-103",
					HasMore: false,
					Changes: []api.SyncChange{
						{ID: "col-02", ResourceVersion: 3, Action: "upsert", Collection: &restoredItem},
					},
				}, nil
			default:
				return api.SyncChangesPage{Cursor: cursor, Changes: []api.SyncChange{}, HasMore: false}, nil
			}
		},
	}

	eng := New(st, creds, backend)
	eng.SetClock(func() time.Time { return now })

	// Step 1: Initial rebuild (wm-100 -> list 60 items -> catch-up wm-100->wm-101(empty)->wm-102 -> fails on wm-102!).
	// Wait: during initial rebuild, catch-up failure must abort rebuild and leave cache untouched!
	if _, err := eng.SyncChanges(context.Background(), true); err == nil {
		t.Fatal("expected initial rebuild to fail when catch-up drops network")
	}
	if list, _ := st.ListCachedCollections("acc-A", "", 100); len(list) != 0 {
		t.Fatalf("failed initial rebuild mutated cache: %d items", len(list))
	}

	// Now let initial rebuild finish cleanly at wm-100, then run delta sync with mid-pagination failure!
	backend.onSyncChanges = func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
		switch cursor {
		case "":
			return api.SyncChangesPage{Cursor: "wm-100", Changes: []api.SyncChange{}, HasMore: false}, nil
		case "wm-100":
			return api.SyncChangesPage{Cursor: "wm-100", Changes: []api.SyncChange{}, HasMore: false}, nil
		default:
			return api.SyncChangesPage{Cursor: cursor}, nil
		}
	}
	if changed, err := eng.SyncChanges(context.Background(), true); err != nil || !changed {
		t.Fatalf("initial rebuild failed: changed=%v err=%v", changed, err)
	}
	if list, _ := st.ListCachedCollections("acc-A", "", 100); len(list) != 60 {
		t.Fatalf("expected all 60 items synced, got %d", len(list))
	}

	// Step 2: Delta sync with empty page (has_more=true) -> edit/delete page -> network drop before page 3.
	failPage3 = true
	backend.onSyncChanges = func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
		switch cursor {
		case "wm-100":
			return api.SyncChangesPage{Cursor: "wm-101", Changes: []api.SyncChange{}, HasMore: true}, nil
		case "wm-101":
			return api.SyncChangesPage{
				Cursor:  "wm-102",
				HasMore: true,
				Changes: []api.SyncChange{
					{ID: "col-01", ResourceVersion: 2, Action: "upsert", Collection: &editedOld},
					{ID: "col-02", ResourceVersion: 2, Action: "delete"},
					{ID: "col-03", ResourceVersion: 2, Action: "delete"},
				},
			}, nil
		case "wm-102":
			if failPage3 {
				failPage3 = false
				return api.SyncChangesPage{}, errors.New("network dropped before page 3")
			}
			return api.SyncChangesPage{
				Cursor:  "wm-103",
				HasMore: false,
				Changes: []api.SyncChange{
					{ID: "col-02", ResourceVersion: 3, Action: "upsert", Collection: &restoredItem},
				},
			}, nil
		default:
			return api.SyncChangesPage{Cursor: cursor}, nil
		}
	}

	// First delta run commits wm-101 (empty) and wm-102 (edits/deletes), then returns error on wm-102 -> page 3.
	if _, err := eng.SyncChanges(context.Background(), true); err == nil {
		t.Fatal("expected network error on page 3")
	}
	stState, _ := st.GetSyncState(origin, "acc-A")
	if stState.Cursor != "wm-102" {
		t.Fatalf("expected committed cursor wm-102 after page 2, got %q", stState.Cursor)
	}
	if _, ok, _ := st.GetCachedCollectionSummary("acc-A", "col-02"); ok {
		t.Fatal("expected col-02 removed after page 2 delete")
	}

	// Reopen store (simulating restart) and resume from wm-102.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	st2, err := store.OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()

	eng2 := New(st2, creds, backend)
	eng2.SetClock(func() time.Time { return now })
	if changed, err := eng2.SyncChanges(context.Background(), true); err != nil || !changed {
		t.Fatalf("resume sync failed: changed=%v err=%v", changed, err)
	}
	stState2, _ := st2.GetSyncState(origin, "acc-A")
	if stState2.Cursor != "wm-103" {
		t.Fatalf("expected final cursor wm-103, got %q", stState2.Cursor)
	}
	// Verify col-01 renamed & reassigned, col-02 restored, col-03 purged.
	c1, ok1, _ := st2.GetCachedCollectionSummary("acc-A", "col-01")
	if !ok1 || c1.DisplayTitle != "旧笔记改名" {
		t.Fatalf("col-01 not updated: ok=%v c1=%+v", ok1, c1)
	}
	c2, ok2, _ := st2.GetCachedCollectionSummary("acc-A", "col-02")
	if !ok2 || c2.DisplayTitle != "恢复的条目" {
		t.Fatalf("col-02 not restored: ok=%v c2=%+v", ok2, c2)
	}
	if _, ok3, _ := st2.GetCachedCollectionSummary("acc-A", "col-03"); ok3 {
		t.Fatal("col-03 should remain purged")
	}
	// Late normal read of purged col-03 after restart MUST NOT resurrect it.
	r := st2.BeginCollectionRead("acc-A")
	vis, _ := r.ApplyPage([]api.CollectionSummary{page2[2]})
	r.Close()
	if len(vis) != 0 {
		t.Fatalf("purged col-03 resurrected after restart: %+v", vis)
	}
}

func TestRebuild410BackupRollbackAndFailurePreservesOldCacheAndOutbox(t *testing.T) {
	origin := "https://sync.example"
	st, err := store.OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	creds := testSessions(t, origin)
	sess := auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)}
	_ = creds.Save(sess)

	// Seed old cache (X@v20 with detail, Z@v21) + initialized cursor + offline draft with image.
	r := st.BeginCollectionRead("acc-A")
	_, _ = r.ApplyDetail(api.Collection{ID: "X", DisplayTitle: "X回退前", PlainText: "X回退前详情", ResourceVersion: 20, CreatedAt: ts, UpdatedAt: ts})
	_, _ = r.ApplyDetail(api.Collection{ID: "Z", DisplayTitle: "Z回退前", PlainText: "Z正文", ResourceVersion: 21, CreatedAt: ts, UpdatedAt: ts})
	r.Close()
	_, _ = st.ApplySyncChangesPage(origin, "acc-A", "", api.SyncChangesPage{Cursor: "cur-before-rollback"}, now)

	draft, err := st.EnqueueCapture(store.EnqueueInput{
		AccountID:   "acc-A",
		RawText:     "离线待发原稿",
		Attachments: []store.PendingAttachmentInput{{Filename: "a.png", Data: samplePNG()}},
	}, now)
	if err != nil {
		t.Fatal(err)
	}

	failRebuildList := true
	backend := &scriptedSyncBackend{
		onSyncChanges: func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
			if cursor == "cur-before-rollback" {
				return api.SyncChangesPage{}, &api.APIError{Status: http.StatusGone, Code: "sync_cursor_expired"}
			}
			if cursor == "" {
				return api.SyncChangesPage{Cursor: "wm-rollback-10"}, nil
			}
			return api.SyncChangesPage{Cursor: cursor}, nil
		},
		onList: func(_ context.Context, _ auth.StoredSession, _ string, _ api.CollectionFilter, _ string, _ int) (api.CollectionPage, error) {
			if failRebuildList {
				failRebuildList = false
				return api.CollectionPage{}, errors.New("temporary list error during rebuild")
			}
			// Backup rollback snapshot: X rolled back to v10, Z does not exist.
			return api.CollectionPage{
				Items: []api.CollectionSummary{
					{ID: "X", DisplayTitle: "X备份回退版", PlainText: "X备份回退", ResourceVersion: 10, CreatedAt: ts, UpdatedAt: ts},
				},
			}, nil
		},
	}

	eng := New(st, creds, backend)
	eng.SetClock(func() time.Time { return now })

	// Attempt 1: 410 triggers rebuild, list fails -> old cache + outbox must remain intact!
	if _, err := eng.SyncChanges(context.Background(), true); err == nil {
		t.Fatal("expected rebuild failure on list error")
	}
	if detX, ok, _ := st.GetCachedCollectionDetail("acc-A", "X"); !ok || detX.ResourceVersion != 20 {
		t.Fatalf("failed rebuild damaged old cache X: ok=%v det=%+v", ok, detX)
	}
	if _, okZ, _ := st.GetCachedCollectionSummary("acc-A", "Z"); !okZ {
		t.Fatal("failed rebuild damaged old cache Z")
	}

	// Attempt 2: 410 rebuild succeeds -> authoritative backup-rollback snapshot adopted!
	if changed, err := eng.SyncChanges(context.Background(), true); err != nil || !changed {
		t.Fatalf("410 rollback rebuild failed: changed=%v err=%v", changed, err)
	}
	sumX, okX, _ := st.GetCachedCollectionSummary("acc-A", "X")
	if !okX || sumX.ResourceVersion != 10 || sumX.DisplayTitle != "X备份回退版" {
		t.Fatalf("rollback snapshot not adopted: ok=%v sum=%+v", okX, sumX)
	}
	if _, hasOldDet, _ := st.GetCachedCollectionDetail("acc-A", "X"); hasOldDet {
		t.Fatal("expected old v20 detail_json invalidated after rollback to v10")
	}
	if _, okZ, _ := st.GetCachedCollectionSummary("acc-A", "Z"); okZ {
		t.Fatal("expected Z removed by authoritative rollback snapshot")
	}
	// Outbox draft + staged image must be completely untouched.
	gotDraft, found, err := st.GetOutboxItem("acc-A", draft.ID)
	if err != nil || !found || gotDraft.State != store.OutboxLocalSaved || len(gotDraft.Attachments) != 1 {
		t.Fatalf("outbox draft damaged by 410 rebuild: found=%v draft=%+v err=%v", found, gotDraft, err)
	}
	if _, err := st.ReadAttachmentBytes(gotDraft.Attachments[0]); err != nil {
		t.Fatalf("staged image damaged by 410 rebuild: %v", err)
	}
}

func TestRebuildConcurrentForegroundWriteAndDeleteNeverClobberedOrResurrected(t *testing.T) {
	origin := "https://sync.example"
	st, err := store.OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	creds := testSessions(t, origin)
	sess := auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)}
	_ = creds.Save(sess)

	// Controlled race: on rebuild attempt 1, right when the final catch-up returns (before CommitSyncRebuild),
	// foreground reads land:
	//   1) X is updated to higher version v11 via foreground ApplyDetail;
	//   2) Y is confirmed deleted (404) via foreground Delete.
	// CommitSyncRebuild MUST detect ErrRebuildStale and restart attempt 2 with the newer server state,
	// so X@v11 is NEVER overwritten by X@v10 and Y is NEVER resurrected!
	attempt := 0
	injectedRace := false

	backend := &scriptedSyncBackend{
		onSyncChanges: func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
			if cursor == "" {
				attempt++
				return api.SyncChangesPage{Cursor: fmt.Sprintf("wm-attempt-%d", attempt)}, nil
			}
			// Final catch-up response for attempt 1: inject foreground write + delete right before CommitSyncRebuild!
			if cursor == "wm-attempt-1" && !injectedRace {
				injectedRace = true
				fgRead := st.BeginCollectionRead("acc-A")
				_, _ = fgRead.ApplyDetail(api.Collection{
					ID: "X", DisplayTitle: "X前台最新v11", PlainText: "前台新正文",
					ResourceVersion: 11, CreatedAt: ts, UpdatedAt: now.Add(time.Minute).Format(time.RFC3339),
				})
				_, _ = fgRead.Delete("Y")
				fgRead.Close()
			}
			return api.SyncChangesPage{Cursor: cursor + "-done", HasMore: false}, nil
		},
		onList: func(_ context.Context, _ auth.StoredSession, _ string, _ api.CollectionFilter, _ string, _ int) (api.CollectionPage, error) {
			if attempt == 1 {
				// Stale snapshot before foreground write/delete.
				return api.CollectionPage{
					Items: []api.CollectionSummary{
						{ID: "X", DisplayTitle: "X旧快照v10", PlainText: "旧正文", ResourceVersion: 10, CreatedAt: ts, UpdatedAt: ts},
						{ID: "Y", DisplayTitle: "Y已删笔记", PlainText: "旧Y", ResourceVersion: 5, CreatedAt: ts, UpdatedAt: ts},
					},
				}, nil
			}
			// Fresh snapshot on retry attempt 2 reflects X@v11 and Y deleted.
			return api.CollectionPage{
				Items: []api.CollectionSummary{
					{ID: "X", DisplayTitle: "X前台最新v11", PlainText: "前台新正文", ResourceVersion: 11, CreatedAt: ts, UpdatedAt: now.Add(time.Minute).Format(time.RFC3339)},
				},
			}, nil
		},
	}

	eng := New(st, creds, backend)
	eng.SetClock(func() time.Time { return now })

	if changed, err := eng.SyncChanges(context.Background(), true); err != nil || !changed {
		t.Fatalf("rebuild with foreground race failed: changed=%v err=%v", changed, err)
	}
	if attempt != 2 {
		t.Fatalf("expected rebuild to restart on ErrRebuildStale (attempt=2), got attempt=%d", attempt)
	}
	detX, okX, _ := st.GetCachedCollectionDetail("acc-A", "X")
	if !okX || detX.ResourceVersion != 11 || detX.DisplayTitle != "X前台最新v11" {
		t.Fatalf("X was clobbered or lost detail: ok=%v det=%+v", okX, detX)
	}
	if _, okY, _ := st.GetCachedCollectionSummary("acc-A", "Y"); okY {
		t.Fatal("deleted Y was resurrected by stale rebuild snapshot")
	}
	stState, _ := st.GetSyncState(origin, "acc-A")
	if stState.Cursor != "wm-attempt-2-done" {
		t.Fatalf("expected final cursor wm-attempt-2-done, got %q", stState.Cursor)
	}
}

func TestLegacyServer404FallsBackToLatest50(t *testing.T) {
	origin := "https://legacy.example"
	st, err := store.OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	creds := testSessions(t, origin)
	_ = creds.Save(auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)})

	backend := &scriptedSyncBackend{
		onSyncChanges: func(context.Context, auth.StoredSession, string, int) (api.SyncChangesPage, error) {
			return api.SyncChangesPage{}, &api.APIError{Status: http.StatusNotFound, Code: "not_found"}
		},
		onList: func(_ context.Context, _ auth.StoredSession, _ string, _ api.CollectionFilter, _ string, limit int) (api.CollectionPage, error) {
			if limit != 50 {
				t.Fatalf("expected legacy fallback limit=50, got %d", limit)
			}
			return api.CollectionPage{
				Items: []api.CollectionSummary{
					{ID: "legacy-1", DisplayTitle: "旧服务端笔记", CreatedAt: now.Format(time.RFC3339), UpdatedAt: now.Format(time.RFC3339)},
				},
			}, nil
		},
	}

	eng := New(st, creds, backend)
	eng.SetClock(func() time.Time { return now })
	if changed, err := eng.SyncChanges(context.Background(), true); err != nil || !changed {
		t.Fatalf("legacy fallback failed: changed=%v err=%v", changed, err)
	}
	items, _ := st.ListCachedCollections("acc-A", "", 50)
	if len(items) != 1 || items[0].ID != "legacy-1" {
		t.Fatalf("legacy fallback did not populate cache: %+v", items)
	}
}

func TestSync401PausesAccountAOnlyAndSessionSwapCancelsStaleWrite(t *testing.T) {
	origin := "https://sync.example"
	st, err := store.OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	creds := testSessions(t, origin)
	_ = creds.Save(auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)})

	draftA, err := st.EnqueueCapture(store.EnqueueInput{AccountID: "acc-A", RawText: "A的离线原稿"}, now)
	if err != nil {
		t.Fatal(err)
	}
	draftB, err := st.EnqueueCapture(store.EnqueueInput{AccountID: "acc-B", RawText: "B的离线原稿"}, now)
	if err != nil {
		t.Fatal(err)
	}

	// 401 on /sync/changes must expire + pause Account A ONLY (never Account B).
	backend401 := &scriptedSyncBackend{
		onSyncChanges: func(context.Context, auth.StoredSession, string, int) (api.SyncChangesPage, error) {
			return api.SyncChangesPage{}, &api.APIError{Status: http.StatusUnauthorized, Code: "desktop_session_expired"}
		},
	}
	eng := New(st, creds, backend401)
	eng.SetClock(func() time.Time { return now })
	if _, err := eng.SyncChanges(context.Background(), true); !isUnauthorized(err) {
		t.Fatalf("expected 401 error, got %v", err)
	}
	gotA, _, _ := st.GetOutboxItem("acc-A", draftA.ID)
	gotB, _, _ := st.GetOutboxItem("acc-B", draftB.ID)
	if gotA.State != store.OutboxAuthPaused {
		t.Fatalf("expected Account A paused on 401, got %s", gotA.State)
	}
	if gotB.State != store.OutboxLocalSaved {
		t.Fatalf("Account B state polluted by Account A 401: %s", gotB.State)
	}

	// Session swap mid-rebuild: switch from A (fresh token) to B during ListCollections -> A's write MUST NOT commit!
	_ = creds.Save(auth.StoredSession{Token: "tok-A2", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)})
	swapBackend := &scriptedSyncBackend{
		onSyncChanges: func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
			if cursor == "" {
				return api.SyncChangesPage{Cursor: "wm-swap"}, nil
			}
			return api.SyncChangesPage{Cursor: "wm-swap-done"}, nil
		},
		onList: func(context.Context, auth.StoredSession, string, api.CollectionFilter, string, int) (api.CollectionPage, error) {
			// Swap session to Account B mid-flight!
			_ = creds.Save(auth.StoredSession{Token: "tok-B", AccountID: "acc-B", Origin: origin, ExpiresAt: now.Add(time.Hour)})
			return api.CollectionPage{
				Items: []api.CollectionSummary{{ID: "A-only", DisplayTitle: "不应该落盘", ResourceVersion: 1, CreatedAt: now.Format(time.RFC3339), UpdatedAt: now.Format(time.RFC3339)}},
			}, nil
		},
	}
	eng2 := New(st, creds, swapBackend)
	eng2.SetClock(func() time.Time { return now })
	if changed, err := eng2.SyncChanges(context.Background(), true); err != nil || changed {
		t.Fatalf("expected clean abort on session swap, got changed=%v err=%v", changed, err)
	}
	if stA, _ := st.GetSyncState(origin, "acc-A"); stA.Initialized {
		t.Fatalf("stale Account A cursor committed after session swap: %+v", stA)
	}
	if itemsA, _ := st.ListCachedCollections("acc-A", "", 50); len(itemsA) != 0 {
		t.Fatalf("stale Account A cache committed after session swap: %+v", itemsA)
	}
}

func TestLateSyncPageAfterForegroundDelete404OrDeletedAtNeverResurrects(t *testing.T) {
	t.Run("404 versionless fence aborts stale v2 page and re-reads cursor", func(t *testing.T) {
		dir := t.TempDir()
		origin := "https://sync.example"
		st, err := store.OpenWithOrigin(dir, origin)
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		ts := now.Format(time.RFC3339)
		creds := testSessions(t, origin)
		_ = creds.Save(auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)})

		// Seed local cache at v1 and cursor cur-1.
		v1 := api.CollectionSummary{ID: "col-1", DisplayTitle: "旧v1", PlainText: "v1", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts}
		if _, err := st.ApplySyncChangesPage(origin, "acc-A", "", api.SyncChangesPage{
			Cursor:  "cur-1",
			Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 1, Action: "upsert", Collection: &v1}},
		}, now); err != nil {
			t.Fatal(err)
		}

		calls := 0
		backend := &scriptedSyncBackend{
			onSyncChanges: func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
				calls++
				if calls == 1 {
					// While this late GET (carrying v2) is in flight, foreground confirms 404 (no version).
					fg := st.BeginCollectionRead("acc-A")
					_, _ = fg.Delete("col-1")
					fg.Close()
					v2 := v1
					v2.ResourceVersion = 2
					v2.DisplayTitle = "迟到v2"
					return api.SyncChangesPage{
						Cursor:  "cur-2-stale",
						HasMore: false,
						Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 2, Action: "upsert", Collection: &v2}},
					}, nil
				}
				// Re-read from cur-1 MUST see the same cursor cur-1 (not cur-2-stale!) and return delete v3.
				if cursor != "cur-1" {
					t.Errorf("expected conflict re-read from cur-1, got %q", cursor)
				}
				return api.SyncChangesPage{
					Cursor:  "cur-3-clean",
					HasMore: false,
					Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 3, Action: "delete"}},
				}, nil
			},
		}

		eng := New(st, creds, backend)
		eng.SetClock(func() time.Time { return now })
		if _, err := eng.SyncChanges(context.Background(), true); err != nil {
			t.Fatalf("SyncChanges failed: %v", err)
		}
		if calls != 2 {
			t.Fatalf("expected 2 GetSyncChanges calls (conflict + re-read), got %d", calls)
		}
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}

		// Reopen store (offline restart): col-1 MUST remain deleted and cursor at cur-3-clean.
		st2, err := store.OpenWithOrigin(dir, origin)
		if err != nil {
			t.Fatal(err)
		}
		defer st2.Close()
		if _, ok, _ := st2.GetCachedCollectionSummary("acc-A", "col-1"); ok {
			t.Fatal("stale v2 sync page resurrected 404-deleted item across restart")
		}
		if ss, _ := st2.GetSyncState(origin, "acc-A"); ss.Cursor != "cur-3-clean" {
			t.Fatalf("expected cursor cur-3-clean, got %q", ss.Cursor)
		}
	})

	t.Run("detail deleted_at records real resource_version tombstone", func(t *testing.T) {
		dir := t.TempDir()
		origin := "https://sync.example"
		st, err := store.OpenWithOrigin(dir, origin)
		if err != nil {
			t.Fatal(err)
		}
		now := time.Now().UTC()
		ts := now.Format(time.RFC3339)

		// Seed v1.
		r := st.BeginCollectionRead("acc-A")
		_, _ = r.ApplyDetail(api.Collection{ID: "col-1", DisplayTitle: "v1", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts})
		// Foreground detail returns deleted_at at real v3.
		deletedAt := ts
		_, _ = r.ApplyDetail(api.Collection{ID: "col-1", ResourceVersion: 3, DeletedAt: &deletedAt})
		r.Close()
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}

		// After restart, even an un-fenced v2 upsert MUST be rejected by v3 tombstone.
		st2, err := store.OpenWithOrigin(dir, origin)
		if err != nil {
			t.Fatal(err)
		}
		defer st2.Close()
		v2 := api.CollectionSummary{ID: "col-1", DisplayTitle: "旧v2", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts}
		if _, err := st2.ApplySyncChangesPage(origin, "acc-A", "", api.SyncChangesPage{
			Cursor:  "cur-2",
			Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 2, Action: "upsert", Collection: &v2}},
		}, now); err != nil {
			t.Fatal(err)
		}
		if _, ok, _ := st2.GetCachedCollectionSummary("acc-A", "col-1"); ok {
			t.Fatal("v2 upsert resurrected item deleted at v3")
		}
	})
}

type replayVerifyBackend struct {
	BackendClient
	createCol api.Collection
	replayed  bool
	getFn     func(id string) (api.Collection, error)
	getCalls  int
}

func (b *replayVerifyBackend) CreateCollectionRaw(context.Context, auth.StoredSession, string, []byte) (api.Collection, bool, error) {
	return b.createCol, b.replayed, nil
}

func (b *replayVerifyBackend) GetCollection(_ context.Context, _ auth.StoredSession, id string) (api.Collection, error) {
	b.getCalls++
	return b.getFn(id)
}

func TestIdempotentReplayVerifiesCurrentCloudState(t *testing.T) {
	origin := "https://sync.example"
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	setupItem := func(t *testing.T, withImage bool) (*store.Store, *auth.Sessions, store.OutboxItem) {
		t.Helper()
		st, err := store.OpenWithOrigin(t.TempDir(), origin)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = st.Close() })
		creds := testSessions(t, origin)
		_ = creds.Save(auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)})
		in := store.EnqueueInput{AccountID: "acc-A", RawText: "原稿内容"}
		if withImage {
			in.Attachments = []store.PendingAttachmentInput{{Filename: "shot.png", Data: samplePNG()}}
		}
		item, err := st.EnqueueCapture(in, now)
		if err != nil {
			t.Fatal(err)
		}
		if err := st.FreezeOutboxRequest("acc-A", item.ID, `{"id":"`+item.ID+`"}`, now); err != nil {
			t.Fatal(err)
		}
		frozen, _, _ := st.GetOutboxItem("acc-A", item.ID)
		return st, creds, frozen
	}

	t.Run("active edited v2 marks synced with current v2 detail", func(t *testing.T) {
		st, creds, item := setupItem(t, false)
		b := &replayVerifyBackend{
			createCol: api.Collection{ID: item.ID, DisplayTitle: "旧v1回执", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts},
			replayed:  true,
			getFn: func(id string) (api.Collection, error) {
				return api.Collection{ID: id, DisplayTitle: "云端已改v2", PlainText: "新版正文", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts}, nil
			},
		}
		eng := New(st, creds, b)
		eng.SetClock(func() time.Time { return now })
		eng.SyncOnce(context.Background())

		if b.getCalls != 1 {
			t.Fatalf("expected GET verification on Idempotent-Replayed, got %d", b.getCalls)
		}
		got, _, _ := st.GetOutboxItem("acc-A", item.ID)
		if got.State != store.OutboxSynced {
			t.Fatalf("expected synced, got %s", got.State)
		}
		det, ok, _ := st.GetCachedCollectionDetail("acc-A", item.ID)
		if !ok || det.ResourceVersion != 2 || det.DisplayTitle != "云端已改v2" {
			t.Fatalf("expected v2 detail cached, got ok=%v det=%+v", ok, det)
		}
	})

	t.Run("trashed or 404 keeps local original and staged image as needs_review", func(t *testing.T) {
		for _, tc := range []struct {
			name  string
			getFn func(id string) (api.Collection, error)
		}{
			{
				name: "trashed",
				getFn: func(id string) (api.Collection, error) {
					del := ts
					return api.Collection{ID: id, ResourceVersion: 2, DeletedAt: &del}, nil
				},
			},
			{
				name: "purged_404",
				getFn: func(string) (api.Collection, error) {
					return api.Collection{}, &api.APIError{Status: http.StatusNotFound, Code: "not_found"}
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				st, creds, item := setupItem(t, true)
				b := &replayVerifyBackend{
					createCol: api.Collection{ID: item.ID, DisplayTitle: "旧v1回执", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts},
					replayed:  true,
					getFn:     tc.getFn,
				}
				eng := New(st, creds, b)
				eng.SetClock(func() time.Time { return now })
				eng.SyncOnce(context.Background())

				got, found, _ := st.GetOutboxItem("acc-A", item.ID)
				if !found || got.State != store.OutboxNeedsReview || got.RawText != "原稿内容" || len(got.Attachments) != 1 {
					t.Fatalf("expected needs_review preserving original+image, got found=%v got=%+v", found, got)
				}
				if _, err := st.ReadAttachmentBytes(got.Attachments[0]); err != nil {
					t.Fatalf("staged image lost on replayed deleted/404 receipt: %v", err)
				}
				if _, ok, _ := st.GetCachedCollectionSummary("acc-A", item.ID); ok {
					t.Fatal("deleted/purged replayed item should not be cached")
				}
			})
		}
	})

	t.Run("network error during replay verification preserves UUID frozen JSON and image for retry", func(t *testing.T) {
		st, creds, item := setupItem(t, true)
		b := &replayVerifyBackend{
			createCol: api.Collection{ID: item.ID, DisplayTitle: "旧v1回执", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts},
			replayed:  true,
			getFn: func(string) (api.Collection, error) {
				return api.Collection{}, errors.New("temporary network error")
			},
		}
		eng := New(st, creds, b)
		eng.SetClock(func() time.Time { return now })
		eng.SyncOnce(context.Background())

		got, found, _ := st.GetOutboxItem("acc-A", item.ID)
		if !found || got.State != store.OutboxLocalSaved || got.ID != item.ID || got.IdempotencyKey != item.IdempotencyKey || got.FrozenRequestJSON != item.FrozenRequestJSON {
			t.Fatalf("expected retryable outbox keeping UUID/key/frozen JSON, got %+v", got)
		}
		if len(got.Attachments) != 1 {
			t.Fatalf("expected staged image preserved, got %d", len(got.Attachments))
		}
		if _, err := st.ReadAttachmentBytes(got.Attachments[0]); err != nil {
			t.Fatalf("staged image bytes lost on verify retry: %v", err)
		}
	})
}

func TestSyncChangesNotifiesOnPage1CommitEvenWhenPage2Fails(t *testing.T) {
	origin := "https://sync.example"
	st, err := store.OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	creds := testSessions(t, origin)
	_ = creds.Save(auth.StoredSession{Token: "tok-A", AccountID: "acc-A", Origin: origin, ExpiresAt: now.Add(time.Hour)})

	seed := api.CollectionSummary{ID: "col-del", DisplayTitle: "即将删除", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts}
	if _, err := st.ApplySyncChangesPage(origin, "acc-A", "", api.SyncChangesPage{
		Cursor:  "cur-1",
		Changes: []api.SyncChange{{ID: "col-del", ResourceVersion: 1, Action: "upsert", Collection: &seed}},
	}, now); err != nil {
		t.Fatal(err)
	}

	backend := &scriptedSyncBackend{
		onSyncChanges: func(_ context.Context, _ auth.StoredSession, cursor string, _ int) (api.SyncChangesPage, error) {
			if cursor == "cur-1" {
				return api.SyncChangesPage{
					Cursor:  "cur-2",
					HasMore: true,
					Changes: []api.SyncChange{{ID: "col-del", ResourceVersion: 2, Action: "delete"}},
				}, nil
			}
			return api.SyncChangesPage{}, errors.New("page 2 disconnected")
		},
	}

	eng := New(st, creds, backend)
	eng.SetClock(func() time.Time { return now })
	notified := 0
	eng.SetOnChange(func() { notified++ })

	changed, err := eng.SyncChanges(context.Background(), true)
	if err == nil || !changed {
		t.Fatalf("expected changed=true and page 2 error, got changed=%v err=%v", changed, err)
	}
	if notified != 1 {
		t.Fatalf("expected onChange fired once for committed page 1 delete despite page 2 failure, got %d", notified)
	}
	if _, ok, _ := st.GetCachedCollectionSummary("acc-A", "col-del"); ok {
		t.Fatal("expected col-del deleted after page 1 commit")
	}
}

func TestAcceptReceiptStaleActiveVersionDoesNotMisreportDeleted(t *testing.T) {
	origin := "https://sync.example"
	st, err := store.OpenWithOrigin(t.TempDir(), origin)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	item, err := st.EnqueueCapture(store.EnqueueInput{AccountID: "acc-A", RawText: "本地原稿"}, now)
	if err != nil {
		t.Fatal(err)
	}
	// Cache already holds a newer active v3.
	rNew := st.BeginCollectionRead("acc-A")
	_, err = rNew.ApplyDetail(api.Collection{ID: item.ID, DisplayTitle: "云端v3", PlainText: "v3", ResourceVersion: 3, CreatedAt: ts, UpdatedAt: ts})
	rNew.Close()
	if err != nil {
		t.Fatal(err)
	}

	// acceptReceipt receives an older active v2 -> ApplyDetail rejects it (!live),
	// outbox keeps original as needs_review and MUST NOT falsely claim "已删除".
	rOld := st.BeginCollectionRead("acc-A")
	defer rOld.Close()
	eng := New(st, testSessions(t, origin), nil)
	eng.SetClock(func() time.Time { return now })
	eng.acceptReceipt(rOld, item, api.Collection{ID: item.ID, DisplayTitle: "旧v2", PlainText: "v2", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts})

	got, found, _ := st.GetOutboxItem("acc-A", item.ID)
	if !found || got.State != store.OutboxNeedsReview || got.RawText != "本地原稿" {
		t.Fatalf("expected needs_review preserving original, got found=%v got=%+v", found, got)
	}
	if got.LastErrorMessage == "" || got.LastErrorMessage == "云端记录已删除，原稿留在本机供核对。" {
		t.Fatalf("stale active version misreported as deleted: %q", got.LastErrorMessage)
	}
}
