package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"spark/apps/desktop/internal/api"
)

func TestMigrateV1ToV2PreservesSummaryOnlyDetailAndOutbox(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "spark-desktop.sqlite")
	stagingDir := filepath.Join(dir, "staging")
	if err := os.MkdirAll(stagingDir, 0o700); err != nil {
		t.Fatal(err)
	}
	stagedFile := filepath.Join(stagingDir, "att-1.png")
	if err := os.WriteFile(stagedFile, []byte("fake-png-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Build a realistic v1 database (without resource_version, sync_state, sync_tombstones, or staging tables).
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	v1Schema := `
	CREATE TABLE outbox_items (
		id TEXT PRIMARY KEY,
		account_id TEXT NOT NULL,
		raw_text TEXT NOT NULL,
		intent TEXT NOT NULL DEFAULT '',
		original_url TEXT NOT NULL DEFAULT '',
		manual_title TEXT NOT NULL DEFAULT '',
		project_ids_json TEXT NOT NULL DEFAULT '[]',
		tag_ids_json TEXT NOT NULL DEFAULT '[]',
		idempotency_key TEXT NOT NULL,
		frozen_request_json TEXT NOT NULL DEFAULT '',
		state TEXT NOT NULL,
		ever_sent INTEGER NOT NULL DEFAULT 0,
		first_sent_at TEXT NOT NULL DEFAULT '',
		last_attempt_at TEXT NOT NULL DEFAULT '',
		next_retry_at TEXT NOT NULL DEFAULT '',
		attempt_count INTEGER NOT NULL DEFAULT 0,
		last_error_code TEXT NOT NULL DEFAULT '',
		last_error_message TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	);
	CREATE TABLE outbox_attachments (
		id TEXT PRIMARY KEY,
		outbox_id TEXT NOT NULL,
		account_id TEXT NOT NULL,
		ord INTEGER NOT NULL,
		filename TEXT NOT NULL,
		mime_type TEXT NOT NULL,
		size_bytes INTEGER NOT NULL,
		local_path TEXT NOT NULL,
		upload_idempotency_key TEXT NOT NULL,
		upload_id TEXT NOT NULL DEFAULT '',
		stage TEXT NOT NULL DEFAULT 'pending_local',
		upload_registered_at TEXT NOT NULL DEFAULT '',
		upload_expires_at TEXT NOT NULL DEFAULT '',
		grant_url TEXT NOT NULL DEFAULT '',
		grant_method TEXT NOT NULL DEFAULT '',
		grant_headers_json TEXT NOT NULL DEFAULT '{}',
		grant_expires_at TEXT NOT NULL DEFAULT '',
		last_error TEXT NOT NULL DEFAULT ''
	);
	CREATE TABLE cached_collections (
		account_id TEXT NOT NULL,
		id TEXT NOT NULL,
		display_title TEXT NOT NULL DEFAULT '',
		plain_text TEXT NOT NULL DEFAULT '',
		intent TEXT NOT NULL DEFAULT '',
		original_url TEXT NOT NULL DEFAULT '',
		primary_type TEXT NOT NULL DEFAULT 'text',
		read_at TEXT NOT NULL DEFAULT '',
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		searchable_text TEXT NOT NULL DEFAULT '',
		summary_json TEXT NOT NULL,
		detail_json TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (account_id, id)
	);
	CREATE TABLE cached_projects (
		account_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
		description TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'active',
		collection_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT '',
		raw_json TEXT NOT NULL, PRIMARY KEY (account_id, id)
	);
	CREATE TABLE cached_tags (
		account_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
		collection_count INTEGER NOT NULL DEFAULT 0, raw_json TEXT NOT NULL,
		PRIMARY KEY (account_id, id)
	);
	CREATE TABLE local_prefs (key TEXT PRIMARY KEY, value TEXT NOT NULL);
	PRAGMA user_version = 1;`
	if _, err := rawDB.Exec(v1Schema); err != nil {
		t.Fatal(err)
	}

	// Row 1: summary-only row (detail_json == '' — the exact v1 shape for list-only rows).
	sumOnly, _ := json.Marshal(api.CollectionSummary{
		ID: "col-summary-only", DisplayTitle: "橘树同步票", PlainText: "仅摘要缓存",
		PrimaryType: "text", CreatedAt: "2026-04-01T00:00:00Z", UpdatedAt: "2026-04-01T00:00:00Z",
	})
	if _, err := rawDB.Exec(`
		INSERT INTO cached_collections (account_id, id, display_title, plain_text, primary_type, created_at, updated_at, searchable_text, summary_json, detail_json)
		VALUES ('acc-A', 'col-summary-only', '橘树同步票', '仅摘要缓存', 'text', '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z', '橘树同步票 仅摘要缓存', ?, '')`,
		string(sumOnly)); err != nil {
		t.Fatal(err)
	}

	// Row 2: detail-cached row with resource_version = 7.
	sumWithDet, _ := json.Marshal(api.CollectionSummary{
		ID: "col-with-detail", DisplayTitle: "详细笔记", PlainText: "完整正文",
		PrimaryType: "text", ResourceVersion: 7, CreatedAt: "2026-04-02T00:00:00Z", UpdatedAt: "2026-04-02T00:00:00Z",
	})
	detJSON, _ := json.Marshal(api.Collection{
		ID: "col-with-detail", DisplayTitle: "详细笔记", PlainText: "完整正文",
		PrimaryType: "text", ResourceVersion: 7, CreatedAt: "2026-04-02T00:00:00Z", UpdatedAt: "2026-04-02T00:00:00Z",
	})
	if _, err := rawDB.Exec(`
		INSERT INTO cached_collections (account_id, id, display_title, plain_text, primary_type, created_at, updated_at, searchable_text, summary_json, detail_json)
		VALUES ('acc-A', 'col-with-detail', '详细笔记', '完整正文', 'text', '2026-04-02T00:00:00Z', '2026-04-02T00:00:00Z', '详细笔记 完整正文', ?, ?)`,
		string(sumWithDet), string(detJSON)); err != nil {
		t.Fatal(err)
	}

	// Outbox draft + attachment.
	if _, err := rawDB.Exec(`
		INSERT INTO outbox_items (id, account_id, raw_text, idempotency_key, state, created_at, updated_at)
		VALUES ('draft-1', 'acc-A', '离线原稿正文', 'idem-1', 'local_saved', '2026-04-03T00:00:00Z', '2026-04-03T00:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(`
		INSERT INTO outbox_attachments (id, outbox_id, account_id, ord, filename, mime_type, size_bytes, local_path, upload_idempotency_key, stage)
		VALUES ('att-1', 'draft-1', 'acc-A', 0, 'pic.png', 'image/png', 14, ?, 'up-idem-1', 'pending_local')`,
		stagedFile); err != nil {
		t.Fatal(err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatal(err)
	}

	// First open upgrades v1 -> v2.
	origin := "https://spark.example"
	st, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatalf("upgrade v1 -> v2 failed: %v", err)
	}
	var uv int
	if err := st.db.QueryRow(`PRAGMA user_version`).Scan(&uv); err != nil || uv != 4 {
		t.Fatalf("expected user_version=4 after upgrade, got %d (err=%v)", uv, err)
	}
	var rv1, rv2 int64
	if err := st.db.QueryRow(`SELECT resource_version FROM cached_collections WHERE account_id='acc-A' AND id='col-summary-only'`).Scan(&rv1); err != nil || rv1 != 0 {
		t.Fatalf("summary-only resource_version=%d err=%v", rv1, err)
	}
	if err := st.db.QueryRow(`SELECT resource_version FROM cached_collections WHERE account_id='acc-A' AND id='col-with-detail'`).Scan(&rv2); err != nil || rv2 != 7 {
		t.Fatalf("detail-cached resource_version=%d err=%v", rv2, err)
	}
	draft, ok, err := st.GetOutboxItem("acc-A", "draft-1")
	if err != nil || !ok || draft.RawText != "离线原稿正文" || len(draft.Attachments) != 1 {
		t.Fatalf("outbox lost during upgrade: ok=%v err=%v draft=%+v", ok, err, draft)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Second open must keep user_version == 2 (never downgrade to 1) and preserve all rows.
	st2, err := OpenWithOrigin(dir, origin)
	if err != nil {
		t.Fatalf("reopen v2 failed: %v", err)
	}
	defer st2.Close()
	if err := st2.db.QueryRow(`PRAGMA user_version`).Scan(&uv); err != nil || uv != 4 {
		t.Fatalf("expected user_version=4 on reopen, got %d (err=%v)", uv, err)
	}
	items, err := st2.ListCachedCollections("acc-A", "", 50)
	if err != nil || len(items) != 2 {
		t.Fatalf("expected 2 cached collections after reopen, got %d (err=%v)", len(items), err)
	}
	if _, err := os.Stat(stagedFile); err != nil {
		t.Fatalf("staged attachment missing after upgrade reopen: %v", err)
	}
}

func TestSyncCursorOriginAccountIsolationAndTombstoneAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	now := time.Now().UTC()
	st, err := OpenWithOrigin(dir, "https://origin-a.test")
	if err != nil {
		t.Fatal(err)
	}

	// Apply upsert + delete for acc-A on origin-a.
	col := api.CollectionSummary{
		ID: "col-1", DisplayTitle: "初始标题", PlainText: "正文",
		ResourceVersion: 4, CreatedAt: now.Format(time.RFC3339), UpdatedAt: now.Format(time.RFC3339),
	}
	if _, err := st.ApplySyncChangesPage("https://origin-a.test", "acc-A", "", api.SyncChangesPage{
		Cursor:  "cur-a-1",
		Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 4, Action: "upsert", Collection: &col}},
	}, now); err != nil {
		t.Fatal(err)
	}
	// Separate origin and separate account keep isolated cursors.
	if _, err := st.ApplySyncChangesPage("https://origin-b.test", "acc-A", "", api.SyncChangesPage{
		Cursor: "cur-b-1",
	}, now); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ApplySyncChangesPage("https://origin-a.test", "acc-B", "", api.SyncChangesPage{
		Cursor: "cur-accB-1",
	}, now); err != nil {
		t.Fatal(err)
	}

	stA, _ := st.GetSyncState("https://origin-a.test", "acc-A")
	stB, _ := st.GetSyncState("https://origin-b.test", "acc-A")
	stAccB, _ := st.GetSyncState("https://origin-a.test", "acc-B")
	if stA.Cursor != "cur-a-1" || stB.Cursor != "cur-b-1" || stAccB.Cursor != "cur-accB-1" {
		t.Fatalf("cursor isolation broken: %+v %+v %+v", stA, stB, stAccB)
	}

	// Purge col-1 at version 5.
	if _, err := st.ApplySyncChangesPage("https://origin-a.test", "acc-A", "cur-a-1", api.SyncChangesPage{
		Cursor:  "cur-a-2",
		Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 5, Action: "delete"}},
	}, now); err != nil {
		t.Fatal(err)
	}
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}

	// Simulate app restart.
	st2, err := OpenWithOrigin(dir, "https://origin-a.test")
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()

	// Late normal list page (v4 or unversioned v0) MUST NOT resurrect col-1.
	r := st2.BeginCollectionRead("acc-A")
	visible, err := r.ApplyPage([]api.CollectionSummary{
		col,
		{ID: "col-1", DisplayTitle: "旧无版本", ResourceVersion: 0, CreatedAt: col.CreatedAt, UpdatedAt: col.UpdatedAt},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(visible) != 0 {
		t.Fatalf("late list resurrected purged item: %+v", visible)
	}
	// Late detail (v5 <= tombstone 5) MUST NOT resurrect col-1.
	accepted, err := r.ApplyDetail(api.Collection{ID: "col-1", DisplayTitle: "旧详情", ResourceVersion: 5})
	r.Close()
	if err != nil || accepted {
		t.Fatalf("late detail resurrected purged item: accepted=%v err=%v", accepted, err)
	}
	list, _ := st2.ListCachedCollections("acc-A", "", 50)
	if len(list) != 0 {
		t.Fatalf("purged item still present in cache: %+v", list)
	}

	// Restore with higher resource_version = 6 clears tombstone and restores item.
	restored := col
	restored.ResourceVersion = 6
	restored.DisplayTitle = "恢复后标题"
	if _, err := st2.ApplySyncChangesPage("https://origin-a.test", "acc-A", "cur-a-2", api.SyncChangesPage{
		Cursor:  "cur-a-3",
		Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 6, Action: "upsert", Collection: &restored}},
	}, now); err != nil {
		t.Fatal(err)
	}
	list, _ = st2.ListCachedCollections("acc-A", "", 50)
	if len(list) != 1 || list[0].DisplayTitle != "恢复后标题" {
		t.Fatalf("restore failed: %+v", list)
	}
}

func TestSyncUpsertInvalidatesDetailAndHydratesCatalogNames(t *testing.T) {
	st, err := OpenWithOrigin(t.TempDir(), "https://spark.test")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()

	// Seed detail at v2 under project p1, tag t1.
	r := st.BeginCollectionRead("acc-A")
	_, err = r.ApplyDetail(api.Collection{
		ID: "col-1", DisplayTitle: "旧标题", PlainText: "旧正文", ResourceVersion: 2,
		CreatedAt: now.Format(time.RFC3339), UpdatedAt: now.Format(time.RFC3339),
		Projects: []api.ProjectAssociation{{ProjectID: "p1", ProjectName: "旧项目名", Decision: "manual"}},
		Tags:     []api.TagAssociation{{TagID: "t1", TagName: "旧标签名", Decision: "manual"}},
	})
	r.Close()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok, _ := st.GetCachedCollectionDetail("acc-A", "col-1"); !ok {
		t.Fatal("expected initial detail cached")
	}

	// Apply v3 change moving col-1 to project p2 and tag t2.
	v3 := api.CollectionSummary{
		ID: "col-1", DisplayTitle: "新标题", PlainText: "新正文", ResourceVersion: 3,
		CreatedAt: now.Format(time.RFC3339), UpdatedAt: now.Add(time.Minute).Format(time.RFC3339),
		Projects: []api.ProjectAssociation{{ProjectID: "p2", ProjectName: "快照项目名", Decision: "manual"}},
		Tags:     []api.TagAssociation{{TagID: "t2", TagName: "快照标签名", Decision: "manual"}},
	}
	if _, err := st.ApplySyncChangesPage("https://spark.test", "acc-A", "", api.SyncChangesPage{
		Cursor:  "cur-1",
		Changes: []api.SyncChange{{ID: "col-1", ResourceVersion: 3, Action: "upsert", Collection: &v3}},
	}, now); err != nil {
		t.Fatal(err)
	}

	// Cached detail MUST be invalidated; offline summary fallback still works.
	if _, ok, _ := st.GetCachedCollectionDetail("acc-A", "col-1"); ok {
		t.Fatal("expected stale detail_json to be invalidated after v3 assignment/title change")
	}
	sum, ok, err := st.GetCachedCollectionSummary("acc-A", "col-1")
	if err != nil || !ok || sum.DisplayTitle != "新标题" {
		t.Fatalf("expected updated summary fallback, got ok=%v sum=%+v err=%v", ok, sum, err)
	}

	// Update catalog independently and verify list + search hydrate latest names by ID.
	if err := st.ReplaceCachedProjects("acc-A", []api.Project{{ID: "p2", Name: "最新目录项目名", State: "active"}}); err != nil {
		t.Fatal(err)
	}
	if err := st.ReplaceCachedTags("acc-A", []api.Tag{{ID: "t2", Name: "最新目录标签名"}}); err != nil {
		t.Fatal(err)
	}

	if oldList, _ := st.ListCachedCollectionsFiltered("acc-A", api.CollectionFilter{ProjectID: "p1"}, 50); len(oldList) != 0 {
		t.Fatalf("item still matched old project p1: %+v", oldList)
	}
	filtered, err := st.ListCachedCollectionsFiltered("acc-A", api.CollectionFilter{ProjectID: "p2", TagID: "t2"}, 50)
	if err != nil || len(filtered) != 1 {
		t.Fatalf("expected item under p2+t2, got %+v err=%v", filtered, err)
	}
	if filtered[0].Projects[0].ProjectName != "最新目录项目名" || filtered[0].Tags[0].TagName != "最新目录标签名" {
		t.Fatalf("catalog name hydration failed: projects=%+v tags=%+v", filtered[0].Projects, filtered[0].Tags)
	}
	hits, err := st.SearchLocal("acc-A", "最新目录项目名", 20)
	if err != nil || len(hits) != 1 || hits[0].Projects[0].ProjectName != "最新目录项目名" {
		t.Fatalf("local search did not hydrate latest catalog name: hits=%+v err=%v", hits, err)
	}
}

func TestStagedRebuildPreservesMatchingDetailAndGuardsForegroundWrites(t *testing.T) {
	st, err := OpenWithOrigin(t.TempDir(), "https://spark.test")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	// Seed existing cache with A@v2 (has detail), B@v3 (has detail), C@v1 (deleted on server).
	seed := st.BeginCollectionRead("acc-A")
	_, _ = seed.ApplyDetail(api.Collection{ID: "A", DisplayTitle: "A", PlainText: "A正文详情", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts})
	_, _ = seed.ApplyDetail(api.Collection{ID: "B", DisplayTitle: "B旧", PlainText: "B旧正文", ResourceVersion: 3, CreatedAt: ts, UpdatedAt: ts})
	_, _ = seed.ApplyDetail(api.Collection{ID: "C", DisplayTitle: "C将删", PlainText: "C正文", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts})
	seed.Close()

	// Start a slow pre-rebuild read before committing rebuild.
	slowRead := st.BeginCollectionRead("acc-A")
	defer slowRead.Close()

	fgGen, err := st.BeginSyncRebuild("https://spark.test", "acc-A")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.StageRebuildCollectionsPage("https://spark.test", "acc-A", []api.CollectionSummary{
		{ID: "A", DisplayTitle: "A", PlainText: "A摘要", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts},
		{ID: "B", DisplayTitle: "B新", PlainText: "B新摘要", ResourceVersion: 4, CreatedAt: ts, UpdatedAt: now.Add(time.Minute).Format(time.RFC3339)},
		{ID: "C", DisplayTitle: "C将删", PlainText: "C摘要", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts},
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.StageRebuildChangesPage("https://spark.test", "acc-A", []api.SyncChange{
		{ID: "C", ResourceVersion: 2, Action: "delete"},
	}, now); err != nil {
		t.Fatal(err)
	}
	if err := st.CommitSyncRebuild("https://spark.test", "acc-A", "cur-rebuilt", fgGen, now); err != nil {
		t.Fatal(err)
	}

	// A kept its detail_json; B cleared detail_json (version 3 -> 4); C removed.
	detA, okA, _ := st.GetCachedCollectionDetail("acc-A", "A")
	if !okA || detA.PlainText != "A正文详情" {
		t.Fatalf("expected A detail preserved in SQLite swap, got ok=%v det=%+v", okA, detA)
	}
	if _, okB, _ := st.GetCachedCollectionDetail("acc-A", "B"); okB {
		t.Fatal("expected B stale detail cleared after version bump")
	}
	if _, okC, _ := st.GetCachedCollectionSummary("acc-A", "C"); okC {
		t.Fatal("expected C removed after staged rebuild")
	}
	// Staging tables must be cleaned up.
	var stagedCount int
	if err := st.db.QueryRow(`SELECT COUNT(*) FROM sync_rebuild_collections`).Scan(&stagedCount); err != nil || stagedCount != 0 {
		t.Fatalf("staging table not cleaned after commit: count=%d err=%v", stagedCount, err)
	}

	// Pre-rebuild slowRead returning C@v1 MUST be fenced and cannot resurrect C.
	if accepted, err := slowRead.ApplyDetail(api.Collection{ID: "C", DisplayTitle: "C迟到", ResourceVersion: 1, CreatedAt: ts, UpdatedAt: ts}); err != nil || accepted {
		t.Fatalf("pre-rebuild slowRead resurrected C: accepted=%v err=%v", accepted, err)
	}

	// Verify foreground write during rebuild causes CommitSyncRebuild to return ErrRebuildStale.
	fgGen2, err := st.BeginSyncRebuild("https://spark.test", "acc-A")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.StageRebuildCollectionsPage("https://spark.test", "acc-A", []api.CollectionSummary{
		{ID: "A", DisplayTitle: "A旧快照", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts},
	}); err != nil {
		t.Fatal(err)
	}
	// Foreground read writes A@v5 before CommitSyncRebuild.
	fgRead := st.BeginCollectionRead("acc-A")
	_, err = fgRead.ApplyDetail(api.Collection{ID: "A", DisplayTitle: "A前台新版", ResourceVersion: 5, CreatedAt: ts, UpdatedAt: now.Add(2 * time.Minute).Format(time.RFC3339)})
	fgRead.Close()
	if err != nil {
		t.Fatal(err)
	}
	err = st.CommitSyncRebuild("https://spark.test", "acc-A", "cur-stale", fgGen2, now)
	if !errors.Is(err, ErrRebuildStale) {
		t.Fatalf("expected ErrRebuildStale on concurrent foreground write, got %v", err)
	}
	st.AbortSyncRebuild("https://spark.test", "acc-A")
	// Foreground A@v5 must remain intact.
	detA2, okA2, _ := st.GetCachedCollectionDetail("acc-A", "A")
	if !okA2 || detA2.ResourceVersion != 5 || detA2.DisplayTitle != "A前台新版" {
		t.Fatalf("foreground write clobbered: ok=%v det=%+v", okA2, detA2)
	}
}

func TestLongNoteSummaryPreservesOfflineDetailAndTailSearch(t *testing.T) {
	st, err := OpenWithOrigin(t.TempDir(), "https://spark.test")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UTC()
	ts := now.Format(time.RFC3339)

	// Build a long note (>200 chars) whose tail contains a distinct keyword beyond 200 chars.
	prefix := "这是一段超过两百字的长灵感笔记用于测试增量同步摘要截断不会覆盖离线全文与尾部可检索内容"
	for len([]rune(prefix)) < 210 {
		prefix += "继续补充正文内容确保超过两百字符阈值"
	}
	tailToken := "尾部专属检索词9981"
	fullText := prefix + " " + tailToken
	excerpt200 := string([]rune(fullText)[:200])

	r := st.BeginCollectionRead("acc-A")
	_, err = r.ApplyDetail(api.Collection{
		ID: "long-1", DisplayTitle: "长笔记", PlainText: fullText,
		PrimaryType: "text", ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts,
	})
	r.Close()
	if err != nil {
		t.Fatal(err)
	}

	// Incremental sync arrives with same resource_version=2 & updated_at, truncated 200-char excerpt + content_types.
	shortSummary := api.CollectionSummary{
		ID: "long-1", DisplayTitle: "长笔记", PlainText: excerpt200,
		PrimaryType: "text", ContentTypes: []string{"text"},
		ResourceVersion: 2, CreatedAt: ts, UpdatedAt: ts,
	}
	if _, err := st.ApplySyncChangesPage("https://spark.test", "acc-A", "", api.SyncChangesPage{
		Cursor:  "cur-long-1",
		Changes: []api.SyncChange{{ID: "long-1", ResourceVersion: 2, Action: "upsert", Collection: &shortSummary}},
	}, now); err != nil {
		t.Fatal(err)
	}

	det, ok, err := st.GetCachedCollectionDetail("acc-A", "long-1")
	if err != nil || !ok || det.PlainText != fullText {
		t.Fatalf("upsertSummary wiped offline detail for same-version long note: ok=%v err=%v len=%d", ok, err, len(det.PlainText))
	}
	hits, err := st.SearchLocal("acc-A", tailToken, 10)
	if err != nil || len(hits) != 1 || hits[0].ID != "long-1" {
		t.Fatalf("tail (>200 chars) search lost after upsertSummary: hits=%+v err=%v", hits, err)
	}

	// Same check across full staged rebuild (CommitSyncRebuild).
	fgGen, err := st.BeginSyncRebuild("https://spark.test", "acc-A")
	if err != nil {
		t.Fatal(err)
	}
	if err := st.StageRebuildCollectionsPage("https://spark.test", "acc-A", []api.CollectionSummary{shortSummary}); err != nil {
		t.Fatal(err)
	}
	if err := st.CommitSyncRebuild("https://spark.test", "acc-A", "cur-long-rebuilt", fgGen, now); err != nil {
		t.Fatal(err)
	}
	det2, ok2, err := st.GetCachedCollectionDetail("acc-A", "long-1")
	if err != nil || !ok2 || det2.PlainText != fullText {
		t.Fatalf("CommitSyncRebuild wiped offline detail for same-version long note: ok=%v err=%v", ok2, err)
	}
	hits2, err := st.SearchLocal("acc-A", tailToken, 10)
	if err != nil || len(hits2) != 1 || hits2[0].ID != "long-1" {
		t.Fatalf("tail (>200 chars) search lost after CommitSyncRebuild: hits=%+v err=%v", hits2, err)
	}
}
