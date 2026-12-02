package gui

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/store"
)

func TestAutoSaveDraftNeverPatchesCloudAndPreservesV1Conflict(t *testing.T) {
	colID := uuid.NewString()
	var patchCount atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPatch {
			patchCount.Add(1)
		}
		_ = json.NewEncoder(w).Encode(plainCollection(colID, 2, 20, "云端 v2 标题", "用途", "正文"))
	}))
	defer srv.Close()

	host, owner := testHost(t, srv.URL)
	canEdit := true
	if err := host.Sessions.Save(auth.StoredSession{
		Origin: srv.URL, AccountID: owner, Token: "ed1." + strings.Repeat("A", 43),
		ExpiresAt: time.Now().Add(time.Hour), CanEdit: &canEdit,
	}); err != nil {
		t.Fatal(err)
	}
	read := host.Store.BeginCollectionRead(owner)
	_, _ = read.ApplyDetail(plainCollection(colID, 1, 10, "初始 v1", "用途", "原正文"))
	read.Close()

	var changeCount atomic.Int32
	host.Change = func() { changeCount.Add(1) }
	h := host.Handler()
	// 1. Auto-save draft while online -> MUST NOT send any PATCH to cloud or fan out Change()!
	draftBody, _ := json.Marshal(map[string]any{
		"base_content_version":  1,
		"base_resource_version": 10,
		"base_manual_title":     "初始 v1",
		"base_intent":           "用途",
		"base_plain_text":       "原正文",
		"base_plain_editable":   true,
		"manual_title":          "仅本机暂存标题",
		"intent":                "用途",
		"plain_text":            "仅本机暂存正文",
		"draft_session_id":      "sess-1",
		"draft_seq":             1,
	})
	res := localRequest(h, owner, "PUT", "collections/"+colID+"/draft", bytes.NewReader(draftBody))
	if res.Code != http.StatusOK {
		t.Fatalf("PUT draft failed: %d %s", res.Code, res.Body.String())
	}
	host.Engine.SyncPendingEdits(t.Context())
	if patchCount.Load() != 0 {
		t.Fatalf("auto-save draft MUST NEVER send PATCH to cloud, got %d", patchCount.Load())
	}
	if changeCount.Load() != 0 {
		t.Fatalf("auto-save draft MUST NOT fan out global Change(), got %d", changeCount.Load())
	}

	// Verify state reports draft_count=1 and GET /local/drafts returns it.
	stateRes := localRequest(h, owner, "GET", "state", nil)
	var stBody struct {
		DraftCount int `json:"draft_count"`
	}
	_ = json.Unmarshal(stateRes.Body.Bytes(), &stBody)
	if stBody.DraftCount != 1 {
		t.Fatalf("expected draft_count=1, got %d", stBody.DraftCount)
	}

	// 2. Cloud advances to v2 and refreshes cache while draft sits uncommitted.
	read2 := host.Store.BeginCollectionRead(owner)
	_, _ = read2.ApplyDetail(plainCollection(colID, 2, 20, "云端 v2 标题", "用途", "原正文"))
	read2.Close()

	// 3. Explicit Save using restored v1 frozen baseline -> MUST enter conflict against v2, NEVER auto-PATCH!
	commitBody, _ := json.Marshal(map[string]any{
		"base_content_version":  1,
		"base_resource_version": 10,
		"base_manual_title":     "初始 v1",
		"base_intent":           "用途",
		"base_plain_text":       "原正文",
		"base_plain_editable":   true,
		"draft_session_id":      "sess-1",
		"manual_title":          "仅本机暂存标题",
		"intent":                "用途",
		"plain_text":            "仅本机暂存正文",
	})
	commitRes := localRequest(h, owner, "PATCH", "collections/"+colID, bytes.NewReader(commitBody))
	if commitRes.Code != http.StatusOK {
		t.Fatalf("commit failed: %d %s", commitRes.Code, commitRes.Body.String())
	}
	var commitOut struct {
		Edit store.PendingEdit `json:"edit"`
	}
	_ = json.Unmarshal(commitRes.Body.Bytes(), &commitOut)
	if commitOut.Edit.State != store.EditConflict || commitOut.Edit.CloudSnapshot == nil || commitOut.Edit.CloudSnapshot.ContentVersion != 2 {
		t.Fatalf("expected conflict against v2 cloud snapshot, got %+v", commitOut.Edit)
	}
	host.Engine.SyncPendingEdits(t.Context())
	if patchCount.Load() != 0 {
		t.Fatalf("conflict commit must not auto-PATCH unseen v2, got %d", patchCount.Load())
	}

	// 4. Late PUT from committed sess-1 MUST be ignored (stale=true) and NOT resurrect edit_draft!
	lateRes := localRequest(h, owner, "PUT", "collections/"+colID+"/draft", bytes.NewReader(draftBody))
	if lateRes.Code != http.StatusOK {
		t.Fatalf("expected clean stale 200 on late PUT, got %d %s", lateRes.Code, lateRes.Body.String())
	}
	var lateOut struct {
		Saved bool `json:"saved"`
		Stale bool `json:"stale"`
	}
	_ = json.Unmarshal(lateRes.Body.Bytes(), &lateOut)
	if lateOut.Saved || !lateOut.Stale {
		t.Fatalf("expected stale=true, saved=false, got %+v", lateOut)
	}
	if _, exists, _ := host.Store.GetEditDraft(srv.URL, owner, colID); exists {
		t.Fatal("late PUT resurrected committed edit_draft")
	}
}

