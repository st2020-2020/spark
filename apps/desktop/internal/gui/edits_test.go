package gui

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/store"
)

func plainCollection(id string, ver int, resVer int64, title, intent, body string) api.Collection {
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

// Regression test for the stale-editor race:
// User opens editor viewing v1 -> another device updates same title to v2 AND local cache refreshes to v2
// -> user saves edit based on v1. Host MUST NOT auto-PATCH with unseen v2; it must save as conflict
// with base_content_version=1 and cloud_snapshot=v2!
func TestPatchLocalCollectionFrozenV1VsRefreshedCacheV2NeverAutoPatches(t *testing.T) {
	colID := uuid.NewString()
	var patchRequests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch {
			patchRequests.Add(1)
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(plainCollection(colID, 2, 20, "云端 v2 标题", "用途", "正文"))
	}))
	defer srv.Close()

	host, owner := testHost(t, srv.URL)
	canEdit := true
	_ = host.Sessions.Save(auth.StoredSession{
		Origin: srv.URL, AccountID: owner, Token: "tok-edit", ExpiresAt: time.Now().Add(time.Hour), CanEdit: &canEdit,
	})

	// Cache initially holds v1 when user opens editor, then background refresh advances cache to v2.
	read := host.Store.BeginCollectionRead(owner)
	_, _ = read.ApplyDetail(plainCollection(colID, 1, 10, "初始 v1 标题", "用途", "正文"))
	_, _ = read.ApplyDetail(plainCollection(colID, 2, 20, "云端 v2 标题", "用途", "正文"))
	read.Close()

	h := host.Handler()
	payload, _ := json.Marshal(map[string]any{
		"base_content_version":  1,
		"base_resource_version": 10,
		"base_manual_title":     "初始 v1 标题",
		"base_intent":           "用途",
		"base_plain_text":       "正文",
		"base_plain_editable":   true,
		"manual_title":          "本机基于 v1 的标题",
		"intent":                "用途",
		"plain_text":            "正文",
	})
	res := localRequest(h, owner, "PATCH", "collections/"+colID, bytes.NewReader(payload))
	if res.Code != http.StatusOK {
		t.Fatalf("expected 200 conflict save, got %d: %s", res.Code, res.Body.String())
	}

	var resp struct {
		Saved bool              `json:"saved"`
		Edit  store.PendingEdit `json:"edit"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !resp.Saved || resp.Edit.State != store.EditConflict {
		t.Fatalf("expected saved conflict edit, got %+v", resp)
	}
	if resp.Edit.BaseContentVersion != 1 || resp.Edit.BaseManualTitle != "初始 v1 标题" || resp.Edit.ManualTitle != "本机基于 v1 的标题" {
		t.Fatalf("expected v1 frozen baseline preserved, got %+v", resp.Edit)
	}
	if resp.Edit.CloudSnapshot == nil || resp.Edit.CloudSnapshot.ContentVersion != 2 || resp.Edit.CloudSnapshot.ManualTitle != "云端 v2 标题" {
		t.Fatalf("expected v2 cloud_snapshot attached for side-by-side review, got %+v", resp.Edit.CloudSnapshot)
	}
	// Run syncer once to confirm zero automatic PATCH is issued against unseen v2!
	host.Engine.SyncPendingEdits(t.Context())
	if patchRequests.Load() != 0 {
		t.Fatalf("expected 0 automatic PATCH requests for conflict against unseen v2, got %d", patchRequests.Load())
	}
}

func TestPatchLocalCollectionPreservesInputWhenCacheDowngradedOrDeleted(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	}))
	defer srv.Close()

	host, owner := testHost(t, srv.URL)
	h := host.Handler()

	// Case 1: Cache only has summary (no detail_json), direct call WITHOUT frozen base -> 409 rejected.
	summaryOnlyID := uuid.NewString()
	sumRead := host.Store.BeginCollectionRead(owner)
	_, _ = sumRead.ApplyPage([]api.CollectionSummary{{
		ID:           summaryOnlyID,
		DisplayTitle: "仅摘要",
		PlainText:    "摘要片段",
		CreatedAt:    "2026-12-01T00:00:00Z",
		UpdatedAt:    "2026-12-01T00:00:00Z",
	}})
	sumRead.Close()
	directBody, _ := json.Marshal(map[string]any{"manual_title": "直接修改"})
	res := localRequest(h, owner, "PATCH", "collections/"+summaryOnlyID, bytes.NewReader(directBody))
	if res.Code != http.StatusConflict {
		t.Fatalf("summary-only direct PATCH without frozen base must return 409, got %d: %s", res.Code, res.Body.String())
	}

	// Case 2: User had v1 open, cache was downgraded to summary-only -> frozen v1 PATCH still preserves draft!
	frozenSummaryBody, _ := json.Marshal(map[string]any{
		"base_content_version": 1,
		"base_manual_title":    "旧标题",
		"base_plain_text":      "完整旧正文",
		"base_plain_editable":  true,
		"manual_title":         "保留的新标题",
		"plain_text":           "完整旧正文",
	})
	res = localRequest(h, owner, "PATCH", "collections/"+summaryOnlyID, bytes.NewReader(frozenSummaryBody))
	if res.Code != http.StatusOK {
		t.Fatalf("expected frozen v1 save to preserve input when cache downgraded, got %d: %s", res.Code, res.Body.String())
	}

	// Case 3: Collection was deleted (tombstoned) while editor was open -> saves as deleted_conflict and recoverable via GET /local/edits & GET /local/collections/{id}!
	deletedID := uuid.NewString()
	read := host.Store.BeginCollectionRead(owner)
	_, _ = read.ApplyDetail(plainCollection(deletedID, 1, 10, "将被删除", "", "原正文"))
	_, _ = read.DeleteVersion(deletedID, 11)
	read.Close()

	deletedBody, _ := json.Marshal(map[string]any{
		"base_content_version": 1,
		"base_manual_title":    "将被删除",
		"base_plain_text":      "原正文",
		"base_plain_editable":  true,
		"manual_title":         "编辑中抢救的标题",
		"plain_text":           "编辑中抢救的正文",
	})
	res = localRequest(h, owner, "PATCH", "collections/"+deletedID, bytes.NewReader(deletedBody))
	if res.Code != http.StatusOK {
		t.Fatalf("expected tombstoned editor save to preserve draft, got %d: %s", res.Code, res.Body.String())
	}
	var savedResp struct {
		Edit store.PendingEdit `json:"edit"`
	}
	_ = json.Unmarshal(res.Body.Bytes(), &savedResp)
	if savedResp.Edit.State != store.EditDeletedConflict || savedResp.Edit.PlainText != "编辑中抢救的正文" {
		t.Fatalf("expected deleted_conflict preserving text, got %+v", savedResp.Edit)
	}

	// Recoverable from GET /local/edits and GET /local/collections/{id}?local=1!
	getRes := localRequest(h, owner, "GET", "collections/"+deletedID+"?local=1", nil)
	if getRes.Code != http.StatusOK {
		t.Fatalf("expected recoverable deleted draft on GET local detail, got %d: %s", getRes.Code, getRes.Body.String())
	}
	var detailResp struct {
		Deleted     bool               `json:"deleted"`
		PendingEdit *store.PendingEdit `json:"pending_edit"`
	}
	_ = json.Unmarshal(getRes.Body.Bytes(), &detailResp)
	if !detailResp.Deleted || detailResp.PendingEdit == nil || detailResp.PendingEdit.PlainText != "编辑中抢救的正文" {
		t.Fatalf("unexpected recoverable deleted detail: %+v", detailResp)
	}
}

func TestDetailKeepsPendingEditWhenOlderResponseLosesToActiveCache(t *testing.T) {
	for _, tc := range []struct {
		name        string
		version     int
		inTrash     bool
		wantDeleted bool
	}{
		{"older active response", 1, false, false},
		{"older trash response after restore", 1, true, false},
		{"newer trash response", 3, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := uuid.NewString()
			remote := plainCollection(id, tc.version, int64(tc.version), "远端回包", "", "云端正文")
			if tc.inTrash {
				remote.DeletedAt = &remote.UpdatedAt
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewEncoder(w).Encode(remote)
			}))
			defer srv.Close()
			host, owner := testHost(t, srv.URL)
			current := plainCollection(id, 2, 2, "当前标题", "", "当前正文")
			read := host.Store.BeginCollectionRead(owner)
			accepted, err := read.ApplyDetail(current)
			read.Close()
			if err != nil || !accepted {
				t.Fatal("cache active detail", accepted, err)
			}
			draftTitle := "离线修改"
			draft, _, err := host.Store.SavePendingEdit(srv.URL, owner, store.SaveEditInput{
				Base: current, ManualTitle: &draftTitle,
			}, time.Now().UTC())
			if err != nil {
				t.Fatal(err)
			}

			res := localRequest(host.Handler(), owner, "GET", "collections/"+id, nil)
			var view struct {
				Collection  *api.Collection    `json:"collection"`
				PendingEdit *store.PendingEdit `json:"pending_edit"`
				Deleted     bool               `json:"deleted"`
			}
			if err := json.Unmarshal(res.Body.Bytes(), &view); err != nil || res.Code != http.StatusOK {
				t.Fatal(res.Code, res.Body.String(), err)
			}
			stored, found, err := host.Store.GetPendingEdit(srv.URL, owner, id)
			if err != nil || !found || view.PendingEdit == nil ||
				stored.IdempotencyKey != draft.IdempotencyKey || stored.ManualTitle != draftTitle {
				t.Fatal("missing or replaced local edit", view.PendingEdit, stored, err)
			}
			wantState := store.EditPending
			if tc.wantDeleted {
				wantState = store.EditDeletedConflict
			}
			if view.Deleted != tc.wantDeleted || view.PendingEdit.State != wantState || stored.State != wantState {
				t.Fatalf("deleted=%v, displayed=%s, persisted=%s; expected deleted=%v, state=%s",
					view.Deleted, view.PendingEdit.State, stored.State, tc.wantDeleted, wantState)
			}
			if !tc.wantDeleted && (view.Collection == nil || view.Collection.ManualTitle != current.ManualTitle) {
				t.Fatal("newer active detail missing", view.Collection)
			}
		})
	}
}

func TestScopeUpgradeLoginRevokesOldTokenAndResumesEdits(t *testing.T) {
	colID := uuid.NewString()
	var revokedAuth string
	var gotCapHeader string
	canEditResp := true
	owner := uuid.NewString()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/desktop/login":
			gotCapHeader = r.Header.Get(api.DesktopEditScopeHeader)
			_ = json.NewEncoder(w).Encode(api.DesktopTokenResult{
				Token:        "ed1.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk123456",
				AccountID:    owner,
				AccountLabel: "a@example.test",
				ExpiresAt:    time.Now().Add(24 * time.Hour),
				CanEdit:      &canEditResp,
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/api/v1/desktop/session":
			revokedAuth = r.Header.Get("Authorization")
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	host, _ := testHost(t, srv.URL)
	legacyCanEdit := false
	_ = host.Sessions.Save(auth.StoredSession{
		Origin: srv.URL, AccountID: owner, AccountLabel: "a@example.test",
		Token: "tok_old_legacy_1234567890abcdef", ExpiresAt: time.Now().Add(time.Hour), CanEdit: &legacyCanEdit,
	})
	read := host.Store.BeginCollectionRead(owner)
	_, _ = read.ApplyDetail(plainCollection(colID, 1, 10, "旧标题", "", "正文"))
	read.Close()

	h := host.Handler()
	// Edit saved under legacy session starts as scope_required.
	editBody, _ := json.Marshal(map[string]any{"base_content_version": 1, "base_manual_title": "旧标题", "base_plain_text": "正文", "base_plain_editable": true, "manual_title": "新标题", "plain_text": "正文"})
	res := localRequest(h, owner, "PATCH", "collections/"+colID, bytes.NewReader(editBody))
	if res.Code != http.StatusOK {
		t.Fatalf("save under legacy session failed: %d %s", res.Code, res.Body.String())
	}
	pe, _, _ := host.Store.GetPendingEdit(srv.URL, owner, colID)
	if pe.State != store.EditScopeRequired {
		t.Fatalf("expected scope_required under legacy session, got %s", pe.State)
	}

	// Re-login in-app upgrades scope, revokes old token, and resumes edit to pending!
	loginBody, _ := json.Marshal(map[string]string{"email": "a@example.test", "password": "secret-password"})
	res = localRequest(h, owner, "POST", "session/login", bytes.NewReader(loginBody))
	if res.Code != http.StatusNoContent {
		t.Fatalf("scope upgrade login failed: %d %s", res.Code, res.Body.String())
	}
	if gotCapHeader != api.DesktopEditScopeValue {
		t.Fatalf("expected %s header, got %q", api.DesktopEditScopeValue, gotCapHeader)
	}
	if revokedAuth != "Bearer tok_old_legacy_1234567890abcdef" {
		t.Fatalf("expected old token revoked, got %q", revokedAuth)
	}
	pe, _, _ = host.Store.GetPendingEdit(srv.URL, owner, colID)
	if pe.State != store.EditPending {
		t.Fatalf("expected resumed edit pending after scope upgrade, got %s", pe.State)
	}
}
