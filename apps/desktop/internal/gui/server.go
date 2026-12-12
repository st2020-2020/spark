package gui

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"spark/apps/desktop/internal/api"
	"spark/apps/desktop/internal/auth"
	"spark/apps/desktop/internal/native"
	"spark/apps/desktop/internal/store"
	"spark/apps/desktop/internal/syncer"
)

// Host owns the in-process UI bridge. Every account-bound request carries the
// account displayed when the gesture started so a stale window cannot write to a new account.
type Host struct {
	Captures       CaptureTasks
	CopyText       func(string) bool
	Rebind         func(string, string) error
	SetDockVisible func(bool) bool
	Store          *store.Store
	Sessions       *auth.Sessions
	API            *api.Client
	Engine         *syncer.Engine
	Clipboard      *native.ClipboardTracker
	PanelVisible   func() bool
	Action         func(string, string) error
	OpenURL        func(string) error
	Change         func()
	sessionMu      sync.Mutex
	dockMu         sync.Mutex
}
type response map[string]any
type handler func(http.ResponseWriter, *http.Request) (any, error)
type problem struct {
	status int
	text   string
}

var errRemoteCollectionMissing = problem{http.StatusNotFound, "这条收藏已删除或不存在"}

func (p problem) Error() string { return p.text }

const dockPref = "hide_dock"

func (h *Host) DockHidden() bool {
	h.dockMu.Lock()
	defer h.dockMu.Unlock()
	return h.Store.GetPref(dockPref, "false") == "true"
}

func (h *Host) setDockHidden(hidden bool) error {
	// Keep state reads and competing settings changes out of the gap between
	// the SQLite write and AppKit's acknowledgement on the main thread.
	h.dockMu.Lock()
	defer h.dockMu.Unlock()
	previous := h.Store.GetPref(dockPref, "false")
	if err := h.Store.SetPref(dockPref, strconv.FormatBool(hidden)); err != nil {
		return problem{500, "无法保存程序坞设置，请重试。"}
	}
	if h.SetDockVisible == nil || !h.SetDockVisible(!hidden) {
		if err := h.Store.SetPref(dockPref, previous); err != nil {
			return problem{500, "未能恢复原程序坞设置，请重新设置。"}
		}
		return problem{503, "macOS 未能切换程序坞图标，请重试。"}
	}
	return nil
}

