package backend

import (
	"encoding/json"
	"errors"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"spark/server/internal/contract"
)

func hasRequestHeader(c *gin.Context, name string) bool {
	return len(c.Request.Header.Values(name)) != 0
}

// Match the registered method and Gin template. A new private route does
// not gain desktop access merely by living under the same resource prefix.
func desktopBusinessAllowed(c *gin.Context, session *signedIn) bool {
	switch c.Request.Method + " " + c.FullPath() {
	case "PATCH /api/v1/collections/:id":
		return session.CanEditCollections
	case "POST /api/v1/collections", "GET /api/v1/collections", "GET /api/v1/collections/:id",
		"GET /api/v1/projects", "GET /api/v1/tags", "GET /api/v1/search",
		"POST /api/v1/uploads", "GET /api/v1/uploads/:id", "POST /api/v1/uploads/:id/complete",
		"GET /api/v1/attachments/:id/download", "GET /api/v1/attachments/:id/thumbnail":
		return true
	}
	return false
}

func (s *Server) authenticateBusiness(c *gin.Context) {
	if !hasRequestHeader(c, "Authorization") {
		s.authenticate(c)
		return
	}
	s.authenticateDesktopRequest(c, true)
}

func (s *Server) authenticateDesktop(c *gin.Context) {
	s.authenticateDesktopRequest(c, false)
}

func (s *Server) authenticateDesktopRequest(c *gin.Context, business bool) {
	if hasRequestHeader(c, "Authorization") && hasRequestHeader(c, "Cookie") {
		s.fail(c, mixedCredentials)
		return
	}
	session, err := s.bearerSession(c, desktopSessionKind)
	if err != nil {
		s.fail(c, err)
		return
	}
	if business && !desktopBusinessAllowed(c, session) {
		s.fail(c, problem(403, "desktop_scope_forbidden", "桌面会话不能使用此功能。"))
		return
	}
	c.Set("session", session)
	c.Next()
}

func (s *Server) cookieOrigin(c *gin.Context) {
	if current(c).Kind == desktopSessionKind {
		c.Next()
		return
	}
	s.origin(c)
}

func (s *Server) cookieCSRF(c *gin.Context) {
	if current(c).Kind == desktopSessionKind {
		c.Next()
		return
	}
	s.csrf(c)
}

// Recheck after acquiring the normal account write lock. This closes the
// gap between request authentication and mutation or idempotent replay.
func lockDesktopWriteSession(c *gin.Context, tx pgx.Tx) error {
	session := current(c)
	if session.Kind != desktopSessionKind {
		return nil
	}
	_, err := lockDevicePrincipal(c.Request.Context(), tx, session.User.ID, session.ID, desktopSessionKind)
	if errors.Is(err, pgx.ErrNoRows) {
		return desktopSessionExpired
	}
	return err
}

func (s *Server) updateDesktopCollection(c *gin.Context, req contract.CollectionUpdate, id string) (any, error) {
	if req.OriginalUrl != nil || req.AttachmentIds != nil || req.UploadIds != nil {
		return nil, problem(403, "desktop_scope_forbidden", "桌面端仅能修改标题、用途和纯文本正文。")
	}
	if len(c.Request.Header.Values("Idempotency-Key")) != 1 {
		return nil, problem(400, "invalid_request", "需要一个 16 至 128 字符的 Idempotency-Key。")
	}
	if strings.ContainsRune(value(req.ManualTitle), 0) || strings.ContainsRune(value(req.Intent), 0) {
		return nil, problem(422, "validation_failed", "标题和用途不能包含空字符。")
	}
	ctx, uid := c.Request.Context(), current(c).User.ID
	// The receipt identifies the UUID, independent of its spelling in the URL.
	return s.idempotentOperation(c, "PATCH /api/v1/collections/"+id, req, 200, func(tx pgx.Tx) (any, error) {
		result, err := s.applyCollectionUpdate(ctx, tx, uid, id, req, true)
		if err != nil {
			return nil, err
		}
		return idempotentCurrentResponse{body: result}, nil
	}, func(tx pgx.Tx, _ json.RawMessage) (any, error) {
		row, err := s.loadEditableCollection(ctx, tx, uid, id, true)
		return row.Collection, err
	})
}
