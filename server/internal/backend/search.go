package backend

import (
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"spark/server/internal/contract"
)

const maxSearchTerms = 10

// Derive the same title sources as collectionDisplayTitle. Search can filter,
// rank and resume with this projection without loading unbounded documents.
const searchDisplayTitle = `COALESCE(NULLIF(c.manual_title,''), NULLIF(` + collectionGeneratedTitle + `,''),
	NULLIF(left(split_part(btrim(c.plain_text,
		U&' \0009\000A\000B\000C\000D\0085\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000'), E'\n', 1), 200),''),
	CASE WHEN c.original_url ILIKE 'http%://[%' THEN
		replace(substring(c.original_url FROM '(?i)^https?://\[([^]]+)\]'), '%25', '%')
		ELSE substring(c.original_url FROM '(?i)^https?://([^:/?#]+)') END,
	` + collectionCoverFilename + `, '收藏')`

func (s *Server) listCollections(c *gin.Context) (any, error) {
	ctx := c.Request.Context()
	var q querier = s.Pool
	var total *int
	if c.Query("has_suggestion") != "" {
		tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead})
		if err != nil {
			return nil, err
		}
		defer tx.Rollback(ctx)
		q = tx
		total = new(int)
	}
	rows, next, err := s.findCollections(c, q, nil, total)
	if err != nil {
		return nil, err
	}
	items := []contract.CollectionSummary{}
	for _, row := range rows {
		items = append(items, summary(row))
	}
	return contract.CollectionPage{Items: items, NextCursor: next, Total: total}, nil
}
func (s *Server) search(c *gin.Context) (any, error) {
	terms := strings.Fields(strings.TrimSpace(c.Query("q")))
	if len(terms) == 0 || len(terms) > maxSearchTerms {
		return nil, problem(422, "validation_failed", "请输入 1 至 10 个关键词。")
	}
	for i := range terms {
		terms[i] = strings.ToLower(terms[i])
	}
	// For this bounded keyword query, PostgreSQL can spend much longer
	// compiling the correlated predicates than executing them. Restrict the
	// setting to this read transaction so pooled connections keep their defaults.
	ctx := c.Request.Context()
	tx, err := s.Pool.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, `SET LOCAL jit = off`); err != nil {
		return nil, err
	}
	rows, next, err := s.findCollections(c, tx, terms, nil)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(ctx); err != nil {
		return nil, err
	}
	items := []any{}
	for _, row := range rows {
		snippets := []any{}
		fields := []struct{ name, text string }{{"title", row.DisplayTitle}, {"text", row.PlainText}, {"intent", row.Intent}, {"url", value(row.OriginalUrl)}, {"extraction", row.URLSearchText}, {"image_text", row.ImageSearchText}, {"image_description", row.ImageDescription}}
		for _, field := range fields {
			if snip, ok := matchingSnippet(field.text, terms); ok {
				snippets = append(snippets, gin.H{"field": field.name, "text": snip})
			}
		}
		tagMatches := func(term string) bool {
			for _, tag := range row.Tags {
				if tag.Decision != "rejected" && strings.Contains(tagKey(tag.Path), tagKey(term)) {
					return true
				}
			}
			return false
		}
		for _, tag := range row.Tags {
			if tag.Decision == "rejected" {
				continue
			}
			for _, term := range terms {
				if strings.Contains(tagKey(tag.Path), tagKey(term)) {
					snippets = append(snippets, gin.H{"field": "tag", "text": tag.Path})
					break
				}
			}
		}
		// Explain a phrase only for terms no original field matched, so
		// ordinary results do not gain a redundant 「相关说法」 line.
		shown := map[string]bool{}
		for _, term := range terms {
			if tagMatches(term) || slices.ContainsFunc(fields, func(f struct{ name, text string }) bool {
				return strings.Contains(strings.ToLower(f.text), term)
			}) {
				continue
			}
			if phrase, ok := matchSearchPhrase(row.GeneratedSearchPhrases, term); ok && !shown[phrase] {
				shown[phrase] = true
				snippets = append(snippets, gin.H{"field": "search_phrase", "text": phrase})
			}
		}
		items = append(items, gin.H{"collection": summary(row), "snippets": snippets})
	}
	out := gin.H{"items": items}
	if next != nil {
		out["next_cursor"] = *next
	}
	return out, nil
}
func matchingSnippet(text string, terms []string) (string, bool) {
	lower := strings.ToLower(text)
	first := -1
	for _, term := range terms {
		pos := strings.Index(lower, term)
		if pos >= 0 && (first < 0 || pos < first) {
			first = pos
		}
	}
	if first < 0 {
		return "", false
	}
	pos := utf8.RuneCountInString(lower[:first])
	runes := []rune(text)
	start := max(0, pos-40)
	end := min(len(runes), max(pos+80, start+160))
	return string(runes[start:end]), true
}
func (s *Server) findCollections(c *gin.Context, q querier, terms []string, total *int) ([]collectionRow, *string, error) {
	limit, cur, err := s.pagination(c)
	if err != nil {
		return nil, nil, err
	}
	args := []any{current(c).User.ID}
	where := []string{"c.user_id=$1"}
	add := func(format string, value any) {
		args = append(args, value)
		where = append(where, fmt.Sprintf(format, len(args)))
	}
	switch c.Query("scope") {
	case "trash":
		where = append(where, trashedCollection)
	case "unclassified":
		where = append(where, "c.deleted_at IS NULL", unclassifiedCollection)
	default:
		where = append(where, "c.deleted_at IS NULL")
	}
	if project := c.Query("project_id"); project != "" {
		add(`EXISTS(SELECT 1 FROM collection_projects cp WHERE cp.user_id=c.user_id AND cp.collection_id=c.id AND cp.project_id=$%d::uuid AND cp.decision IN ('manual','confirmed','auto'))`, project)
	}
	if tagID := c.Query("tag_id"); tagID != "" {
		add(`EXISTS (SELECT FROM collection_tags ct WHERE (ct.user_id,ct.collection_id)=(c.user_id,c.id)
			AND ct.tag_id=$%d::uuid AND ct.decision<>'rejected')`, tagID)
	}
	if c.Query("type") == "image" {
		where = append(where, "EXISTS (SELECT 1 FROM attachments a WHERE (a.user_id,a.collection_id)=(c.user_id,c.id) AND a.removed_at IS NULL)")
	}
	if c.Query("type") == "text" {
		where = append(where, "btrim(c.plain_text)<>''")
	}
	if c.Query("type") == "url" {
		where = append(where, "c.original_url<>''")
	}
	if read := c.Query("read"); read != "" {
		if read == "true" {
			where = append(where, "c.read_at IS NOT NULL")
		} else {
			where = append(where, "c.read_at IS NULL")
		}
	}
	from, to := c.Query("created_from"), c.Query("created_to")
	fromTime, _ := time.Parse(time.RFC3339Nano, from) // validateQuery has validated the supplied bounds.
	toTime, _ := time.Parse(time.RFC3339Nano, to)
	if from != "" && to != "" && fromTime.After(toTime) {
		return nil, nil, problem(400, "invalid_request", "创建时间起点不得晚于终点。")
	}
	if from != "" {
		add("c.created_at >= $%d::timestamptz", roundUpToMicrosecond(fromTime))
	}
	if to != "" {
		add("c.created_at < $%d::timestamptz", roundUpToMicrosecond(toTime))
	}

	projection, source := collectionJSON, " FROM collections c "
	relevance := len(terms) != 0 && c.Query("sort") == "relevance"
	order := "c.created_at DESC,c.id DESC"
	if len(terms) > 0 {
		projection += `||jsonb_build_object('url_search_text',page.source_text,'image_search_text',images.image_text,'image_search_description',notes.description)`
		source += `LEFT JOIN LATERAL (
			 SELECT concat_ws(E'\n',e.source_title,e.evidence_meta->>'site_name',e.evidence_meta->>'summary',e.text) AS source_text
			 FROM extractions e
			 WHERE (e.user_id,e.collection_id,e.content_version,e.source_id)=(c.user_id,c.id,c.content_version,c.original_url)
			   AND e.source_kind='url' AND e.extractor_version='` + urlExtractorVersion + `' AND e.status='succeeded'
			   AND c.deleted_at IS NULL
			) page ON true LEFT JOIN LATERAL (
			 SELECT string_agg(e.text,E'\n' ORDER BY a.position) AS image_text
			 FROM attachments a JOIN current_image_extractions e ON (e.user_id,e.collection_id,e.attachment_id)=(a.user_id,a.collection_id,a.id)
			 WHERE (a.user_id,a.collection_id)=(c.user_id,c.id) AND a.removed_at IS NULL AND c.deleted_at IS NULL
			   AND e.extractor_version IN ('` + imageExtractorVersion + `','` + legacyImageRecoveryExtractorVersion + `','` + imageRecoveryExtractorVersion + `') AND e.status IN ('succeeded','partial')
			) images ON true LEFT JOIN LATERAL (
			 SELECT string_agg(n.text,E'\n' ORDER BY a.position) AS description
			 FROM collection_image_notes n JOIN attachments a ON (a.user_id,a.collection_id,a.id)=(n.user_id,n.collection_id,n.attachment_id)
			 WHERE (n.user_id,n.collection_id)=(c.user_id,c.id) AND n.state<>'removed'
			   AND a.removed_at IS NULL AND c.deleted_at IS NULL
			) notes ON true `
		source += "CROSS JOIN LATERAL (SELECT " + searchDisplayTitle + " AS title) display "
		source += "CROSS JOIN LATERAL (SELECT COALESCE(" + collectionSearchPhrases + ",'[]'::jsonb) AS list) phrases "
		var scores, originalHits []string
		for _, term := range terms {
			args = append(args, term, tagKey(term))
			n := len(args) - 1
			titleHit := fmt.Sprintf("strpos(lower(display.title),$%d)>0", n)
			tagHit := fmt.Sprintf(`EXISTS(SELECT FROM collection_tags ct JOIN tags t ON (t.user_id,t.id)=(ct.user_id,ct.tag_id)
				WHERE (ct.user_id,ct.collection_id)=(c.user_id,c.id) AND ct.decision<>'rejected'
				  AND strpos(t.normalized_name,$%d)>0)`, n+1)
			originalHit := fmt.Sprintf(`(%s OR %s OR strpos(lower(c.plain_text),$%d)>0 OR strpos(lower(c.intent),$%d)>0 OR strpos(lower(c.original_url),$%d)>0 OR strpos(lower(page.source_text),$%d)>0 OR strpos(lower(images.image_text),$%d)>0 OR strpos(lower(notes.description),$%d)>0)`,
				titleHit, tagHit, n, n, n, n, n, n)
			// Every term must still match, either in an original field or in a phrase.
			where = append(where, "("+originalHit+" OR "+searchPhraseHit(n)+")")
			if relevance {
				originalHits = append(originalHits, originalHit)
				scores = append(scores, fmt.Sprintf("CASE WHEN %s THEN %d WHEN %s THEN 1 ELSE 0 END", titleHit, maxSearchTerms+1, tagHit))
			}
		}
		if relevance {
			args = append(args, strings.Join(terms, " "))
			exactScore := maxSearchTerms*(maxSearchTerms+1) + 1
			// Tier 1 holds notes whose every term matched an original field and
			// keeps the v0.17 order. Tier 0 needed a phrase for some term and
			// sorts after all of tier 1 by time alone.
			source += fmt.Sprintf(`CROSS JOIN LATERAL (SELECT CASE WHEN %s THEN 1 ELSE 0 END AS tier) tiering
				CROSS JOIN LATERAL (SELECT CASE WHEN tiering.tier=0 THEN 0 WHEN
				btrim(regexp_replace(lower(display.title),'[[:space:]]+',' ','g'))=$%d
				THEN %d ELSE %s END AS score) ranking `, strings.Join(originalHits, " AND "), len(args), exactScore, strings.Join(scores, " + "))
			projection += ",tiering.tier,ranking.score"
			order = "tiering.tier DESC,ranking.score DESC," + order
		}
	}
	if filter := c.Query("has_suggestion"); filter != "" {
		prefix := ""
		if filter == "false" {
			prefix = "NOT "
		}
		where = append(where, prefix+"EXISTS (SELECT 1 FROM organization_pending_suggestions sp WHERE (sp.user_id,sp.collection_id)=(c.user_id,c.id))")
	}
	if total != nil {
		if err := q.QueryRow(c.Request.Context(), "SELECT count(*) FROM collections c WHERE "+strings.Join(where, " AND "), args...).Scan(total); err != nil {
			return nil, nil, err
		}
	}
	if cur != nil {
		args = append(args, cur.Time, cur.ID)
		if relevance {
			// Cursors issued before tiers existed only covered original matches,
			// so a missing tier continues from tier 1.
			tier := 1
			if cur.Tier != nil {
				tier = *cur.Tier
			}
			if cur.Score == nil || *cur.Score < 0 || tier != 0 && tier != 1 {
				return nil, nil, problem(400, "invalid_cursor", "分页游标无效或已过期，请重新加载。")
			}
			args = append(args, *cur.Score, tier)
			where = append(where, fmt.Sprintf("(tiering.tier,ranking.score,c.created_at,c.id)<($%d::integer,$%d::integer,$%d::timestamptz,$%d::uuid)", len(args), len(args)-1, len(args)-3, len(args)-2))
		} else {
			where = append(where, fmt.Sprintf("(c.created_at,c.id)<($%d::timestamptz,$%d::uuid)", len(args)-1, len(args)))
		}
	}
	args = append(args, limit+1)
	query := "SELECT " + projection + source + "WHERE " + strings.Join(where, " AND ") + " ORDER BY " + order + fmt.Sprintf(" LIMIT $%d", len(args))
	rows, err := q.Query(c.Request.Context(), query, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	items := []collectionRow{}
	type rank struct{ tier, score int }
	ranks := make([]rank, 0, limit+1)
	for rows.Next() {
		var fields []any
		var r rank
		if relevance {
			fields = []any{&r.tier, &r.score}
		}
		row, e := scanCollection(rows, fields...)
		if e != nil {
			return nil, nil, e
		}
		items = append(items, s.collectionView(row))
		if relevance {
			ranks = append(ranks, r)
		}
	}
	if err = rows.Err(); err != nil {
		return nil, nil, err
	}
	var next *string
	if len(items) > limit {
		items = items[:limit]
		last := items[len(items)-1]
		token := pageCursor{Time: last.CreatedAt, ID: last.Id.String()}
		if relevance {
			lastRank := ranks[len(items)-1]
			token.Tier, token.Score = &lastRank.tier, &lastRank.score
		}
		v := s.signPageCursor(c, token)
		next = &v
	}
	return items, next, nil
}

// PostgreSQL stores timestamps at microsecond precision. Rounding both
// bounds up preserves inclusive lower and exclusive upper comparisons.
func roundUpToMicrosecond(instant time.Time) time.Time {
	truncated := instant.Truncate(time.Microsecond)
	if truncated.Before(instant) {
		return truncated.Add(time.Microsecond)
	}
	return truncated
}
