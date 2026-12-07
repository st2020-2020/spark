package backend

import (
	"github.com/gin-gonic/gin"
	"spark/server/internal/contract"
)

// The list scopes and the navigation counts share these conditions on `collections c`,
// so a count always matches the list it links to.
const (
	trashedCollection      = `c.deleted_at IS NOT NULL AND c.purge_requested_at IS NULL`
	unclassifiedCollection = `NOT EXISTS (SELECT 1 FROM collection_projects cp WHERE cp.user_id=c.user_id AND cp.collection_id=c.id AND cp.decision IN ('manual','confirmed','auto'))`
)

func (s *Server) getCounts(c *gin.Context) (any, error) {
	var out contract.Counts
	err := s.Pool.QueryRow(c.Request.Context(), `SELECT
		count(*) FILTER (WHERE c.deleted_at IS NULL AND c.read_at IS NULL),
		count(*) FILTER (WHERE c.deleted_at IS NULL AND `+unclassifiedCollection+`),
		count(*) FILTER (WHERE `+trashedCollection+`)
		FROM collections c WHERE c.user_id=$1`, current(c).User.ID).Scan(&out.Unread, &out.Unclassified, &out.Trash)
	if err != nil {
		return nil, err
	}
	return out, nil
}
