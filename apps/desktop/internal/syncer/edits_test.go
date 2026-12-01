package syncer

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/store"
)

func bPtr(v bool) *bool     { return &v }
func sPtr(v string) *string { return &v }

func plainCol(id string, ver int, resVer int64, title, intent, body string) api.Collection {
	doc := api.BuildPlainParagraphDocument(body)
	return api.Collection{
		ID:              id,
		DisplayTitle:    title,
		ManualTitle:     title,
		Intent:          intent,
		Document:        &doc,
		PlainText:       body,
		ContentVersion:  ver,
		ResourceVersion: resVer,
		CreatedAt:       "2026-12-01T00:00:00Z",
		UpdatedAt:       "2026-12-01T00:00:00Z",
	}
}

func richCol(id string, ver int, resVer int64, title string) api.Collection {
	doc := api.SparkDocument{
		SchemaVersion: 1,
		Content: api.DocumentRoot{
			Type: "doc",
			Content: []api.BlockNode{{
				Type:    "paragraph",
				Content: []api.InlineNode{{Type: "text", Text: "加粗内容", Marks: []api.TextMark{{Type: "bold"}}}},
			}},
		},
	}
	return api.Collection{
		ID:              id,
		DisplayTitle:    title,
		ManualTitle:     title,
		Document:        &doc,
		PlainText:       "加粗内容",
		ContentVersion:  ver,
		ResourceVersion: resVer,
		CreatedAt:       "2026-12-01T00:00:00Z",
		UpdatedAt:       "2026-12-01T00:00:00Z",
	}
}