func TestAutoSaveDraftCrossAccountGuardAndDeletedDraftSaveAsNewWithLost201Replay(t *testing.T) {
	colID := uuid.NewString()
	var createCalls atomic.Int32
	var seenIdemKeys []string
	var seenCreateBodies []api.CollectionCreate

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/collections/"+colID:
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"code": "not_found", "message": "deleted"}})
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/collections":
			n := createCalls.Add(1)
			var body api.CollectionCreate
			_ = json.NewDecoder(r.Body).Decode(&body)
			seenIdemKeys = append(seenIdemKeys, r.Header.Get("Idempotency-Key"))
			seenCreateBodies = append(seenCreateBodies, body)
			if n == 1 {
				// Simulate lost 201 response after server received first POST!
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Idempotent-Replayed", "true")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(api.Collection{
				ID:             body.ID,
				DisplayTitle:   *body.ManualTitle,
				ManualTitle:    *body.ManualTitle,
				Intent:         body.Intent,
				Document:       &body.Document,
				PlainText:      body.Document.PlainText(),
				ContentVersion: 1,
				CreatedAt:      "2026-12-02T00:00:00Z",
				UpdatedAt:      "2026-12-02T00:00:00Z",
			})
		case r.Method == http.MethodGet && len(r.URL.Path) > len("/api/v1/collections/"):
			id := r.URL.Path[len("/api/v1/collections/"):]
			body := seenCreateBodies[len(seenCreateBodies)-1]
			_ = json.NewEncoder(w).Encode(api.Collection{
				ID:             id,
				DisplayTitle:   *body.ManualTitle,
				ManualTitle:    *body.ManualTitle,
				Intent:         body.Intent,
				Document:       &body.Document,
				PlainText:      body.Document.PlainText(),
				ContentVersion: 1,
				CreatedAt:      "2026-12-02T00:00:00Z",
				UpdatedAt:      "2026-12-02T00:00:00Z",
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	host, ownerA := testHost(t, srv.URL)
	read := host.Store.BeginCollectionRead(ownerA)
	_, _ = read.ApplyDetail(plainCollection(colID, 1, 10, "将被删笔记", "旧用途", "原正文"))
	read.Close()

	h := host.Handler()
	draftPayload, _ := json.Marshal(map[string]any{
		"base_content_version": 1,
		"base_manual_title":    "将被删笔记",
		"base_intent":          "旧用途",
		"base_plain_text":      "原正文",
		"base_plain_editable":  true,
		"manual_title":         "未提交但需另存的标题",
		"intent":               "新用途",
		"plain_text":           "  第一段保留空白\n\n第二段  ",
		"draft_session_id":     "sid-a",
		"draft_seq":            1,
	})
	if res := localRequest(h, ownerA, "PUT", "collections/"+colID+"/draft", bytes.NewReader(draftPayload)); res.Code != http.StatusOK {
		t.Fatalf("save draft for A failed: %d %s", res.Code, res.Body.String())
	}

	// Switch session to account B -> late PUT carrying X-Spark-Account=ownerA MUST fail with 409!
	ownerB := uuid.NewString()
	_ = host.Sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: ownerB, Token: "tok-b", ExpiresAt: time.Now().Add(time.Hour)})
	if res := localRequest(h, ownerA, "PUT", "collections/"+colID+"/draft", bytes.NewReader(draftPayload)); res.Code != http.StatusConflict {
		t.Fatalf("cross-account late PUT must return 409, got %d", res.Code)
	}
	if bDrafts, _ := host.Store.ListEditDrafts(srv.URL, ownerB); len(bDrafts) != 0 {
		t.Fatalf("account B must see zero drafts from A, got %+v", bDrafts)
	}

	// Switch back to A -> GET /local/collections/{id} hits 404 on remote -> returns deleted:true + edit_draft!
	_ = host.Sessions.Save(auth.StoredSession{Origin: srv.URL, AccountID: ownerA, Token: "tok-a", ExpiresAt: time.Now().Add(time.Hour)})
	getRes := localRequest(h, ownerA, "GET", "collections/"+colID, nil)
	if getRes.Code != http.StatusOK {
		t.Fatalf("deleted collection with edit_draft should remain recoverable, got %d %s", getRes.Code, getRes.Body.String())
	}
	var detailOut struct {
		Deleted   bool             `json:"deleted"`
		EditDraft *store.EditDraft `json:"edit_draft"`
	}
	_ = json.Unmarshal(getRes.Body.Bytes(), &detailOut)
	if !detailOut.Deleted || detailOut.EditDraft == nil || detailOut.EditDraft.ManualTitle != "未提交但需另存的标题" {
		t.Fatalf("expected deleted=true with edit_draft, got %+v", detailOut)
	}

	// Save deleted uncommitted draft as new note!
	saveNewPayload, _ := json.Marshal(map[string]any{
		"source_kind":               "edit_draft",
		"action_key":                "act-del-draft-1",
		"expected_draft_session_id": "sid-a",
		"expected_draft_seq":        1,
		"manual_title":              "未提交但需另存的标题",
		"intent":                    "新用途",
		"raw_text":                  "  第一段保留空白\n\n第二段  ",
	})
	saveRes := localRequest(h, ownerA, "POST", "edits/"+colID+"/save-as-new", bytes.NewReader(saveNewPayload))
	if saveRes.Code != http.StatusOK {
		t.Fatalf("save-as-new failed: %d %s", saveRes.Code, saveRes.Body.String())
	}
	var saveOut struct {
		Item     store.OutboxItem `json:"item"`
		Replayed bool             `json:"replayed"`
	}
	_ = json.Unmarshal(saveRes.Body.Bytes(), &saveOut)
	if saveOut.Replayed || !saveOut.Item.AIExcluded || saveOut.Item.ID == colID {
		t.Fatalf("unexpected save-as-new output: %+v", saveOut)
	}

	// Run outbox sync twice (first attempt drops 201 -> second attempt replays with exact same key & ai_excluded=true!).
	host.Engine.SyncOnce(t.Context())
	// Advance backoff by marking next_retry_at in the past via store retry helper.
	_ = host.Store.MarkOutboxRetry(ownerA, saveOut.Item.ID, "retry", "retry", time.Now().Add(-time.Second), time.Now())
	host.Engine.SyncOnce(t.Context())

	if len(seenIdemKeys) != 2 || seenIdemKeys[0] != seenIdemKeys[1] {
		t.Fatalf("expected exact same Idempotency-Key across lost-201 replay, got %v", seenIdemKeys)
	}
	if !seenCreateBodies[0].AIExcluded || !seenCreateBodies[1].AIExcluded {
		t.Fatalf("ai_excluded=true must survive lost-201 replay: %+v", seenCreateBodies)
	}
	if seenCreateBodies[1].Document.PlainText() != "  第一段保留空白\n\n第二段  " {
		t.Fatalf("leading/trailing whitespace & paragraphs lost: %q", seenCreateBodies[1].Document.PlainText())
	}
}
