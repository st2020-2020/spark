package backend

import (
	"errors"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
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
	var id uuid.UUID
	var plain, manual, generated, coverFilename string
	err = s.Pool.QueryRow(c.Request.Context(), `SELECT c.id,c.plain_text,c.manual_title,
		coalesce(`+collectionGeneratedTitle+`,''),coalesce(`+collectionCoverFilename+`,'')
		FROM collections c WHERE c.user_id=$1
		AND c.deleted_at IS NULL AND c.purge_requested_at IS NULL AND c.original_url=$2
		ORDER BY c.created_at DESC,c.id DESC LIMIT 1`, current(c).User.ID, rawURL).
		Scan(&id, &plain, &manual, &generated, &coverFilename)
	if errors.Is(err, pgx.ErrNoRows) {
		return contract.CollectionURLLookupResult{}, nil
	}
	if err != nil {
		return nil, err
	}
	return gin.H{"collection": gin.H{"id": id, "title": collectionDisplayTitle(plain, manual, rawURL, generated, coverFilename)}}, nil
}