func TestSyncPendingEditsConcurrentSaveBeforeClaimAndLateReceiptCAS(t *testing.T) {
	colID := uuid.NewString()
	var mu sync.Mutex
	var patchKeys []string
	var patchTitles []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch && r.URL.Path == "/api/v1/collections/"+colID {
			var body api.CollectionUpdate
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			patchKeys = append(patchKeys, r.Header.Get("Idempotency-Key"))
			if body.ManualTitle != nil {
				patchTitles = append(patchTitles, *body.ManualTitle)
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(plainCol(colID, 2, 20, *body.ManualTitle, "用途", "正文"))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	st, err := store.OpenWithOrigin(t.TempDir(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
	_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
	client, _ := api.NewClient(srv.URL, true)
	eng := New(st, sessions, client)

	base := plainCol(colID, 1, 10, "原标题", "用途", "正文")
	read := st.BeginCollectionRead("acc-A")
	_, _ = read.ApplyDetail(base)
	read.Close()

	now := time.Now().UTC()
	first, _, err := st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{
		Base:        base,
		ManualTitle: sPtr("旧离线稿"),
	}, now)
	if err != nil {
		t.Fatal(err)
	}

	// Simulate ListDuePendingEdits reading the queue BEFORE the user saves a newer offline edit.
	due, err := st.ListDuePendingEdits(srv.URL, "acc-A", now.Add(time.Second))
	if err != nil || len(due) != 1 || due[0].IdempotencyKey != first.IdempotencyKey {
		t.Fatalf("unexpected due list: %+v err=%v", due, err)
	}

	// User saves a newer offline edit BEFORE ClaimEditForSync runs.
	newer, _, err := st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{
		Base:        base,
		ManualTitle: sPtr("最新离线稿"),
	}, now.Add(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if newer.IdempotencyKey == first.IdempotencyKey {
		t.Fatal("newer edit must rotate idempotency key")
	}

	// Late receipt / error for superseded key MUST NOT delete or modify the newer draft.
	if deleted, err := st.DeleteSyncedEdit(srv.URL, "acc-A", colID, first.IdempotencyKey); err != nil || deleted {
		t.Fatalf("stale key must not delete newer draft: deleted=%v err=%v", deleted, err)
	}
	if err := st.MarkEditRetry(srv.URL, "acc-A", colID, first.IdempotencyKey, "old", "old err", now.Add(time.Minute), now.Add(3*time.Second)); err != nil {
		t.Fatal(err)
	}
	stillNew, ok, _ := st.GetPendingEdit(srv.URL, "acc-A", colID)
	if !ok || stillNew.IdempotencyKey != newer.IdempotencyKey || stillNew.ManualTitle != "最新离线稿" || stillNew.LastErrorCode != "" {
		t.Fatalf("stale CAS corrupted newer draft: %+v", stillNew)
	}

	// Now processEdit claims atomically and MUST submit ONLY the newer draft & key!
	sess, _ := sessions.Load()
	eng.processEdit(context.Background(), sess, due[0].CollectionID)

	mu.Lock()
	defer mu.Unlock()
	if len(patchKeys) != 1 || patchKeys[0] != newer.IdempotencyKey || len(patchTitles) != 1 || patchTitles[0] != "最新离线稿" {
		t.Fatalf("expected single PATCH with newer key/title, got keys=%v titles=%v", patchKeys, patchTitles)
	}
	if _, stillPending, _ := st.GetPendingEdit(srv.URL, "acc-A", colID); stillPending {
		t.Fatal("newer draft should be removed only after newer key succeeded")
	}
}

func TestSyncPendingEditsApplyDetailRejectionDoesNotFalselyMarkSynced(t *testing.T) {
	colID := uuid.NewString()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch && r.URL.Path == "/api/v1/collections/"+colID {
			// Return an older resource_version than what cache already holds so ApplyDetail returns accepted=false.
			_ = json.NewEncoder(w).Encode(plainCol(colID, 2, 15, "旧回执", "用途", "正文"))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	st, err := store.OpenWithOrigin(t.TempDir(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
	_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
	client, _ := api.NewClient(srv.URL, true)
	eng := New(st, sessions, client)

	base := plainCol(colID, 1, 10, "原标题", "用途", "正文")
	_, _, err = st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{
		Base:        base,
		ManualTitle: sPtr("新标题"),
	}, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	// Cache already has a newer resource_version=30 (e.g. from concurrent sync) so ApplyDetail(resVer=15) rejects.
	read := st.BeginCollectionRead("acc-A")
	_, _ = read.ApplyDetail(plainCol(colID, 3, 30, "更新缓存", "用途", "正文"))
	read.Close()

	eng.SyncPendingEdits(context.Background())

	got, ok, err := st.GetPendingEdit(srv.URL, "acc-A", colID)
	if err != nil || !ok {
		t.Fatalf("pending edit MUST NOT be falsely marked synced when ApplyDetail rejects: ok=%v err=%v", ok, err)
	}
	if got.State != store.EditNeedsReview || !got.EverSent || got.LastErrorCode != "newer_cloud_version" {
		t.Fatalf("expected needs_review preserving draft with ever_sent=true, got %+v", got)
	}
}

func TestSyncPendingEditsLost200IdempotentReplayActiveAndDeleted(t *testing.T) {
	t.Run("active replay verifies GET without overwriting newer cloud", func(t *testing.T) {
		colID := uuid.NewString()
		var mu sync.Mutex
		var keys []string
		var bodies []string
		patchCount := 0
		getCount := 0

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			defer mu.Unlock()
			switch {
			case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/collections/"+colID:
				patchCount++
				raw := make([]byte, 4096)
				n, _ := r.Body.Read(raw)
				keys = append(keys, r.Header.Get("Idempotency-Key"))
				bodies = append(bodies, string(raw[:n]))
				if patchCount == 1 {
					// Simulate dropped response after server already applied v2!
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				w.Header().Set("Idempotent-Replayed", "true")
				_ = json.NewEncoder(w).Encode(plainCol(colID, 3, 30, "云端后续更新 v3", "用途", "正文"))
			case r.Method == http.MethodGet && r.URL.Path == "/api/v1/collections/"+colID:
				getCount++
				_ = json.NewEncoder(w).Encode(plainCol(colID, 3, 30, "云端后续更新 v3", "用途", "正文"))
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		st, _ := store.OpenWithOrigin(t.TempDir(), srv.URL)
		defer st.Close()
		sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
		_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
		client, _ := api.NewClient(srv.URL, true)
		now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
		eng := New(st, sessions, client)
		eng.nowFn = func() time.Time { return now }

		base := plainCol(colID, 1, 10, "v1", "用途", "正文")
		_, _, err := st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{Base: base, ManualTitle: sPtr("本机 v2")}, now)
		if err != nil {
			t.Fatal(err)
		}

		// First attempt drops 200 -> retry scheduled with ever_sent=true.
		eng.SyncPendingEdits(context.Background())
		pe, ok, _ := st.GetPendingEdit(srv.URL, "acc-A", colID)
		if !ok || !pe.EverSent || pe.State != store.EditPending {
			t.Fatalf("expected pending retry with ever_sent=true, got ok=%v pe=%+v", ok, pe)
		}

		// Advance clock past backoff and retry -> exact same key & frozen body -> replayed + GET verification.
		now = now.Add(time.Minute)
		eng.SyncPendingEdits(context.Background())

		if _, stillPending, _ := st.GetPendingEdit(srv.URL, "acc-A", colID); stillPending {
			t.Fatal("expected edit to finish cleanly after active replay verification")
		}
		if len(keys) != 2 || keys[0] != keys[1] || bodies[0] != bodies[1] {
			t.Fatalf("retry must reuse exact Idempotency-Key and frozen body: keys=%v bodies=%v", keys, bodies)
		}
		if getCount != 1 {
			t.Fatalf("expected GET verification on Idempotent-Replayed, got %d", getCount)
		}
		cached, ok, _ := st.GetCachedCollectionDetail("acc-A", colID)
		if !ok || cached.ContentVersion != 3 || cached.ManualTitle != "云端后续更新 v3" {
			t.Fatalf("expected latest cloud v3 cached, got ok=%v cached=%+v", ok, cached)
		}
	})

	t.Run("replayed edit whose collection was trashed preserves draft as deleted_conflict", func(t *testing.T) {
		colID := uuid.NewString()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/collections/"+colID:
				w.Header().Set("Idempotent-Replayed", "true")
				_ = json.NewEncoder(w).Encode(plainCol(colID, 2, 20, "旧", "用途", "正文"))
			case r.Method == http.MethodGet && r.URL.Path == "/api/v1/collections/"+colID:
				deleted := "2026-12-01T12:05:00Z"
				c := plainCol(colID, 2, 25, "旧", "用途", "正文")
				c.DeletedAt = &deleted
				_ = json.NewEncoder(w).Encode(c)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		st, _ := store.OpenWithOrigin(t.TempDir(), srv.URL)
		defer st.Close()
		sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
		_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
		client, _ := api.NewClient(srv.URL, true)
		eng := New(st, sessions, client)

		base := plainCol(colID, 1, 10, "v1", "用途", "正文")
		_, _, _ = st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{Base: base, ManualTitle: sPtr("绝不丢失的草稿")}, time.Now().UTC())
		eng.SyncPendingEdits(context.Background())

		got, ok, _ := st.GetPendingEdit(srv.URL, "acc-A", colID)
		if !ok || got.State != store.EditDeletedConflict || got.ManualTitle != "绝不丢失的草稿" {
			t.Fatalf("expected deleted_conflict preserving draft, got ok=%v got=%+v", ok, got)
		}
	})
}

func TestSyncPendingEditsConflictDoubleConflictAnd422RichDoc(t *testing.T) {
	colID := uuid.NewString()
	cloudVer := 2
	returnRichOn422 := false

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPatch && r.URL.Path == "/api/v1/collections/"+colID:
			var body api.CollectionUpdate
			_ = json.NewDecoder(r.Body).Decode(&body)
			if returnRichOn422 && body.Document != nil {
				w.WriteHeader(http.StatusUnprocessableEntity)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "desktop_document_unsupported", "message": "rich doc"}})
				return
			}
			if body.BaseContentVersion != cloudVer {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "content_conflict", "message": "conflict"}})
				return
			}
			cloudVer++
			title := "cloud"
			if body.ManualTitle != nil {
				title = *body.ManualTitle
			}
			_ = json.NewEncoder(w).Encode(plainCol(colID, cloudVer, int64(cloudVer*10), title, "用途", "正文"))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/collections/"+colID:
			if returnRichOn422 {
				_ = json.NewEncoder(w).Encode(richCol(colID, cloudVer, int64(cloudVer*10), "富文本云端"))
				return
			}
			_ = json.NewEncoder(w).Encode(plainCol(colID, cloudVer, int64(cloudVer*10), "云端 v"+string(rune('0'+cloudVer)), "用途", "正文"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	st, _ := store.OpenWithOrigin(t.TempDir(), srv.URL)
	defer st.Close()
	sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
	_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
	client, _ := api.NewClient(srv.URL, true)
	eng := New(st, sessions, client)

	base := plainCol(colID, 1, 10, "v1", "用途", "正文")
	_, _, _ = st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{Base: base, ManualTitle: sPtr("本机标题"), PlainText: sPtr("本机正文")}, time.Now().UTC())

	// First conflict against cloud v2.
	eng.SyncPendingEdits(context.Background())
	pe, ok, _ := st.GetPendingEdit(srv.URL, "acc-A", colID)
	if !ok || pe.State != store.EditConflict || pe.CloudSnapshot == nil || pe.CloudSnapshot.ContentVersion != 2 {
		t.Fatalf("expected conflict with cloud v2, got %+v", pe)
	}

	// Reapply against v2, while cloud advances to v3 AND becomes rich -> 422 desktop_document_unsupported.
	_, _, err := st.ResolvePendingEditReapply(srv.URL, "acc-A", colID, 2, true, false, true, store.EditPending, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	cloudVer = 3
	returnRichOn422 = true
	eng.SyncPendingEdits(context.Background())

	pe, ok, _ = st.GetPendingEdit(srv.URL, "acc-A", colID)
	if !ok || pe.State != store.EditConflict || pe.CloudPlainEditable || pe.CloudSnapshot == nil || pe.CloudSnapshot.ContentVersion != 3 {
		t.Fatalf("expected 422 conflict preserving draft with cloud_plain_editable=false, got %+v", pe)
	}
	// Now user reapplies ONLY title (not body) against v3 -> succeeds!
	_, _, err = st.ResolvePendingEditReapply(srv.URL, "acc-A", colID, 3, true, false, false, store.EditPending, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	eng.SyncPendingEdits(context.Background())
	if _, stillPending, _ := st.GetPendingEdit(srv.URL, "acc-A", colID); stillPending {
		t.Fatal("title-only reapply against v3 should succeed")
	}
}

func TestSyncPendingEdits403VariantsAndPreservesOtherRowsEverSent(t *testing.T) {
	cases := []struct {
		name      string
		canEdit   *bool
		wantState store.EditState
	}{
		{name: "legacy session can_edit=false -> scope_required", canEdit: bPtr(false), wantState: store.EditScopeRequired},
		{name: "old v0.12 server omits can_edit -> unsupported", canEdit: nil, wantState: store.EditUnsupported},
		{name: "authorized can_edit=true forbidden field -> needs_review", canEdit: bPtr(true), wantState: store.EditNeedsReview},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			col1 := uuid.NewString()
			col2 := uuid.NewString()
			patchCalls := 0

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case r.Method == http.MethodPatch:
					patchCalls++
					w.WriteHeader(http.StatusForbidden)
					_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "desktop_scope_forbidden", "message": "forbidden"}})
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/desktop/session":
					_ = json.NewEncoder(w).Encode(api.DesktopSession{
						AccountID:    "acc-A",
						AccountLabel: "a@example.test",
						ExpiresAt:    time.Now().Add(time.Hour),
						CanEdit:      tc.canEdit,
					})
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			st, _ := store.OpenWithOrigin(t.TempDir(), srv.URL)
			defer st.Close()
			sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
			_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour)})
			client, _ := api.NewClient(srv.URL, true)
			eng := New(st, sessions, client)

			now := time.Now().UTC()
			// col1 is fresh (never sent before); col2 already has ever_sent=true from an earlier unknown attempt!
			_, _, _ = st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{Base: plainCol(col1, 1, 10, "t1", "", "b1"), ManualTitle: sPtr("n1")}, now)
			e2, _, _ := st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{Base: plainCol(col2, 1, 10, "t2", "", "b2"), ManualTitle: sPtr("n2")}, now.Add(time.Second))
			_, _ = st.MarkEditSent(srv.URL, "acc-A", col2, e2.IdempotencyKey, now.Add(time.Second))
			_ = st.MarkEditRetry(srv.URL, "acc-A", col2, e2.IdempotencyKey, "net", "unknown", now.Add(time.Hour), now.Add(2*time.Second))

			eng.SyncPendingEdits(context.Background())
			// Second sync call must NOT loop PATCH for scope_required/unsupported!
			eng.SyncPendingEdits(context.Background())

			got1, _, _ := st.GetPendingEdit(srv.URL, "acc-A", col1)
			if got1.State != tc.wantState {
				t.Fatalf("col1 state: got %s want %s", got1.State, tc.wantState)
			}
			if tc.wantState == store.EditScopeRequired || tc.wantState == store.EditUnsupported {
				if patchCalls != 1 {
					t.Fatalf("expected exactly 1 PATCH (no retry loop), got %d", patchCalls)
				}
				if got1.EverSent {
					t.Fatal("provably rejected col1 may clear its own ever_sent")
				}
				// CRITICAL: col2's ever_sent=1 MUST NOT be cleared when account transitions to scope_required/unsupported!
				got2, _, _ := st.GetPendingEdit(srv.URL, "acc-A", col2)
				if got2.State != tc.wantState || !got2.EverSent {
					t.Fatalf("col2 must keep ever_sent=true across account state transition: %+v", got2)
				}
			}
		})
	}
}

