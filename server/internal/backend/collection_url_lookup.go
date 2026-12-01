package backend

import (
	"errors"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"spark/server/internal/contract"
)

func (s *Server) lookupCollectionURL(c *gin.Context) (any, error) {
	req, err := bind[contract.CollectionURLLookupRequest](s, c)
	if err != nil {
		return nil, err
	}
	rawURL := strings.TrimSpace(req.OriginalUrl)
	if !validURL(rawURL) {
		return nil, problem(422, "validation_failed", "网址仅支持无凭据的 HTTP(S) 地址。")
	}
	row, err := scanCollection(s.Pool.QueryRow(c.Request.Context(), collectionSelect+`WHERE c.user_id=$1
		AND c.deleted_at IS NULL AND c.purge_requested_at IS NULL AND c.original_url=$2
		ORDER BY c.created_at DESC,c.id DESC LIMIT 1`, current(c).User.ID, rawURL))
	if errors.Is(err, pgx.ErrNoRows) {
		return contract.CollectionURLLookupResult{}, nil
	}
	if err != nil {
		return nil, err
	}
	return gin.H{"collection": gin.H{"id": row.Id, "title": row.DisplayTitle}}, nil
}