func decode(r *http.Request, dst any) error {
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return problem{400, "请求格式有误或图片过大"}
	}
	return nil
}
func (h *Host) Handler() http.Handler {
	m := http.NewServeMux()
	route := func(pattern string, fn handler) {
		m.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if r.Header.Get("X-Spark-Desktop") != "1" {
				http.Error(w, "请求来源无效", 403)
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, 64<<20)
			v, err := fn(w, r)
			if err != nil {
				code, msg := 500, "操作未完成，请稍后重试。"
				var p problem
				if errors.As(err, &p) {
					code, msg = p.status, p.text
				} else if ae, ok := api.AsAPIError(err); ok {
					code, msg = ae.Status, ae.Message
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(code)
				_ = json.NewEncoder(w).Encode(response{"message": msg})
				return
			}
			if v == nil {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/local/capture":
				w.WriteHeader(201)
			case "/local/sync/now", "/local/sync/pull":
				w.WriteHeader(202)
			}
			_ = json.NewEncoder(w).Encode(v)
		})
	}
	route("GET /local/state", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		sess, _ := h.Sessions.Load()
		counts, err := h.Store.Counts(sess.AccountID)
		if err != nil {
			return nil, err
		}
		editCounts, err := h.Store.EditCounts(h.API.BaseURL(), sess.AccountID)
		if err != nil {
			return nil, err
		}
		draftCount, err := h.Store.CountEditDrafts(h.API.BaseURL(), sess.AccountID)
		if err != nil {
			return nil, err
		}
		return response{
			"session": sess.Public(time.Now()), "counts": counts, "edit_counts": editCounts,
			"draft_count": draftCount, "origin": h.API.BaseURL(),
			"palette": h.Store.GetPref("palette", "mint"), "mode": h.Store.GetPref("mode", "system"),
			"capture_key":    h.Store.GetPref("capture_key", "Option+Space"),
			"screenshot_key": h.Store.GetPref("screenshot_key", "Option+Shift+4"),
			"hide_dock":      h.DockHidden(),
		}, nil
	})
	route("POST /local/session/login", h.login)
	accountRoute := func(pattern string, fn func(auth.StoredSession, *http.Request) (any, error)) {
		route(pattern, func(_ http.ResponseWriter, r *http.Request) (any, error) {
			s, err := h.Sessions.Load()
			if err != nil || r.Header.Get("X-Spark-Account") != s.AccountID {
				return nil, problem{409, "账号已切换，请重新打开此页面。"}
			}
			return fn(s, r)
		})
	}
	accountRoute("POST /local/session/disconnect", func(s auth.StoredSession, r *http.Request) (any, error) {
		h.sessionMu.Lock()
		defer h.sessionMu.Unlock()
		current, err := h.Sessions.Load()
		if err != nil || current.Token != s.Token {
			return nil, problem{409, "登录状态已变化"}
		}
		if err := h.API.RevokeDesktopSession(r.Context(), s); err != nil {
			if ae, ok := api.AsAPIError(err); !ok || ae.Status != 401 {
				return nil, err
			}
		}
		err = h.Sessions.Clear()
		h.Change()
		return nil, err
	})
	accountRoute("POST /local/capture", func(s auth.StoredSession, r *http.Request) (any, error) {
		if !h.Captures.Begin() {
			return nil, problem{503, "Spark 正在退出"}
		}
		defer h.Captures.Done()
		var req struct {
			RawText     string   `json:"raw_text"`
			Intent      string   `json:"intent"`
			OriginalURL string   `json:"original_url"`
			SuppressURL bool     `json:"suppress_url"`
			ManualTitle string   `json:"manual_title"`
			ProjectIDs  []string `json:"project_ids"`
			TagIDs      []string `json:"tag_ids"`
			Attachments []struct {
				Filename string `json:"filename"`
				Data     []byte `json:"data_b64"`
			} `json:"attachments"`
		}
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		in := store.EnqueueInput{AccountID: s.AccountID, RawText: req.RawText, Intent: req.Intent, OriginalURL: req.OriginalURL, SuppressURL: req.SuppressURL, ManualTitle: req.ManualTitle, ProjectIDs: req.ProjectIDs, TagIDs: req.TagIDs}
		for _, f := range req.Attachments {
			in.Attachments = append(in.Attachments, store.PendingAttachmentInput{Filename: f.Filename, Data: f.Data})
		}
		item, err := h.Capture(in)
		return response{"item": item}, err
	})
	accountRoute("GET /local/outbox", func(s auth.StoredSession, r *http.Request) (any, error) { return h.Store.ListPending(s.AccountID) })
	accountRoute("GET /local/edits", func(s auth.StoredSession, r *http.Request) (any, error) {
		return h.Store.ListPendingEdits(h.API.BaseURL(), s.AccountID)
	})
	accountRoute("GET /local/drafts", func(s auth.StoredSession, r *http.Request) (any, error) {
		return h.Store.ListEditDrafts(h.API.BaseURL(), s.AccountID)
	})
	accountRoute("DELETE /local/outbox/{id}", func(s auth.StoredSession, r *http.Request) (any, error) {
		err := h.Store.DeleteOutboxItem(s.AccountID, r.PathValue("id"))
		if err == nil {
			h.Change()
		}
		return nil, err
	})
	accountRoute("GET /local/projects", func(s auth.StoredSession, r *http.Request) (any, error) {
		return h.Store.ListCachedProjects(s.AccountID)
	})
	accountRoute("GET /local/tags", func(s auth.StoredSession, r *http.Request) (any, error) { return h.Store.ListCachedTags(s.AccountID) })
	accountRoute("GET /local/search/local", func(s auth.StoredSession, r *http.Request) (any, error) {
		q := r.URL.Query().Get("q")
		n := 30
		if q == "" {
			n = 6
		}
		return h.Store.SearchLocal(s.AccountID, q, n)
	})
	accountRoute("GET /local/search/remote", func(s auth.StoredSession, r *http.Request) (any, error) {
		if s.Public(time.Now()).Expired {
			return nil, problem{401, "会话已到期，请重新登录"}
		}
		return h.API.SearchCollections(r.Context(), s, r.URL.Query().Get("q"), "", "", "", 30)
	})
	filterCollections := func(r *http.Request) (api.CollectionFilter, error) {
		q := r.URL.Query()
		filter := api.CollectionFilter{ProjectID: q.Get("project_id"), TagID: q.Get("tag_id"), Type: q.Get("type")}
		if !slices.Contains([]string{"", "text", "image", "url"}, filter.Type) {
			return filter, problem{400, "收藏类型无效"}
		}
		return filter, nil
	}
	accountRoute("GET /local/collections", func(s auth.StoredSession, r *http.Request) (any, error) {
		filter, err := filterCollections(r)
		if err != nil {
			return nil, err
		}
		return h.Store.ListCachedCollectionsFiltered(s.AccountID, filter, 200)
	})
	accountRoute("GET /local/collections/page", func(s auth.StoredSession, r *http.Request) (any, error) {
		if s.Public(time.Now()).Expired {
			return nil, problem{401, "会话已到期，请重新登录"}
		}
		filter, err := filterCollections(r)
		if err != nil {
			return nil, err
		}
		return h.Engine.CollectionPage(r.Context(), s, filter, r.URL.Query().Get("cursor"), 40)
	})
	accountRoute("GET /local/collections/{id}", func(s auth.StoredSession, r *http.Request) (any, error) {
		id := r.PathValue("id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		item, found, err := h.Store.GetOutboxItem(s.AccountID, id)
		if err != nil {
			return nil, err
		}
		if found && item.State != store.OutboxSynced {
			return response{"item": item}, nil
		}
		origin := h.API.BaseURL()
		pendingEdit, hasPendingEdit, err := h.Store.GetPendingEdit(origin, s.AccountID, id)
		if err != nil {
			return nil, err
		}
		editDraft, hasEditDraft, err := h.Store.GetEditDraft(origin, s.AccountID, id)
		if err != nil {
			return nil, err
		}
		if s.Public(time.Now()).Expired || r.URL.Query().Get("local") == "1" {
			return h.cachedDetailWithEdit(s.AccountID, id, pendingEdit, hasPendingEdit, editDraft, hasEditDraft)
		}
		c, err := h.remoteDetail(r, s, id)
		if err == nil {
			resp := response{
				"collection":      c,
				"has_full_detail": c.Document != nil && c.ContentVersion >= 1,
				"plain_editable":  api.IsPlainParagraphDocument(c.Document),
			}
			if hasPendingEdit {
				resp["pending_edit"] = pendingEdit
			}
			if hasEditDraft {
				resp["edit_draft"] = editDraft
			}
			return resp, nil
		}
		var missing problem
		if errors.As(err, &missing) {
			if missing.status == http.StatusNotFound && (hasPendingEdit || hasEditDraft) {
				if hasPendingEdit && errors.Is(err, errRemoteCollectionMissing) {
					changed, err := h.Store.MarkEditMissingOnRead(origin, s.AccountID, id, pendingEdit.IdempotencyKey, time.Now().UTC())
					if err != nil {
						return nil, err
					}
					if changed {
						h.Change()
					}
				}
				current, found, err := h.Store.GetPendingEdit(origin, s.AccountID, id)
				if err != nil {
					return nil, err
				}
				curDraft, foundDraft, err := h.Store.GetEditDraft(origin, s.AccountID, id)
				if err != nil {
					return nil, err
				}
				return h.cachedDetailWithEdit(s.AccountID, id, current, found, curDraft, foundDraft)
			}
			return nil, err
		}
		if ae, ok := api.AsAPIError(err); ok && ae.Status != 429 && ae.Status != 401 && ae.Status < 500 {
			return nil, err
		}
		return h.cachedDetailWithEdit(s.AccountID, id, pendingEdit, hasPendingEdit, editDraft, hasEditDraft)
	})
	accountRoute("PUT /local/collections/{id}/draft", func(s auth.StoredSession, r *http.Request) (any, error) {
		if !h.Captures.Begin() {
			return nil, problem{503, "Spark 正在退出"}
		}
		defer h.Captures.Done()
		id := r.PathValue("id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		var req struct {
			BaseContentVersion  int     `json:"base_content_version"`
			BaseResourceVersion int64   `json:"base_resource_version"`
			BaseManualTitle     string  `json:"base_manual_title"`
			BaseIntent          string  `json:"base_intent"`
			BasePlainText       string  `json:"base_plain_text"`
			BaseOriginalURL     string  `json:"base_original_url"`
			BaseHasAttachments  bool    `json:"base_has_attachments"`
			BasePlainEditable   bool    `json:"base_plain_editable"`
			ManualTitle         string  `json:"manual_title"`
			Intent              string  `json:"intent"`
			PlainText           *string `json:"plain_text"`
			DraftSessionID      string  `json:"draft_session_id"`
			DraftSeq            int64   `json:"draft_seq"`
		}
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		if req.BaseContentVersion < 1 {
			return nil, problem{409, store.ErrEditNoFullDetail.Error()}
		}
		frozenBase := api.Collection{
			ID:              id,
			ContentVersion:  req.BaseContentVersion,
			ResourceVersion: req.BaseResourceVersion,
			ManualTitle:     req.BaseManualTitle,
			Intent:          req.BaseIntent,
			PlainText:       req.BasePlainText,
			OriginalURL:     req.BaseOriginalURL,
		}
		if req.BaseHasAttachments {
			frozenBase.Attachments = []api.Attachment{{ID: "cached-attachment"}}
		}
		draft, saved, stale, err := h.Store.SaveEditDraft(h.API.BaseURL(), s.AccountID, store.SaveEditDraftInput{
			Base:              frozenBase,
			BasePlainEditable: req.BasePlainEditable,
			ManualTitle:       req.ManualTitle,
			Intent:            req.Intent,
			PlainText:         req.PlainText,
			DraftSessionID:    req.DraftSessionID,
			DraftSeq:          req.DraftSeq,
		}, time.Now().UTC())
		if err != nil {
			return nil, mapEditError(err)
		}
		if stale {
			return response{"saved": false, "stale": true}, nil
		}
		if !saved {
			return response{"saved": false}, nil
		}
		return response{"saved": true, "draft": draft}, nil
	})
	accountRoute("DELETE /local/collections/{id}/draft", func(s auth.StoredSession, r *http.Request) (any, error) {
		if !h.Captures.Begin() {
			return nil, problem{503, "Spark 正在退出"}
		}
		defer h.Captures.Done()
		id := r.PathValue("id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		sessionID := r.URL.Query().Get("session")
		if sessionID == "" && r.ContentLength > 0 {
			var req struct {
				DraftSessionID string `json:"draft_session_id"`
			}
			if err := decode(r, &req); err == nil {
				sessionID = req.DraftSessionID
			}
		}
		if _, err := h.Store.DiscardEditDraft(h.API.BaseURL(), s.AccountID, id, sessionID, time.Now().UTC()); err != nil {
			return nil, mapEditError(err)
		}
		return response{"discarded": true}, nil
	})
	accountRoute("PATCH /local/collections/{id}", func(s auth.StoredSession, r *http.Request) (any, error) {
		if !h.Captures.Begin() {
			return nil, problem{503, "Spark 正在退出"}
		}
		defer h.Captures.Done()
		id := r.PathValue("id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		var req struct {
			BaseContentVersion  int     `json:"base_content_version"`
			BaseResourceVersion int64   `json:"base_resource_version"`
			BaseManualTitle     string  `json:"base_manual_title"`
			BaseIntent          string  `json:"base_intent"`
			BasePlainText       string  `json:"base_plain_text"`
			BaseOriginalURL     string  `json:"base_original_url"`
			BaseHasAttachments  bool    `json:"base_has_attachments"`
			BasePlainEditable   bool    `json:"base_plain_editable"`
			ManualTitle         *string `json:"manual_title"`
			Intent              *string `json:"intent"`
			PlainText           *string `json:"plain_text"`
			DraftSessionID      string  `json:"draft_session_id"`
		}
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		origin := h.API.BaseURL()
		now := time.Now().UTC()
		initState := store.EditPending
		if s.Public(now).Expired {
			initState = store.EditAuthPaused
		} else if s.CanEdit != nil && !*s.CanEdit {
			initState = store.EditScopeRequired
		}

		cached, hasFullCache, err := h.Store.GetCachedCollectionDetail(s.AccountID, id)
		if err != nil {
			return nil, err
		}

		var saveIn store.SaveEditInput
		saveIn.ManualTitle = req.ManualTitle
		saveIn.Intent = req.Intent
		saveIn.PlainText = req.PlainText
		saveIn.DraftSessionID = req.DraftSessionID
		saveIn.InitialState = initState

		if req.BaseContentVersion < 1 {
			// Direct caller without an editor-frozen baseline must have full cached detail.
			if !hasFullCache || cached.ContentVersion < 1 || cached.Document == nil {
				return nil, problem{409, "缺少完整详情缓存，请联网打开后再编辑，不能使用摘要替代全文。"}
			}
			saveIn.Base = cached
		} else {
			// Honor the exact baseline the user saw when opening the editor so a background
			// cache refresh to a newer version (e.g. v1 -> v2) can NEVER silently auto-PATCH v2.
			frozenBase := api.Collection{
				ID:              id,
				ContentVersion:  req.BaseContentVersion,
				ResourceVersion: req.BaseResourceVersion,
				ManualTitle:     req.BaseManualTitle,
				Intent:          req.BaseIntent,
				PlainText:       req.BasePlainText,
				OriginalURL:     req.BaseOriginalURL,
			}
			if req.BaseHasAttachments {
				frozenBase.Attachments = []api.Attachment{{ID: "cached-attachment"}}
			}
			if hasFullCache && cached.ContentVersion == req.BaseContentVersion && cached.Document != nil {
				saveIn.Base = cached
			} else if hasFullCache && cached.ContentVersion > req.BaseContentVersion {
				if cached.OriginalURL != "" {
					frozenBase.OriginalURL = cached.OriginalURL
				}
				if len(cached.Attachments) > 0 {
					frozenBase.Attachments = cached.Attachments
				}
				snap := cached
				saveIn.Base = frozenBase
				saveIn.BasePlainEditable = req.BasePlainEditable
				saveIn.InitialState = store.EditConflict
				saveIn.CloudSnapshot = &snap
				saveIn.LastErrorCode = "content_conflict"
				saveIn.LastErrorMessage = "在你编辑期间云端已更新到新版本，请核对差异后再决定是否提交本机改稿。"
			} else if !hasFullCache {
				_, hasSummary, serr := h.Store.GetCachedCollectionSummary(s.AccountID, id)
				if serr != nil {
					return nil, serr
				}
				tombstoned, terr := h.Store.HasCollectionTombstone(origin, s.AccountID, id)
				if terr != nil {
					return nil, terr
				}
				saveIn.Base = frozenBase
				saveIn.BasePlainEditable = req.BasePlainEditable
				if !hasSummary && tombstoned {
					saveIn.InitialState = store.EditDeletedConflict
					saveIn.LastErrorCode = "not_found"
					saveIn.LastErrorMessage = "在你编辑期间这条收藏已在云端删除，本机不会自动恢复，你的改稿已安全保留在本地。"
				}
			} else {
				saveIn.Base = frozenBase
				saveIn.BasePlainEditable = req.BasePlainEditable
			}
		}

		saved, changed, err := h.Store.SavePendingEdit(origin, s.AccountID, saveIn, now)
		if err != nil {
			return nil, mapEditError(err)
		}
		if changed && saved.State == store.EditPending {
			h.Engine.Trigger()
		}
		h.Change()
		if !changed {
			return response{"saved": false}, nil
		}
		return response{"saved": true, "edit": saved}, nil
	})
	accountRoute("POST /local/edits/{id}/resolve", func(s auth.StoredSession, r *http.Request) (any, error) {
		if !h.Captures.Begin() {
			return nil, problem{503, "Spark 正在退出"}
		}
		defer h.Captures.Done()
		id := r.PathValue("id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		var req struct {
			Action             string `json:"action"`
			BaseContentVersion int    `json:"base_content_version"`
			KeepManualTitle    bool   `json:"keep_manual_title"`
			KeepIntent         bool   `json:"keep_intent"`
			KeepDocument       bool   `json:"keep_document"`
		}
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		origin := h.API.BaseURL()
		now := time.Now().UTC()
		switch req.Action {
		case "keep_cloud", "discard":
			if req.Action == "keep_cloud" {
				if existing, found, err := h.Store.GetPendingEdit(origin, s.AccountID, id); err == nil && found && existing.CloudSnapshot != nil && existing.CloudSnapshot.DeletedAt == nil {
					read := h.Store.BeginCollectionRead(s.AccountID)
					_, _ = read.ApplyDetail(*existing.CloudSnapshot)
					read.Close()
				}
			}
			if err := h.Store.DiscardPendingEdit(origin, s.AccountID, id); err != nil {
				return nil, mapEditError(err)
			}
			h.Change()
			return response{"resolved": true}, nil
		case "reapply":
			nextState := store.EditPending
			if s.Public(now).Expired {
				nextState = store.EditAuthPaused
			} else if s.CanEdit != nil && !*s.CanEdit {
				nextState = store.EditScopeRequired
			}
			saved, changed, err := h.Store.ResolvePendingEditReapply(
				origin, s.AccountID, id,
				req.BaseContentVersion,
				req.KeepManualTitle, req.KeepIntent, req.KeepDocument,
				nextState, now,
			)
			if err != nil {
				return nil, mapEditError(err)
			}
			if changed && nextState == store.EditPending {
				h.Engine.Trigger()
			}
			h.Change()
			if !changed {
				return response{"resolved": true, "saved": false}, nil
			}
			return response{"resolved": true, "saved": true, "edit": saved}, nil
		case "retry":
			existing, found, err := h.Store.GetPendingEdit(origin, s.AccountID, id)
			if err != nil {
				return nil, err
			}
			if !found {
				return nil, problem{404, store.ErrEditNotFound.Error()}
			}
			if existing.State == store.EditSyncing {
				return nil, problem{409, store.ErrEditInFlight.Error()}
			}
			if existing.State != store.EditPending && existing.State != store.EditNeedsReview {
				return nil, problem{409, "当前改稿状态不能直接重试，请先按提示处理。"}
			}
			if s.Public(now).Expired {
				return nil, problem{401, "会话已到期，请先重新登录。"}
			}
			if s.CanEdit != nil && !*s.CanEdit {
				return nil, problem{403, "当前会话尚无编辑权限，请先在应用内重新登录。"}
			}
			if err := h.Store.MarkEditRetry(origin, s.AccountID, id, existing.IdempotencyKey, "", "", now, now); err != nil {
				return nil, err
			}
			h.Engine.Trigger()
			h.Change()
			return response{"retrying": true}, nil
		default:
			return nil, problem{400, "未知的冲突处理操作"}
		}
	})
	accountRoute("POST /local/edits/{id}/save-as-new", func(s auth.StoredSession, r *http.Request) (any, error) {
		if !h.Captures.Begin() {
			return nil, problem{503, "Spark 正在退出"}
		}
		defer h.Captures.Done()
		id := r.PathValue("id")
		if _, err := uuid.Parse(id); err != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		var req struct {
			SourceKind               string `json:"source_kind"`
			ActionKey                string `json:"action_key"`
			ExpectedPendingUpdatedAt string `json:"expected_pending_updated_at"`
			ExpectedDraftSessionID   string `json:"expected_draft_session_id"`
			ExpectedDraftSeq         int64  `json:"expected_draft_seq"`
			ManualTitle              string `json:"manual_title"`
			Intent                   string `json:"intent"`
			RawText                  string `json:"raw_text"`
		}
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		sourceKind := req.SourceKind
		if sourceKind == "" {
			sourceKind = "pending_edit"
		}
		origin := h.API.BaseURL()
		now := time.Now().UTC()

		confirmedDeleted := false
		if sourceKind == "edit_draft" {
			tombstoned, err := h.Store.HasCollectionTombstone(origin, s.AccountID, id)
			if err != nil {
				return nil, err
			}
			_, hasDetail, err := h.Store.GetCachedCollectionDetail(s.AccountID, id)
			if err != nil {
				return nil, err
			}
			_, hasSummary, err := h.Store.GetCachedCollectionSummary(s.AccountID, id)
			if err != nil {
				return nil, err
			}
			confirmedDeleted = tombstoned || (!hasDetail && !hasSummary)
		}

		outboxState := store.OutboxLocalSaved
		if s.Public(now).Expired {
			outboxState = store.OutboxAuthPaused
		}
		item, replayed, err := h.Store.SaveDeletedAsNewNote(origin, s.AccountID, store.SaveDeletedAsNewInput{
			SourceKind:               sourceKind,
			SourceCollectionID:       id,
			ActionKey:                req.ActionKey,
			ExpectedPendingUpdatedAt: req.ExpectedPendingUpdatedAt,
			ExpectedDraftSessionID:   req.ExpectedDraftSessionID,
			ExpectedDraftSeq:         req.ExpectedDraftSeq,
			ManualTitle:              req.ManualTitle,
			Intent:                   req.Intent,
			RawText:                  req.RawText,
			ConfirmedDeleted:         confirmedDeleted,
			InitialState:             outboxState,
		}, now)
		if err != nil {
			return nil, mapEditError(err)
		}
		if !replayed && item.State == store.OutboxLocalSaved {
			h.Engine.Trigger()
		}
		h.Change()
		return response{"item": item, "replayed": replayed, "outbox_missing": item.State == ""}, nil
	})
	accountRoute("GET /local/image/{id}", func(s auth.StoredSession, r *http.Request) (any, error) {
		id := r.PathValue("id")
		if _, e := uuid.Parse(id); e != nil {
			return nil, problem{400, "图片编号无效"}
		}
		if owner := r.URL.Query().Get("outbox"); owner != "" {
			item, _, err := h.Store.GetOutboxItem(s.AccountID, owner)
			if err != nil {
				return nil, err
			}
			for _, a := range item.Attachments {
				if a.ID == id {
					raw, e := h.Store.ReadAttachmentBytes(a)
					return response{"mime": a.MimeType, "data": raw}, e
				}
			}
			return nil, problem{404, "图片不存在"}
		}
		if s.Public(time.Now()).Expired {
			return nil, problem{401, "请重新登录后读取云端图片"}
		}
		// A user-requested enlargement redeems the grant here. WebKit only
		// receives bounded image bytes, never the signed storage URL.
		if r.URL.Query().Get("original") == "1" {
			raw, err := h.API.OriginalImage(r.Context(), s, id)
			if err != nil {
				return nil, err
			}
			mime, _, err := api.ValidateImageBytes(raw, "image")
			if err != nil {
				return nil, err
			}
			return response{"mime": mime, "data": raw}, nil
		}
		b, mime, err := h.API.GetAttachmentThumbnail(r.Context(), s, id)
		return response{"mime": mime, "data": b}, err
	})
	accountRoute("POST /local/sync/now", func(s auth.StoredSession, r *http.Request) (any, error) {
		h.Engine.Trigger()
		return response{}, h.Engine.RefreshRemoteCache(r.Context())
	})
	accountRoute("POST /local/sync/pull", func(s auth.StoredSession, r *http.Request) (any, error) {
		h.Engine.RequestSync()
		h.Engine.RequestCatalog()
		return response{}, nil
	})
	route("POST /local/window/{action}", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		id := r.URL.Query().Get("id")
		if id != "" {
			if _, e := uuid.Parse(id); e != nil {
				return nil, problem{400, "编号无效"}
			}
		}
		switch act := r.PathValue("action"); act {
		case "hide", "main", "panel", "screenshot", "settings", "resize", "flush-done", "flush-failed":
			if act == "resize" {
				id = r.URL.Query().Get("height")
			} else if act == "flush-done" || act == "flush-failed" {
				id = r.URL.Query().Get("token")
			}
			if h.Action != nil {
				return nil, h.Action(act, id)
			}
			return nil, nil
		case "web":
			path := "/inbox"
			if id != "" {
				path = "/collections/" + id
			}
			return nil, h.OpenURL(h.API.BaseURL() + path)
		}
		return nil, problem{404, "未知操作"}
	})
	route("PUT /local/shortcut", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		var v struct{ Key, Value string }
		if err := decode(r, &v); err != nil {
			return nil, err
		}
		allowed := map[string][]string{"capture": {"Option+Space", "Control+Option+Space", "Command+Shift+Space"}, "screenshot": {"Option+Shift+4", "Control+Option+4", "Command+Shift+5"}}
		if !slices.Contains(allowed[v.Key], v.Value) {
			return nil, problem{422, "快捷键无效"}
		}
		if err := h.Rebind(v.Key, v.Value); err != nil {
			return nil, problem{409, err.Error()}
		}
		h.Change()
		return nil, nil
	})
	accountRoute("POST /local/clipboard/copy-image", func(s auth.StoredSession, r *http.Request) (any, error) {
		id := r.URL.Query().Get("id")
		if uuid.Validate(id) != nil {
			return nil, problem{400, "收藏编号无效"}
		}
		item, ok, err := h.Store.GetOutboxItem(s.AccountID, id)
		if err != nil {
			return nil, err
		}
		var data []byte
		if ok && item.State != store.OutboxSynced && len(item.Attachments) > 0 {
			data, err = h.Store.ReadAttachmentBytes(item.Attachments[0])
		} else {
			col, e := h.remoteDetail(r, s, id)
			if e != nil {
				return nil, e
			}
			if len(col.Attachments) == 0 {
				return nil, problem{404, "没有可复制的图片"}
			}
			data, err = h.API.OriginalImage(r.Context(), s, col.Attachments[0].ID)
		}
		if err != nil {
			return nil, err
		}
		if _, _, err = api.ValidateImageBytes(data, "image"); err != nil {
			return nil, err
		}
		return nil, native.CopyImage(data)
	})
	route("PUT /local/prefs/dock", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		var req struct {
			Hidden *bool `json:"hidden"`
		}
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		if req.Hidden == nil {
			return nil, problem{400, "请选择是否隐藏程序坞图标。"}
		}
		// The settings window refreshes local state. A global change would
		// also reload the journal and fetch another page from the server.
		return nil, h.setDockHidden(*req.Hidden)
	})
	route("PUT /local/prefs", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		var req struct{ Palette, Mode string }
		if err := decode(r, &req); err != nil {
			return nil, err
		}
		if !slices.Contains([]string{"mint", "sea", "matcha", "sakura"}, req.Palette) || !slices.Contains([]string{"system", "light", "dark"}, req.Mode) {
			return nil, problem{422, "外观选项无效"}
		}
		if err := h.Store.SetPref("palette", req.Palette); err != nil {
			return nil, err
		}
		err := h.Store.SetPref("mode", req.Mode)
		h.Change()
		return nil, err
	})
	accountRoute("GET /local/clipboard", func(_ auth.StoredSession, r *http.Request) (any, error) {
		if !h.PanelVisible() {
			return response{"available": false}, nil
		}
		v, ok := h.Clipboard.FreshSample(time.Now(), native.ReadClipboardSample)
		if !ok {
			return response{"available": false}, nil
		}
		return response{"available": true, "change_count": v.ChangeCount, "text": v.Text, "image": v.ImagePNG}, nil
	})
	route("POST /local/clipboard/dismiss", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		var input struct {
			Count *int `json:"change_count"`
		}
		if err := decode(r, &input); err != nil {
			return nil, err
		}
		if input.Count == nil {
			return nil, problem{400, "剪贴板建议编号无效"}
		}
		h.Clipboard.DismissSample(*input.Count)
		return nil, nil
	})
	route("POST /local/clipboard/copy", func(_ http.ResponseWriter, r *http.Request) (any, error) {
		var v struct{ Text string }
		if err := decode(r, &v); err != nil {
			return nil, err
		}
		if !h.CopyText(v.Text) {
			return nil, problem{503, "未能写入系统剪贴板，请重试。"}
		}
		return nil, nil
	})
	return m
}