func TestSyncPendingEditsDeletedResponsesAnd401AccountIsolation(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		code   string
	}{
		{"404 not_found", http.StatusNotFound, "not_found"},
		{"410 collection_purged", http.StatusGone, "collection_purged"},
		{"409 collection_in_trash", http.StatusConflict, "collection_in_trash"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			colID := uuid.NewString()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": tc.code, "message": tc.code}})
			}))
			defer srv.Close()

			st, _ := store.OpenWithOrigin(t.TempDir(), srv.URL)
			defer st.Close()
			sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
			_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
			client, _ := api.NewClient(srv.URL, true)
			eng := New(st, sessions, client)

			_, _, _ = st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{
				Base:        plainCol(colID, 1, 10, "t", "", "b"),
				ManualTitle: sPtr("保留草稿"),
			}, time.Now().UTC())
			eng.SyncPendingEdits(context.Background())

			got, ok, _ := st.GetPendingEdit(srv.URL, "acc-A", colID)
			if !ok || got.State != store.EditDeletedConflict || got.ManualTitle != "保留草稿" {
				t.Fatalf("expected deleted_conflict preserving draft, got ok=%v got=%+v", ok, got)
			}
		})
	}

	t.Run("401 pauses account A edits & outbox and isolates from account B", func(t *testing.T) {
		colA := uuid.NewString()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "desktop_session_expired", "message": "expired"}})
		}))
		defer srv.Close()

		st, _ := store.OpenWithOrigin(t.TempDir(), srv.URL)
		defer st.Close()
		sessions, _ := auth.OpenSessions(auth.NewMemoryStore(), srv.URL)
		_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-A", Token: "tok-A", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
		client, _ := api.NewClient(srv.URL, true)
		eng := New(st, sessions, client)

		_, _, _ = st.SavePendingEdit(srv.URL, "acc-A", store.SaveEditInput{
			Base:        plainCol(colA, 1, 10, "t", "", "b"),
			ManualTitle: sPtr("A 的改稿"),
		}, time.Now().UTC())
		_, _ = st.EnqueueCapture(store.EnqueueInput{AccountID: "acc-A", RawText: "A 的新建"}, time.Now().UTC())

		eng.SyncPendingEdits(context.Background())

		gotA, _, _ := st.GetPendingEdit(srv.URL, "acc-A", colA)
		if gotA.State != store.EditAuthPaused {
			t.Fatalf("expected account A edit auth_paused, got %s", gotA.State)
		}
		outA, _ := st.ListOutbox("acc-A", 10)
		if len(outA) != 1 || outA[0].State != store.OutboxAuthPaused {
			t.Fatalf("expected account A outbox auth_paused, got %+v", outA)
		}

		// Switch session to account B -> account B sees zero pending edits from A and cannot sync them.
		_ = sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: "acc-B", Token: "tok-B", ExpiresAt: time.Now().Add(time.Hour), CanEdit: bPtr(true)})
		editsB, _ := st.ListPendingEdits(srv.URL, "acc-B")
		if len(editsB) != 0 {
			t.Fatalf("account B leaked account A's pending edits: %+v", editsB)
		}
		eng.SyncPendingEdits(context.Background())
		stillA, _, _ := st.GetPendingEdit(srv.URL, "acc-A", colA)
		if stillA.State != store.EditAuthPaused || stillA.ManualTitle != "A 的改稿" {
			t.Fatalf("account B sync altered account A's draft: %+v", stillA)
		}
	})
}
