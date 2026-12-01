package backend

import (
	"context"
	"crypto/hmac"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"spark/server/internal/contract"
)

const syncCursorLifetime = 90 * 24 * time.Hour

var (
	invalidSyncCursor = problem(400, "invalid_cursor", "同步游标无效，请重新加载。")
	expiredSyncCursor = problem(410, "sync_cursor_expired", "同步历史已变化，请重新获取收藏。")
)

type syncAnchor struct {
	ID        uuid.UUID `json:"i"`
	Version   int64     `json:"v"`
	CreatedAt time.Time `json:"t"`
}

type collectionSyncCursor struct {
	Sequence int64       `json:"s"`
	Anchor   *syncAnchor `json:"a,omitempty"`
	Expires  int64       `json:"e"`
}

func (s *Server) signSyncCursor(account string, cursor collectionSyncCursor, now time.Time) string {
	cursor.Expires = now.Add(syncCursorLifetime).Unix()
	encoder := base64.RawURLEncoding
	payload := encoder.EncodeToString(jsonBytes(cursor))
	return payload + "." + encoder.EncodeToString(s.mac("desktop-sync-v1", account, payload))
}

func (s *Server) decodeSyncCursor(account, raw string, now time.Time) (collectionSyncCursor, error) {
	var cursor collectionSyncCursor
	payload, sig, ok := strings.Cut(raw, ".")
	if !ok || len(raw) > 512 || strings.ContainsAny(raw, "\r\n") {
		return cursor, invalidSyncCursor
	}
	decoder := base64.RawURLEncoding.Strict()
	signature, err := decoder.DecodeString(sig)
	if err != nil || !hmac.Equal(signature, s.mac("desktop-sync-v1", account, payload)) {
		return cursor, invalidSyncCursor
	}
	decoded, err := decoder.DecodeString(payload)
	if err != nil || json.Unmarshal(decoded, &cursor) != nil || cursor.Sequence < 0 || cursor.Expires <= 0 {
		return cursor, invalidSyncCursor
	}
	if cursor.Expires <= now.Unix() {
		return cursor, expiredSyncCursor
	}
	return cursor, nil
}

func (s *Server) listSyncChanges(c *gin.Context) (any, error) {
	query, err := url.ParseQuery(c.Request.URL.RawQuery)
	if err != nil {
		return nil, invalidSyncCursor
	}
	account := current(c)
	ctx, now := c.Request.Context(), time.Now()
	raw, hasCursor := query["cursor"]
	var cursor collectionSyncCursor
	var start *int64
	if hasCursor {
		cursor, err = s.decodeSyncCursor(account.User.ID, raw[0], now)
		if err != nil {
			return nil, err
		}
		start = &cursor.Sequence
	}
	limit := 30
	if query.Has("limit") {
		limit, _ = strconv.Atoi(query.Get("limit")) // The shared query validator applied the contract bounds.
	}

	// Read the counter, history and live summary projection in the same
	// snapshot. Per-account writer locks already serialize sequence allocation.
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	watermark, anchor, err := readSyncWatermark(ctx, tx, account, start)
	if err != nil {
		return nil, err
	}
	out := contract.SyncChangesPage{Changes: []contract.SyncChange{}}
	if !hasCursor {
		out.Cursor = s.signSyncCursor(account.User.ID, collectionSyncCursor{Sequence: watermark, Anchor: anchor}, now)
		return out, nil
	}
	if cursor.Sequence > watermark || !sameSyncAnchor(cursor.Anchor, anchor) {
		return nil, expiredSyncCursor
	}

	count := int(min(int64(limit), watermark-cursor.Sequence))
	if count > 0 {
		events, err := listSyncEvents(ctx, tx, account.User.ID, cursor.Sequence, count)
		if err != nil {
			return nil, err
		}
		changes, err := s.projectSyncChanges(ctx, tx, account.User.ID, events)
		if err != nil {
			return nil, err
		}
		out.Changes = changes
		last := events[len(events)-1]
		cursor.Sequence, cursor.Anchor = last.Sequence, &last.Anchor
	}
	out.HasMore = cursor.Sequence < watermark
	out.Cursor = s.signSyncCursor(account.User.ID, cursor, now)
	return out, nil
}

func sameSyncAnchor(a, b *syncAnchor) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return a.ID == b.ID && a.Version == b.Version && a.CreatedAt.Equal(b.CreatedAt)
}