func (h *Host) cachedDetailWithEdit(account, id string, pendingEdit store.PendingEdit, hasPendingEdit bool, editDraft store.EditDraft, hasEditDraft bool) (any, error) {
	c, ok, err := h.Store.GetCachedCollectionDetail(account, id)
	if err != nil {
		return nil, err
	}
	if ok {
		resp := response{
			"collection":      c,
			"offline":         true,
			"has_full_detail": c.Document != nil && c.ContentVersion >= 1,
			"plain_editable":  api.IsPlainParagraphDocument(c.Document),
		}
		if hasPendingEdit {
			resp["pending_edit"] = pendingEdit
		}
		if hasEditDraft {
			resp["edit_draft"] = editDraft
		}
		return resp, nil
	}
	s, ok, err := h.Store.GetCachedCollectionSummary(account, id)
	if err != nil {
		return nil, err
	}
	if !ok {
		if hasPendingEdit || hasEditDraft {
			resp := response{"deleted": true, "offline": true}
			if hasPendingEdit {
				resp["pending_edit"] = pendingEdit
			}
			if hasEditDraft {
				resp["edit_draft"] = editDraft
			}
			return resp, nil
		}
		return nil, problem{404, "本机尚未缓存这条收藏的详情"}
	}
	fallback := api.Collection{
		ID:              s.ID,
		DisplayTitle:    s.DisplayTitle,
		ManualTitle:     s.ManualTitle,
		PlainText:       s.PlainText,
		Intent:          s.Intent,
		OriginalURL:     s.OriginalURL,
		PrimaryType:     s.PrimaryType,
		ReadAt:          s.ReadAt,
		ResourceVersion: s.ResourceVersion,
		CreatedAt:       s.CreatedAt,
		UpdatedAt:       s.UpdatedAt,
		Projects:        s.Projects,
		Tags:            s.Tags,
	}
	resp := response{
		"collection":      fallback,
		"offline":         true,
		"has_full_detail": false,
		"plain_editable":  false,
	}
	if hasPendingEdit {
		resp["pending_edit"] = pendingEdit
	}
	if hasEditDraft {
		resp["edit_draft"] = editDraft
	}
	return resp, nil
}

func mapEditError(err error) error {
	switch {
	case errors.Is(err, store.ErrEditNoFullDetail),
		errors.Is(err, store.ErrEditInFlight),
		errors.Is(err, store.ErrEditConflictPending),
		errors.Is(err, store.ErrEditConflictStale),
		errors.Is(err, store.ErrSaveAsNewNotDeleted):
		return problem{409, err.Error()}
	case errors.Is(err, store.ErrRichDocumentReadOnly),
		errors.Is(err, store.ErrSaveAsNewEmptyBody):
		return problem{422, err.Error()}
	case errors.Is(err, store.ErrEditNoChanges):
		return problem{400, err.Error()}
	case errors.Is(err, store.ErrEditNotFound):
		return problem{404, err.Error()}
	default:
		return problem{422, err.Error()}
	}
}

func (h *Host) remoteDetail(r *http.Request, s auth.StoredSession, id string) (api.Collection, error) {
	read := h.Store.BeginCollectionRead(s.AccountID)
	defer read.Close()
	c, err := h.API.GetCollection(r.Context(), s, id)
	if err == nil && c.ID != id {
		return api.Collection{}, problem{502, "收藏回执编号不符"}
	}
	ae, apiErr := api.AsAPIError(err)
	if (apiErr && ae.Status == 404) || (err == nil && c.DeletedAt != nil) {
		deletedVersion := int64(0)
		if err == nil && c.DeletedAt != nil {
			deletedVersion = c.ResourceVersion
		}
		changed, e := read.DeleteVersion(id, deletedVersion)
		if e != nil {
			return api.Collection{}, problem{500, "无法清除已删除收藏的缓存"}
		}
		if changed {
			h.Change()
		}
		return api.Collection{}, errRemoteCollectionMissing
	}
	if err != nil {
		return api.Collection{}, err
	}
	accepted, err := read.ApplyDetail(c)
	if err != nil {
		return api.Collection{}, problem{500, "无法更新本机收藏缓存"}
	}
	if !accepted {
		return api.Collection{}, problem{404, "收藏状态已更新，请重新打开。"}
	}
	return c, nil
}