func readSyncWatermark(ctx context.Context, tx pgx.Tx, account *signedIn, sequence *int64) (int64, *syncAnchor, error) {
	var watermark int64
	var id *uuid.UUID
	var version *int64
	var createdAt *time.Time
	err := tx.QueryRow(ctx, `SELECT ctr.last_seq,e.resource_id,e.resource_version,e.created_at
		FROM user_change_counters ctr
		JOIN users u ON u.id=ctr.user_id AND u.status='active'
		JOIN sessions s ON s.user_id=u.id AND s.id=$2 AND s.kind='desktop' AND s.revoked_at IS NULL AND s.expires_at>now()
		LEFT JOIN change_events e ON e.user_id=ctr.user_id AND e.seq=COALESCE($3::bigint,ctr.last_seq)
		WHERE ctr.user_id=$1`, account.User.ID, account.ID, sequence).
		Scan(&watermark, &id, &version, &createdAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil, desktopSessionExpired
	}
	if err != nil || id == nil {
		return watermark, nil, err
	}
	return watermark, &syncAnchor{ID: *id, Version: *version, CreatedAt: *createdAt}, nil
}

type syncEvent struct {
	Sequence       int64
	Kind, Action   string
	Anchor         syncAnchor
	CurrentVersion *int64
	Active         bool
}

func listSyncEvents(ctx context.Context, tx pgx.Tx, uid string, after int64, count int) ([]syncEvent, error) {
	rows, err := tx.Query(ctx, `SELECT e.seq,e.resource_type,e.action,e.resource_id,e.resource_version,e.created_at,
		c.resource_version,c.id IS NOT NULL AND c.deleted_at IS NULL AND c.purge_requested_at IS NULL
		FROM change_events e LEFT JOIN collections c ON e.resource_type='collection' AND (c.user_id,c.id)=(e.user_id,e.resource_id)
		WHERE e.user_id=$1 AND e.seq>$2 ORDER BY e.seq LIMIT $3`, uid, after, count)
	if err != nil {
		return nil, err
	}
	events, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (syncEvent, error) {
		var e syncEvent
		err := row.Scan(&e.Sequence, &e.Kind, &e.Action, &e.Anchor.ID, &e.Anchor.Version,
			&e.Anchor.CreatedAt, &e.CurrentVersion, &e.Active)
		return e, err
	})
	if err != nil {
		return nil, err
	}
	if len(events) != count {
		return nil, expiredSyncCursor
	}
	for i, e := range events {
		if e.Sequence != after+int64(i)+1 {
			return nil, expiredSyncCursor
		}
	}
	return events, nil
}

func (s *Server) projectSyncChanges(ctx context.Context, tx pgx.Tx, uid string, events []syncEvent) ([]contract.SyncChange, error) {
	latest := make(map[uuid.UUID]int, len(events))
	live := make([]uuid.UUID, 0, len(events))
	for i, e := range events {
		if e.Kind != "collection" {
			continue
		}
		if _, seen := latest[e.Anchor.ID]; !seen && e.Active {
			live = append(live, e.Anchor.ID)
		}
		latest[e.Anchor.ID] = i
	}
	summaries := make(map[uuid.UUID]contract.CollectionSummary, len(live))
	if len(live) > 0 {
		rows, err := tx.Query(ctx, collectionSelect+`WHERE c.user_id=$1 AND c.id=ANY($2::uuid[])
			AND c.deleted_at IS NULL AND c.purge_requested_at IS NULL`, uid, live)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			row, err := scanCollection(rows)
			if err != nil {
				return nil, err
			}
			summaries[row.Id] = summary(s.collectionView(row))
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}

	changes := make([]contract.SyncChange, 0, len(latest))
	for i, e := range events {
		id := e.Anchor.ID
		if e.Kind != "collection" || latest[id] != i {
			continue
		}
		if e.Active {
			row, exists := summaries[id]
			if !exists || int64(row.ResourceVersion) < e.Anchor.Version {
				return nil, expiredSyncCursor
			}
			changes = append(changes, contract.SyncChange{Id: id, Action: "upsert",
				ResourceVersion: int64(row.ResourceVersion), Collection: &row})
		} else if e.CurrentVersion != nil {
			changes = append(changes, contract.SyncChange{Id: id, Action: "delete", ResourceVersion: *e.CurrentVersion})
		} else if e.Action == "delete" {
			// An older upsert with no current row cannot expose the old
			// summary. The journaled tombstone will be read in sequence.
			changes = append(changes, contract.SyncChange{Id: id, Action: "delete", ResourceVersion: e.Anchor.Version})
		}
	}
	return changes, nil
}