func (h *Host) Capture(in store.EnqueueInput) (store.OutboxItem, error) {
	if err := api.ValidateCaptureInput(in.RawText, in.Intent, in.OriginalURL, len(in.Attachments)); err != nil {
		return store.OutboxItem{}, problem{422, err.Error()}
	}
	for _, a := range in.Attachments {
		if _, _, err := api.ValidateImageBytes(a.Data, a.Filename); err != nil {
			return store.OutboxItem{}, problem{422, err.Error()}
		}
	}
	s, err := h.Sessions.Load()
	if err != nil || s.AccountID != in.AccountID {
		return store.OutboxItem{}, problem{409, "请先连接当前账号"}
	}
	item, err := h.Store.EnqueueCapture(in, time.Now())
	if err == nil {
		h.Engine.Trigger()
		h.Change()
	}
	return item, err
}

// login accepts credentials only from the bundled UI. Never relay raw upstream errors to it.
func (h *Host) login(w http.ResponseWriter, r *http.Request) (any, error) {
	r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
	var input api.LoginRequest
	if err := decode(r, &input); err != nil {
		return nil, problem{422, "请输入有效的邮箱和密码。"}
	}
	input.Email = strings.TrimSpace(input.Email)
	if input.Email == "" || input.Password == "" || utf8.RuneCountInString(input.Password) > 128 {
		return nil, problem{422, "请输入有效的邮箱和密码。"}
	}
	h.sessionMu.Lock()
	defer h.sessionMu.Unlock()
	current, _ := h.Sessions.Load()
	now := time.Now()
	canUpgradeScope := current.Public(now).Connected && current.CanEdit != nil && !*current.CanEdit
	if (current.Public(now).Connected && !canUpgradeScope) || r.Header.Get("X-Spark-Account") != current.AccountID {
		return nil, problem{409, "账号状态已变化，请重新打开随手记。"}
	}
	v, err := h.API.Login(r.Context(), input)
	if err != nil {
		return nil, loginProblem(err)
	}
	if !auth.IsValidDesktopToken(v.Token) || uuid.Validate(v.AccountID) != nil || !v.ExpiresAt.After(time.Now()) {
		return nil, problem{502, "服务端没有返回有效的桌面会话。"}
	}
	issued := auth.StoredSession{Origin: h.API.BaseURL(), Token: v.Token, AccountID: v.AccountID, AccountLabel: v.AccountLabel, ExpiresAt: v.ExpiresAt, CanEdit: v.CanEdit}
	if err := h.Sessions.Save(issued); err != nil {
		_ = h.API.RevokeDesktopSession(r.Context(), issued)
		return nil, problem{500, "无法保存到系统钥匙串，请解锁钥匙串后重试。"}
	}
	if canUpgradeScope && current.Token != "" && current.Token != issued.Token {
		// Best-effort revoke superseded read/capture-only session after new edit-capable session is persisted.
		_ = h.API.RevokeDesktopSession(r.Context(), current)
	}
	_, _ = h.Store.ResumeAccountEdits(issued.Origin, issued.AccountID, issued.CanEdit, time.Now().UTC())
	if issued.CanEdit == nil {
		// Legacy v0.12 server ignores opt-in header and omits can_edit; preserve drafts without retrying PATCH in a loop.
		_, _ = h.Store.MarkAccountEditsState(issued.Origin, issued.AccountID, store.EditUnsupported, "desktop_edit_unsupported", "当前连接的服务端尚未开放桌面端编辑，本机改稿已安全保留，升级服务端后可自动同步，或复制改稿前往网页版编辑。", time.Now().UTC())
	}
	if h.Clipboard != nil {
		h.Clipboard.Observe(native.ClipboardCount(), time.Now())
		h.Clipboard.Dismiss()
	}
	h.Engine.RequestCatalog()
	h.Engine.RequestSync()
	h.Engine.Trigger()
	h.Change()
	return nil, nil
}

func loginProblem(err error) error {
	ae, ok := api.AsAPIError(err)
	if !ok {
		return problem{503, "无法连接 Spark，请检查网络后重试。"}
	}
	switch ae.Status {
	case 401:
		if ae.Code == "session_expired" || ae.Code == "desktop_session_expired" {
			return problem{503, "当前服务端尚未开放桌面登录，请在服务更新后重试。"}
		}
		return problem{401, "邮箱或密码不正确。"}
	case 422:
		return problem{422, "请检查邮箱和密码的格式。"}
	case 404, 405, 501:
		return problem{503, "当前服务端尚未开放桌面登录，请在服务更新后重试。"}
	case 429:
		if ae.RetryAfter > 0 {
			return problem{429, fmt.Sprintf("登录请求过于频繁，请在 %d 秒后重试。", int(ae.RetryAfter.Seconds()))}
		}
		return problem{429, "登录请求过于频繁，请稍后重试。"}
	default:
		return problem{502, "Spark 暂时无法完成登录，请稍后重试。"}
	}
}
