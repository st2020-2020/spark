package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"spark/apps/desktop/internal/api"
)

// SyncState stores the incremental sync cursor scoped by (origin, account_id).
type SyncState struct {
	Origin      string
	AccountID   string
	Cursor      string
	Initialized bool
	UpdatedAt   string
}

// CollectionRead tracks a remote response from before the HTTP request until
// its cache transaction finishes. No HTTP call holds the store mutex.
type CollectionRead struct {
	store   *Store
	account string
	seq     uint64
	deleted map[string]uint64
	written map[string]uint64
}

func (s *Store) BeginCollectionRead(account string) *CollectionRead {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	s.cacheSequence++
	r := &CollectionRead{store: s, account: account, seq: s.cacheSequence}
	s.activeReads[r] = struct{}{}
	return r
}

func (r *CollectionRead) Close() {
	r.store.cacheMu.Lock()
	defer r.store.cacheMu.Unlock()
	delete(r.store.activeReads, r)
}

// Only requests already in flight need the deletion fence. A later read can
// see a restored collection immediately, even while an older read is pending.
func (s *Store) recordDeletionLocked(account, id string, exclude *CollectionRead) {
	s.cacheSequence++
	for pending := range s.activeReads {
		if pending.account != account || pending == exclude {
			continue
		}
		if pending.deleted == nil {
			pending.deleted = make(map[string]uint64)
		}
		pending.deleted[id] = s.cacheSequence
	}
}

// recordWriteLocked fences older in-flight 404/delete reads from evicting a
// newer live version (e.g., after restore). Never fences the caller's own read.
func (s *Store) recordWriteLocked(account, id string, exclude *CollectionRead) {
	s.cacheSequence++
	for pending := range s.activeReads {
		if pending.account != account || pending == exclude {
			continue
		}
		if pending.written == nil {
			pending.written = make(map[string]uint64)
		}
		pending.written[id] = s.cacheSequence
	}
}

func (r *CollectionRead) ApplyPage(items []api.CollectionSummary) ([]api.CollectionSummary, error) {
	r.store.cacheMu.Lock()
	defer r.store.cacheMu.Unlock()
	if r.seq < r.store.rebuildSeq[r.account] {
		return []api.CollectionSummary{}, nil
	}
	accepted := make([]api.CollectionSummary, 0, len(items))
	for _, item := range items {
		if r.seq >= r.deleted[item.ID] {
			accepted = append(accepted, item)
		}
	}
	origin := r.store.resolveOrigin("")
	visible, deletedIDs, writtenIDs, mutated, err := r.store.applyPageLocked(origin, r.account, accepted, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	for _, id := range deletedIDs {
		r.store.recordDeletionLocked(r.account, id, r)
	}
	for _, id := range writtenIDs {
		r.store.recordWriteLocked(r.account, id, r)
	}
	if mutated || len(deletedIDs) > 0 {
		r.store.foregroundGen[r.account]++
	}
	return visible, nil
}

func (r *CollectionRead) ApplyDetail(c api.Collection) (bool, error) {
	if c.DeletedAt != nil {
		_, err := r.DeleteVersion(c.ID, c.ResourceVersion)
		return false, err
	}
	r.store.cacheMu.Lock()
	defer r.store.cacheMu.Unlock()
	if r.seq < r.store.rebuildSeq[r.account] || r.seq < r.deleted[c.ID] {
		return false, nil
	}
	origin := r.store.resolveOrigin("")
	accepted, err := r.store.upsertCachedCollectionDetailLocked(origin, r.account, c)
	if err != nil {
		return false, err
	}
	if accepted {
		r.store.recordWriteLocked(r.account, c.ID, r)
		r.store.foregroundGen[r.account]++
	}
	return accepted, nil
}

func (r *CollectionRead) Delete(id string) (bool, error) {
	return r.DeleteVersion(id, 0)
}

// DeleteVersion removes id from the cache and records a deletion fence for any older
// in-flight reads (including incremental sync reads). When deletedVersion > 0 (e.g., from
// a detail payload with deleted_at), sync_tombstones records that authoritative version;
// when deletedVersion == 0 (e.g., 404), the versionless in-flight fence prevents older
// concurrent responses carrying an intermediate version from resurrecting the item.
func (r *CollectionRead) DeleteVersion(id string, deletedVersion int64) (bool, error) {
	r.store.cacheMu.Lock()
	defer r.store.cacheMu.Unlock()
	if r.seq < r.store.rebuildSeq[r.account] {
		return false, nil
	}
	// Versionless deletes (HTTP 404) rely on the in-flight fence so a slow 404 cannot
	// evict a concurrent restore. Positive server versions arbitrate directly against
	// persisted active/tombstone versions within the same rebuild generation (v3 delete
	// removes v2 while active v4 is preserved).
	if deletedVersion <= 0 && (r.seq < r.deleted[id] || r.seq < r.written[id]) {
		return false, nil
	}
	origin := r.store.resolveOrigin("")
	removed, applied, err := r.store.deleteCachedCollectionLocked(origin, r.account, id, deletedVersion, time.Now().UTC())
	if err != nil {
		return false, err
	}
	if applied {
		r.store.recordDeletionLocked(r.account, id, r)
		r.store.foregroundGen[r.account]++
	}
	return removed, nil
}

// GetSyncState returns the persisted incremental sync cursor for (origin, accountID).
func (s *Store) GetSyncState(origin, accountID string) (SyncState, error) {
	origin = s.resolveOrigin(origin)
	st := SyncState{Origin: origin, AccountID: accountID}
	if accountID == "" {
		return st, nil
	}
	var initInt int
	err := s.db.QueryRow(`
		SELECT cursor, initialized, updated_at
		FROM sync_state
		WHERE origin=? AND account_id=?`, origin, accountID).Scan(&st.Cursor, &initInt, &st.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return st, nil
	}
	if err != nil {
		return SyncState{}, err
	}
	st.Initialized = initInt != 0
	return st, nil
}

// ResetSyncState clears the cursor for (origin, accountID) without touching cached_collections or outbox.
func (s *Store) ResetSyncState(origin, accountID string) error {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, err := s.db.Exec(`DELETE FROM sync_state WHERE origin=? AND account_id=?`, origin, accountID)
	return err
}

// ErrSyncCursorConflict indicates the stored cursor changed concurrently while fetching a delta page.
var ErrSyncCursorConflict = errors.New("sync cursor changed concurrently")

// ErrSyncForegroundConflict indicates a foreground delete/404 or write landed after this
// incremental GET /sync/changes request began, so committing the page could resurrect a
// deleted collection or clobber a newer foreground state. The caller must not advance the
// cursor and should re-read from the previous cursor.
var ErrSyncForegroundConflict = errors.New("sync page conflicted with foreground read or delete")

// ApplySyncChangesPage applies one GET /api/v1/sync/changes page and advances the
// account cursor inside a single SQLite transaction.
func (s *Store) ApplySyncChangesPage(
	origin, accountID, expectedCursor string,
	page api.SyncChangesPage,
	now time.Time,
) (bool, error) {
	return s.ApplySyncChangesPageWithRead(origin, accountID, expectedCursor, nil, page, now)
}

// ApplySyncChangesPageWithRead applies one GET /api/v1/sync/changes page guarded by a
// CollectionRead started before the HTTP request was issued.
func (s *Store) ApplySyncChangesPageWithRead(
	origin, accountID, expectedCursor string,
	read *CollectionRead,
	page api.SyncChangesPage,
	now time.Time,
) (bool, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return false, nil
	}
	if page.Cursor == "" {
		return false, errors.New("sync changes page missing cursor")
	}

	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	if read != nil {
		if read.seq < s.rebuildSeq[accountID] {
			return false, ErrSyncForegroundConflict
		}
		for _, ch := range page.Changes {
			id := ch.ID
			if id == "" && ch.Collection != nil {
				id = ch.Collection.ID
			}
			if id == "" {
				continue
			}
			isDelete := ch.Action == "delete" || (ch.Action == "upsert" && ch.Collection != nil && ch.Collection.DeletedAt != nil)
			if isDelete {
				if read.seq < read.written[id] {
					return false, ErrSyncForegroundConflict
				}
			} else if ch.Action == "upsert" {
				if read.seq < read.deleted[id] {
					return false, ErrSyncForegroundConflict
				}
			}
		}
	}

	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	if expectedCursor != "" {
		var cur string
		var initInt int
		err := tx.QueryRow(`SELECT cursor, initialized FROM sync_state WHERE origin=? AND account_id=?`, origin, accountID).Scan(&cur, &initInt)
		if err != nil || initInt == 0 || cur != expectedCursor {
			return false, ErrSyncCursorConflict
		}
	}

	var changed bool
	var deletedIDs []string
	var writtenIDs []string
	nowStr := now.UTC().Format(time.RFC3339Nano)

	for _, ch := range page.Changes {
		switch ch.Action {
		case "delete":
			if ch.ID == "" {
				return false, errors.New("sync delete change missing id")
			}
			delChanged, delApplied, err := deleteCachedCollectionTx(tx, origin, accountID, ch.ID, ch.ResourceVersion, nowStr)
			if err != nil {
				return false, err
			}
			if delChanged {
				changed = true
			}
			if delApplied {
				deletedIDs = append(deletedIDs, ch.ID)
			}
		case "upsert":
			if ch.Collection == nil {
				return false, fmt.Errorf("sync upsert change %s missing collection", ch.ID)
			}
			item := *ch.Collection
			if item.ID == "" {
				item.ID = ch.ID
			}
			if item.ID == "" || (ch.ID != "" && item.ID != ch.ID) {
				return false, fmt.Errorf("sync upsert id mismatch: change=%q collection=%q", ch.ID, item.ID)
			}
			if item.ResourceVersion == 0 && ch.ResourceVersion > 0 {
				item.ResourceVersion = ch.ResourceVersion
			}
			if ch.ResourceVersion > 0 && item.ResourceVersion != ch.ResourceVersion {
				return false, fmt.Errorf("sync upsert version mismatch for %s: change=%d collection=%d", item.ID, ch.ResourceVersion, item.ResourceVersion)
			}
			if item.DeletedAt != nil {
				delChanged, delApplied, err := deleteCachedCollectionTx(tx, origin, accountID, item.ID, item.ResourceVersion, nowStr)
				if err != nil {
					return false, err
				}
				if delChanged {
					changed = true
				}
				if delApplied {
					deletedIDs = append(deletedIDs, item.ID)
				}
				continue
			}
			upChanged, accepted, err := upsertSummaryTx(tx, origin, accountID, item)
			if err != nil {
				return false, err
			}
			if upChanged {
				changed = true
			}
			if accepted {
				writtenIDs = append(writtenIDs, item.ID)
			}
		default:
			return false, fmt.Errorf("unknown sync change action %q", ch.Action)
		}
	}

	if _, err := tx.Exec(`
		INSERT INTO sync_state (origin, account_id, cursor, initialized, updated_at)
		VALUES (?, ?, ?, 1, ?)
		ON CONFLICT(origin, account_id) DO UPDATE SET
			cursor=excluded.cursor,
			initialized=1,
			updated_at=excluded.updated_at`,
		origin, accountID, page.Cursor, nowStr); err != nil {
		return false, err
	}

	if err := tx.Commit(); err != nil {
		return false, err
	}
	for _, id := range deletedIDs {
		s.recordDeletionLocked(accountID, id, read)
	}
	for _, id := range writtenIDs {
		s.recordWriteLocked(accountID, id, read)
	}
	return changed, nil
}

// ErrRebuildStale indicates a foreground cache write or confirmed delete landed while
// a full sync rebuild was in progress, so committing the staged snapshot would risk
// clobbering newer foreground state or resurrecting a deleted collection.
var ErrRebuildStale = errors.New("sync rebuild superseded by foreground write")

// BeginSyncRebuild clears any leftover staging rows for (origin, accountID) and captures
// the current foreground write generation for CommitSyncRebuild.
func (s *Store) BeginSyncRebuild(origin, accountID string) (uint64, error) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return 0, nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM sync_rebuild_collections WHERE origin=? AND account_id=?`, origin, accountID); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(`DELETE FROM sync_rebuild_tombstones WHERE origin=? AND account_id=?`, origin, accountID); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return s.foregroundGen[accountID], nil
}

// StageRebuildCollectionsPage writes one page of active collection summaries directly into
// SQLite staging tables so full rebuilds never buffer the whole library in Go memory.
func (s *Store) StageRebuildCollectionsPage(origin, accountID string, items []api.CollectionSummary) error {
	origin = s.resolveOrigin(origin)
	if accountID == "" || len(items) == 0 {
		return nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	stmt, err := tx.Prepare(`
		INSERT INTO sync_rebuild_collections (
			origin, account_id, id, display_title, plain_text, intent, original_url,
			primary_type, read_at, created_at, updated_at, resource_version,
			searchable_text, summary_json, detail_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
		ON CONFLICT(origin, account_id, id) DO UPDATE SET
			display_title=excluded.display_title,
			plain_text=excluded.plain_text,
			intent=excluded.intent,
			original_url=excluded.original_url,
			primary_type=excluded.primary_type,
			read_at=excluded.read_at,
			created_at=excluded.created_at,
			updated_at=excluded.updated_at,
			resource_version=excluded.resource_version,
			searchable_text=excluded.searchable_text,
			summary_json=excluded.summary_json
		WHERE excluded.resource_version >= sync_rebuild_collections.resource_version`)
	if err != nil {
		return err
	}
	defer stmt.Close()

	for _, item := range items {
		if item.ID == "" || item.DeletedAt != nil {
			continue
		}
		item = normalizeSummary(item)
		rawBytes, err := json.Marshal(item)
		if err != nil {
			return err
		}
		readAt := ""
		if item.ReadAt != nil {
			readAt = *item.ReadAt
		}
		if _, err := stmt.Exec(
			origin, accountID, item.ID, item.DisplayTitle, item.PlainText, item.Intent, item.OriginalURL,
			item.PrimaryType, readAt, item.CreatedAt, item.UpdatedAt, item.ResourceVersion,
			buildSearchableSummary(item), string(rawBytes),
		); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// StageRebuildChangesPage applies one catch-up GET /api/v1/sync/changes page onto the
// SQLite rebuild staging tables without touching cached_collections or outbox_items.
func (s *Store) StageRebuildChangesPage(origin, accountID string, changes []api.SyncChange, now time.Time) error {
	origin = s.resolveOrigin(origin)
	if accountID == "" || len(changes) == 0 {
		return nil
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	nowStr := now.UTC().Format(time.RFC3339Nano)
	for _, ch := range changes {
		switch ch.Action {
		case "delete":
			if ch.ID == "" {
				return errors.New("sync rebuild delete change missing id")
			}
			if err := stageRebuildDeleteTx(tx, origin, accountID, ch.ID, ch.ResourceVersion, nowStr); err != nil {
				return err
			}
		case "upsert":
			if ch.Collection == nil {
				return fmt.Errorf("sync rebuild upsert change %s missing collection", ch.ID)
			}
			item := *ch.Collection
			if item.ID == "" {
				item.ID = ch.ID
			}
			if item.ID == "" || (ch.ID != "" && item.ID != ch.ID) {
				return fmt.Errorf("sync rebuild upsert id mismatch: change=%q collection=%q", ch.ID, item.ID)
			}
			if item.ResourceVersion == 0 && ch.ResourceVersion > 0 {
				item.ResourceVersion = ch.ResourceVersion
			}
			if ch.ResourceVersion > 0 && item.ResourceVersion != ch.ResourceVersion {
				return fmt.Errorf("sync rebuild upsert version mismatch for %s: change=%d collection=%d", item.ID, ch.ResourceVersion, item.ResourceVersion)
			}
			if item.DeletedAt != nil {
				if err := stageRebuildDeleteTx(tx, origin, accountID, item.ID, item.ResourceVersion, nowStr); err != nil {
					return err
				}
				continue
			}
			if err := stageRebuildUpsertTx(tx, origin, accountID, item); err != nil {
				return err
			}
		default:
			return fmt.Errorf("unknown sync rebuild change action %q", ch.Action)
		}
	}
	return tx.Commit()
}

func stageRebuildDeleteTx(tx *sql.Tx, origin, accountID, id string, deletedVersion int64, nowStr string) error {
	var existingResVer int64
	err := tx.QueryRow(`SELECT resource_version FROM sync_rebuild_collections WHERE origin=? AND account_id=? AND id=?`, origin, accountID, id).Scan(&existingResVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil && deletedVersion > 0 && existingResVer > deletedVersion {
		return nil
	}
	tombVer := deletedVersion
	if tombVer == 0 && existingResVer > 0 {
		tombVer = existingResVer
	}
	if _, err := tx.Exec(`DELETE FROM sync_rebuild_collections WHERE origin=? AND account_id=? AND id=?`, origin, accountID, id); err != nil {
		return err
	}
	if tombVer > 0 {
		if _, err := tx.Exec(`
			INSERT INTO sync_rebuild_tombstones (origin, account_id, id, deleted_version, deleted_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(origin, account_id, id) DO UPDATE SET
				deleted_version=MAX(sync_rebuild_tombstones.deleted_version, excluded.deleted_version),
				deleted_at=excluded.deleted_at`,
			origin, accountID, id, tombVer, nowStr); err != nil {
			return err
		}
	}
	return nil
}

func stageRebuildUpsertTx(tx *sql.Tx, origin, accountID string, item api.CollectionSummary) error {
	item = normalizeSummary(item)
	var tombVer int64
	err := tx.QueryRow(`SELECT deleted_version FROM sync_rebuild_tombstones WHERE origin=? AND account_id=? AND id=?`, origin, accountID, item.ID).Scan(&tombVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil {
		if tombVer > 0 && (item.ResourceVersion == 0 || item.ResourceVersion <= tombVer) {
			return nil
		}
		if _, err := tx.Exec(`DELETE FROM sync_rebuild_tombstones WHERE origin=? AND account_id=? AND id=?`, origin, accountID, item.ID); err != nil {
			return err
		}
	}

	var existingResVer int64
	err = tx.QueryRow(`SELECT resource_version FROM sync_rebuild_collections WHERE origin=? AND account_id=? AND id=?`, origin, accountID, item.ID).Scan(&existingResVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err == nil && existingResVer > item.ResourceVersion {
		return nil
	}

	rawBytes, err := json.Marshal(item)
	if err != nil {
		return err
	}
	readAt := ""
	if item.ReadAt != nil {
		readAt = *item.ReadAt
	}
	_, err = tx.Exec(`
		INSERT INTO sync_rebuild_collections (
			origin, account_id, id, display_title, plain_text, intent, original_url,
			primary_type, read_at, created_at, updated_at, resource_version,
			searchable_text, summary_json, detail_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
		ON CONFLICT(origin, account_id, id) DO UPDATE SET
			display_title=excluded.display_title,
			plain_text=excluded.plain_text,
			intent=excluded.intent,
			original_url=excluded.original_url,
			primary_type=excluded.primary_type,
			read_at=excluded.read_at,
			created_at=excluded.created_at,
			updated_at=excluded.updated_at,
			resource_version=excluded.resource_version,
			searchable_text=excluded.searchable_text,
			summary_json=excluded.summary_json`,
		origin, accountID, item.ID, item.DisplayTitle, item.PlainText, item.Intent, item.OriginalURL,
		item.PrimaryType, readAt, item.CreatedAt, item.UpdatedAt, item.ResourceVersion,
		buildSearchableSummary(item), string(rawBytes))
	return err
}

// AbortSyncRebuild cleans up staging rows after a failed or cancelled rebuild without
// touching cached_collections, sync_state, sync_tombstones, or outbox_items.
func (s *Store) AbortSyncRebuild(origin, accountID string) {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return
	}
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	_, _ = s.db.Exec(`DELETE FROM sync_rebuild_collections WHERE origin=? AND account_id=?`, origin, accountID)
	_, _ = s.db.Exec(`DELETE FROM sync_rebuild_tombstones WHERE origin=? AND account_id=?`, origin, accountID)
}

// CommitSyncRebuild atomically swaps staged rebuild rows into cached_collections,
// sync_tombstones, and sync_state entirely inside SQLite (preserving matching detail_json
// without loading history into Go memory). Fails with ErrRebuildStale if any foreground
// write or confirmed delete occurred for accountID since BeginSyncRebuild.
func (s *Store) CommitSyncRebuild(
	origin, accountID, finalCursor string,
	expectedFgGen uint64,
	now time.Time,
) error {
	origin = s.resolveOrigin(origin)
	if accountID == "" {
		return nil
	}
	if finalCursor == "" {
		return errors.New("rebuild missing final cursor")
	}

	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()

	if s.foregroundGen[accountID] != expectedFgGen {
		return ErrRebuildStale
	}

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// Preserve cached full detail and full-text searchable_text directly in SQLite when
	// resource_version and updated_at still match (never loading detail_json into Go).
	if _, err := tx.Exec(`
		UPDATE sync_rebuild_collections
		SET
			detail_json = (
				SELECT c.detail_json
				FROM cached_collections c
				WHERE c.account_id = sync_rebuild_collections.account_id
				  AND c.id = sync_rebuild_collections.id
			),
			searchable_text = COALESCE(NULLIF((
				SELECT c.searchable_text
				FROM cached_collections c
				WHERE c.account_id = sync_rebuild_collections.account_id
				  AND c.id = sync_rebuild_collections.id
			), ''), sync_rebuild_collections.searchable_text)
		WHERE origin = ? AND account_id = ?
		  AND EXISTS (
			  SELECT 1
			  FROM cached_collections c
			  WHERE c.account_id = sync_rebuild_collections.account_id
			    AND c.id = sync_rebuild_collections.id
			    AND c.detail_json != ''
			    AND c.updated_at = sync_rebuild_collections.updated_at
			    AND (
					(sync_rebuild_collections.resource_version > 0 AND c.resource_version = sync_rebuild_collections.resource_version)
					OR (sync_rebuild_collections.resource_version = 0 AND c.resource_version = 0 AND c.summary_json = sync_rebuild_collections.summary_json)
			    )
		  )`, origin, accountID); err != nil {
		return err
	}

	if _, err := tx.Exec(`DELETE FROM cached_collections WHERE account_id=?`, accountID); err != nil {
		return err
	}
	if _, err := tx.Exec(`
		INSERT INTO cached_collections (
			account_id, id, display_title, plain_text, intent, original_url,
			primary_type, read_at, created_at, updated_at, resource_version,
			searchable_text, summary_json, detail_json
		)
		SELECT
			account_id, id, display_title, plain_text, intent, original_url,
			primary_type, read_at, created_at, updated_at, resource_version,
			searchable_text, summary_json, detail_json
		FROM sync_rebuild_collections
		WHERE origin=? AND account_id=?`, origin, accountID); err != nil {
		return err
	}

	if _, err := tx.Exec(`DELETE FROM sync_tombstones WHERE origin=? AND account_id=?`, origin, accountID); err != nil {
		return err
	}
	if _, err := tx.Exec(`
		INSERT INTO sync_tombstones (origin, account_id, id, deleted_version, deleted_at)
		SELECT origin, account_id, id, deleted_version, deleted_at
		FROM sync_rebuild_tombstones
		WHERE origin=? AND account_id=?
		  AND NOT EXISTS (
			  SELECT 1
			  FROM sync_rebuild_collections c
			  WHERE c.origin = sync_rebuild_tombstones.origin
			    AND c.account_id = sync_rebuild_tombstones.account_id
			    AND c.id = sync_rebuild_tombstones.id
		  )`, origin, accountID); err != nil {
		return err
	}

	nowStr := now.UTC().Format(time.RFC3339Nano)
	if _, err := tx.Exec(`
		INSERT INTO sync_state (origin, account_id, cursor, initialized, updated_at)
		VALUES (?, ?, ?, 1, ?)
		ON CONFLICT(origin, account_id) DO UPDATE SET
			cursor=excluded.cursor,
			initialized=1,
			updated_at=excluded.updated_at`,
		origin, accountID, finalCursor, nowStr); err != nil {
		return err
	}

	if _, err := tx.Exec(`DELETE FROM sync_rebuild_collections WHERE origin=? AND account_id=?`, origin, accountID); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM sync_rebuild_tombstones WHERE origin=? AND account_id=?`, origin, accountID); err != nil {
		return err
	}

	if err := tx.Commit(); err != nil {
		return err
	}
	s.cacheSequence++
	s.rebuildSeq[accountID] = s.cacheSequence
	return nil
}

func (s *Store) applyPageLocked(origin, accountID string, items []api.CollectionSummary, now time.Time) ([]api.CollectionSummary, []string, []string, bool, error) {
	if accountID == "" || len(items) == 0 {
		return items, nil, nil, false, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return nil, nil, nil, false, err
	}
	defer tx.Rollback()

	nowStr := now.UTC().Format(time.RFC3339Nano)
	visible := make([]api.CollectionSummary, 0, len(items))
	var deletedIDs []string
	var writtenIDs []string
	var mutated bool

	for _, c := range items {
		if c.DeletedAt != nil {
			_, delApplied, err := deleteCachedCollectionTx(tx, origin, accountID, c.ID, c.ResourceVersion, nowStr)
			if err != nil {
				return nil, nil, nil, false, err
			}
			if delApplied {
				deletedIDs = append(deletedIDs, c.ID)
				mutated = true
			}
			continue
		}
		changed, accepted, err := upsertSummaryTx(tx, origin, accountID, c)
		if err != nil {
			return nil, nil, nil, false, err
		}
		if changed {
			mutated = true
		}
		if accepted {
			writtenIDs = append(writtenIDs, c.ID)
			visible = append(visible, normalizeSummary(c))
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, nil, nil, false, err
	}
	return visible, deletedIDs, writtenIDs, mutated, nil
}

func upsertSummaryTx(tx *sql.Tx, origin, accountID string, c api.CollectionSummary) (changed bool, accepted bool, err error) {
	if c.ID == "" {
		return false, false, nil
	}
	c = normalizeSummary(c)

	// Guard against tombstones (even across app restarts).
	var tombVer int64
	err = tx.QueryRow(`SELECT deleted_version FROM sync_tombstones WHERE origin=? AND account_id=? AND id=?`, origin, accountID, c.ID).Scan(&tombVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, false, err
	}
	if err == nil {
		if tombVer > 0 && (c.ResourceVersion == 0 || c.ResourceVersion <= tombVer) {
			return false, false, nil
		}
		// Higher resource_version (or unversioned legacy restore): clear tombstone.
		if _, err := tx.Exec(`DELETE FROM sync_tombstones WHERE origin=? AND account_id=? AND id=?`, origin, accountID, c.ID); err != nil {
			return false, false, err
		}
	}

	rawBytes, err := json.Marshal(c)
	if err != nil {
		return false, false, err
	}
	raw := string(rawBytes)
	readAt := ""
	if c.ReadAt != nil {
		readAt = *c.ReadAt
	}
	searchable := buildSearchableSummary(c)

	var existingResVer int64
	var existingUpdatedAt, existingSummaryJSON, existingDetailJSON string
	err = tx.QueryRow(`
		SELECT resource_version, updated_at, summary_json, detail_json
		FROM cached_collections
		WHERE account_id=? AND id=?`, accountID, c.ID).Scan(&existingResVer, &existingUpdatedAt, &existingSummaryJSON, &existingDetailJSON)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, false, err
	}
	if errors.Is(err, sql.ErrNoRows) {
		if _, err := tx.Exec(`
			INSERT INTO cached_collections (
				account_id, id, display_title, plain_text, intent, original_url,
				primary_type, read_at, created_at, updated_at, resource_version,
				searchable_text, summary_json, detail_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')`,
			accountID, c.ID, c.DisplayTitle, c.PlainText, c.Intent, c.OriginalURL,
			c.PrimaryType, readAt, c.CreatedAt, c.UpdatedAt, c.ResourceVersion, searchable, raw); err != nil {
			return false, false, err
		}
		return true, true, nil
	}

	// Never let a stale or unversioned summary overwrite a newer versioned row.
	if existingResVer > 0 && (c.ResourceVersion == 0 || c.ResourceVersion < existingResVer) {
		return false, false, nil
	}
	// If same version and metadata matches, keep detail_json and full-text searchable_text intact.
	sameVersion := existingResVer == c.ResourceVersion && existingUpdatedAt == c.UpdatedAt && existingSummaryJSON == raw
	if sameVersion {
		return false, true, nil
	}
	if existingDetailJSON != "" && existingResVer == c.ResourceVersion && existingUpdatedAt == c.UpdatedAt {
		if c.ResourceVersion > 0 {
			// Same positive resource_version + updated_at: list/sync summary may carry a
			// truncated 200-char excerpt and content_types that differ from the detail-derived
			// summary_json. Update summary metadata while preserving offline detail_json and
			// full-text searchable_text (including text beyond 200 chars).
			if _, err := tx.Exec(`
				UPDATE cached_collections SET
					display_title=?,
					intent=?,
					original_url=?,
					primary_type=?,
					read_at=?,
					created_at=?,
					summary_json=?
				WHERE account_id=? AND id=?`,
				c.DisplayTitle, c.Intent, c.OriginalURL,
				c.PrimaryType, readAt, c.CreatedAt,
				raw, accountID, c.ID); err != nil {
				return false, false, err
			}
			return true, true, nil
		}
		// Legacy server without resource_version: preserve cached detail/full-text when updated_at matches.
		return false, true, nil
	}

	if _, err := tx.Exec(`
		UPDATE cached_collections SET
			display_title=?,
			plain_text=?,
			intent=?,
			original_url=?,
			primary_type=?,
			read_at=?,
			created_at=?,
			updated_at=?,
			resource_version=?,
			searchable_text=?,
			summary_json=?,
			detail_json=''
		WHERE account_id=? AND id=?`,
		c.DisplayTitle, c.PlainText, c.Intent, c.OriginalURL,
		c.PrimaryType, readAt, c.CreatedAt, c.UpdatedAt, c.ResourceVersion,
		searchable, raw, accountID, c.ID); err != nil {
		return false, false, err
	}
	return true, true, nil
}

func deleteCachedCollectionTx(tx *sql.Tx, origin, accountID, id string, deletedVersion int64, nowStr string) (removed bool, applied bool, err error) {
	if accountID == "" || id == "" {
		return false, false, nil
	}
	var existingResVer int64
	err = tx.QueryRow(`SELECT resource_version FROM cached_collections WHERE account_id=? AND id=?`, accountID, id).Scan(&existingResVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, false, err
	}
	// If a newer live version is already cached than this delete event, ignore the stale delete.
	if err == nil && deletedVersion > 0 && existingResVer > deletedVersion {
		return false, false, nil
	}
	tombVer := deletedVersion
	if tombVer == 0 && existingResVer > 0 {
		tombVer = existingResVer
	}
	result, err := tx.Exec(`DELETE FROM cached_collections WHERE account_id=? AND id=?`, accountID, id)
	if err != nil {
		return false, false, err
	}
	if tombVer > 0 {
		if _, err := tx.Exec(`
			INSERT INTO sync_tombstones (origin, account_id, id, deleted_version, deleted_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(origin, account_id, id) DO UPDATE SET
				deleted_version=MAX(sync_tombstones.deleted_version, excluded.deleted_version),
				deleted_at=excluded.deleted_at`,
			origin, accountID, id, tombVer, nowStr); err != nil {
			return false, false, err
		}
	}
	n, err := result.RowsAffected()
	return n > 0, true, err
}

func (s *Store) deleteCachedCollectionLocked(origin, accountID, id string, deletedVersion int64, now time.Time) (bool, bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, false, err
	}
	defer tx.Rollback()
	removed, applied, err := deleteCachedCollectionTx(tx, origin, accountID, id, deletedVersion, now.UTC().Format(time.RFC3339Nano))
	if err != nil {
		return false, false, err
	}
	return removed, applied, tx.Commit()
}

// upsertCachedCollectionDetailLocked caches a full Collection detail and updates its summary projection,
// rejecting stale versions or tombstoned items.
func (s *Store) upsertCachedCollectionDetailLocked(origin, accountID string, c api.Collection) (bool, error) {
	if accountID == "" || c.ID == "" {
		return false, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	// Check tombstone guard.
	var tombVer int64
	err = tx.QueryRow(`SELECT deleted_version FROM sync_tombstones WHERE origin=? AND account_id=? AND id=?`, origin, accountID, c.ID).Scan(&tombVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	if err == nil {
		if tombVer > 0 && (c.ResourceVersion == 0 || c.ResourceVersion <= tombVer) {
			return false, nil
		}
		if _, err := tx.Exec(`DELETE FROM sync_tombstones WHERE origin=? AND account_id=? AND id=?`, origin, accountID, c.ID); err != nil {
			return false, err
		}
	}

	// Check existing resource_version guard.
	var existingResVer int64
	err = tx.QueryRow(`SELECT resource_version FROM cached_collections WHERE account_id=? AND id=?`, accountID, c.ID).Scan(&existingResVer)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	if err == nil && existingResVer > 0 && (c.ResourceVersion == 0 || c.ResourceVersion < existingResVer) {
		return false, nil
	}

	if c.Document != nil {
		c.PlainText = c.Document.PlainText()
	}
	summary := normalizeSummary(api.CollectionSummary{
		ID:              c.ID,
		DisplayTitle:    c.DisplayTitle,
		ManualTitle:     c.ManualTitle,
		PlainText:       c.PlainText,
		Intent:          c.Intent,
		OriginalURL:     c.OriginalURL,
		PrimaryType:     c.PrimaryType,
		ReadAt:          c.ReadAt,
		DeletedAt:       c.DeletedAt,
		ResourceVersion: c.ResourceVersion,
		CreatedAt:       c.CreatedAt,
		UpdatedAt:       c.UpdatedAt,
		AttachmentCount: len(c.Attachments),
		Projects:        c.Projects,
		Tags:            c.Tags,
	})
	if len(c.Attachments) > 0 {
		summary.CoverAttachmentID = c.Attachments[0].ID
	}
	if c.Organization != nil {
		summary.OrganizationStatus = c.Organization.Status
	}
	sumJSON, err := json.Marshal(summary)
	if err != nil {
		return false, err
	}
	detJSON, err := json.Marshal(c)
	if err != nil {
		return false, err
	}
	readAt := ""
	if c.ReadAt != nil {
		readAt = *c.ReadAt
	}
	parts := []string{buildSearchableSummary(summary)}
	if c.Organization != nil {
		parts = append(parts, c.Organization.Title, c.Organization.Summary)
	}
	for _, note := range c.ImageNotes {
		parts = append(parts, note.Text)
	}
	searchable := strings.ToLower(strings.Join(parts, " "))

	if _, err := tx.Exec(`
		INSERT INTO cached_collections (
			account_id, id, display_title, plain_text, intent, original_url,
			primary_type, read_at, created_at, updated_at, resource_version,
			searchable_text, summary_json, detail_json
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(account_id, id) DO UPDATE SET
			display_title=excluded.display_title,
			plain_text=excluded.plain_text,
			intent=excluded.intent,
			original_url=excluded.original_url,
			primary_type=excluded.primary_type,
			read_at=excluded.read_at,
			created_at=excluded.created_at,
			updated_at=excluded.updated_at,
			resource_version=excluded.resource_version,
			searchable_text=excluded.searchable_text,
			summary_json=excluded.summary_json,
			detail_json=excluded.detail_json`,
		accountID, c.ID, c.DisplayTitle, c.PlainText, c.Intent, c.OriginalURL,
		summary.PrimaryType, readAt, c.CreatedAt, c.UpdatedAt, c.ResourceVersion,
		searchable, string(sumJSON), string(detJSON)); err != nil {
		return false, err
	}
	return true, tx.Commit()
}

func (s *Store) ListCachedCollections(accountID string, projectID string, limit int) ([]api.CollectionSummary, error) {
	return s.ListCachedCollectionsFiltered(accountID, api.CollectionFilter{ProjectID: projectID}, limit)
}

// Legacy summaries can predate content_types. Normalize those locally so a
// note with both prose and a photo can match either filter before pagination.
func matchesContentType(item api.CollectionSummary, kind string) bool {
	if kind == "" || slices.Contains(item.ContentTypes, kind) || item.PrimaryType == kind {
		return true
	}
	switch kind {
	case "image":
		return item.AttachmentCount > 0 || item.CoverAttachmentID != ""
	case "url":
		return item.OriginalURL != ""
	case "text":
		return strings.TrimSpace(item.PlainText) != ""
	}
	return false
}

func (s *Store) ListCachedCollectionsFiltered(accountID string, filter api.CollectionFilter, limit int) ([]api.CollectionSummary, error) {
	if accountID == "" {
		return []api.CollectionSummary{}, nil
	}
	if limit <= 0 {
		limit = 100
	}
	projectNames, tagNames := s.loadCatalogNames(accountID)

	rows, err := s.db.Query(`
		SELECT summary_json FROM cached_collections
		WHERE account_id=? AND json_extract(summary_json, '$.deleted_at') IS NULL
		ORDER BY created_at DESC, id DESC`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]api.CollectionSummary, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var item api.CollectionSummary
		if json.Unmarshal([]byte(raw), &item) != nil {
			continue
		}
		if !matchesContentType(item, filter.Type) {
			continue
		}
		if filter.ProjectID != "" && !hasActiveProject(item.Projects, filter.ProjectID) {
			continue
		}
		if filter.TagID != "" && !hasActiveTag(item.Tags, filter.TagID) {
			continue
		}
		hydrateSummaryCatalogNames(&item, projectNames, tagNames)
		out = append(out, item)
		if len(out) >= limit {
			break
		}
	}
	return out, rows.Err()
}

func (s *Store) GetCachedCollectionDetail(accountID, id string) (api.Collection, bool, error) {
	var raw string
	err := s.db.QueryRow(`SELECT detail_json FROM cached_collections WHERE account_id=? AND id=? AND json_extract(summary_json, '$.deleted_at') IS NULL`, accountID, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && raw == "") {
		return api.Collection{}, false, nil
	}
	if err != nil {
		return api.Collection{}, false, err
	}
	var c api.Collection
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		return api.Collection{}, false, err
	}
	projectNames, tagNames := s.loadCatalogNames(accountID)
	hydrateCollectionCatalogNames(&c, projectNames, tagNames)
	return c, true, nil
}

// GetCachedCollectionSummary returns a cached CollectionSummary (used as offline detail fallback
// when detail_json was invalidated by an incremental sync update).
func (s *Store) GetCachedCollectionSummary(accountID, id string) (api.CollectionSummary, bool, error) {
	var raw string
	err := s.db.QueryRow(`SELECT summary_json FROM cached_collections WHERE account_id=? AND id=? AND json_extract(summary_json, '$.deleted_at') IS NULL`, accountID, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && raw == "") {
		return api.CollectionSummary{}, false, nil
	}
	if err != nil {
		return api.CollectionSummary{}, false, err
	}
	var item api.CollectionSummary
	if err := json.Unmarshal([]byte(raw), &item); err != nil {
		return api.CollectionSummary{}, false, err
	}
	projectNames, tagNames := s.loadCatalogNames(accountID)
	hydrateSummaryCatalogNames(&item, projectNames, tagNames)
	return item, true, nil
}

// LocalSearchHit represents an instant local search match from cached collections or local outbox.
type LocalSearchHit struct {
	Projects     []api.ProjectAssociation `json:"projects,omitempty"`
	ID           string                   `json:"id"`
	Source       string                   `json:"source"` // "cache" | "outbox"
	SyncState    string                   `json:"sync_state"`
	DisplayTitle string                   `json:"display_title"`
	Snippet      string                   `json:"snippet"`
	OriginalURL  string                   `json:"original_url,omitempty"`
	PrimaryType  string                   `json:"primary_type"`
	CreatedAt    string                   `json:"created_at"`
}

// SearchLocal performs instant offline substring search across account-scoped outbox + cached collections.
func (s *Store) SearchLocal(accountID, query string, limit int) ([]LocalSearchHit, error) {
	if accountID == "" {
		return []LocalSearchHit{}, nil
	}
	if limit <= 0 {
		limit = 20
	}
	projectNames, _ := s.loadCatalogNames(accountID)
	// Search before limiting: an older capture must still be findable after hundreds of newer captures.
	terms, err := json.Marshal(strings.Fields(strings.ToLower(query)))
	if err != nil {
		return nil, err
	}
	rows, err := s.db.Query(`
        WITH entries AS (
            SELECT id, 'outbox' AS source, state, manual_title AS title, raw_text AS plain,
                original_url, created_at, 0 AS rank,
                (SELECT filename FROM outbox_attachments a WHERE a.outbox_id=o.id ORDER BY ord LIMIT 1) AS filename,
                lower(manual_title||' '||raw_text||' '||intent||' '||original_url||' '||
                    COALESCE((SELECT group_concat(name,' ') FROM cached_projects p
                        WHERE p.account_id=o.account_id AND p.id IN (SELECT value FROM json_each(o.project_ids_json))), '')||' '||
                    COALESCE((SELECT group_concat(name,' ') FROM cached_tags t
                        WHERE t.account_id=o.account_id AND t.id IN (SELECT value FROM json_each(o.tag_ids_json))), '')) AS hay,
                '' AS kind, '[]' AS projects
            FROM outbox_items o WHERE account_id=? AND state!='synced'
            UNION ALL
            SELECT c.id, 'cache', 'synced', display_title, plain_text, original_url, created_at, 1,
                NULL,
                lower(searchable_text||' '||
                    COALESCE((SELECT group_concat(p.name,' ') FROM cached_projects p
                        WHERE p.account_id=c.account_id AND p.id IN (
                            SELECT json_extract(j.value, '$.project_id')
                            FROM json_each(COALESCE(json_extract(c.summary_json, '$.projects'), '[]')) j
                            WHERE json_extract(j.value, '$.decision') IN ('manual', 'confirmed', 'auto')
                        )), '')||' '||
                    COALESCE((SELECT group_concat(t.name,' ') FROM cached_tags t
                        WHERE t.account_id=c.account_id AND t.id IN (
                            SELECT json_extract(j.value, '$.tag_id')
                            FROM json_each(COALESCE(json_extract(c.summary_json, '$.tags'), '[]')) j
                            WHERE COALESCE(json_extract(j.value, '$.decision'), '') != 'rejected'
                        )), '')) AS hay,
                primary_type, COALESCE(json_extract(summary_json, '$.projects'), '[]') FROM cached_collections c
            WHERE account_id=? AND json_extract(summary_json, '$.deleted_at') IS NULL AND NOT EXISTS (SELECT 1 FROM outbox_items o WHERE o.id=c.id AND o.account_id=c.account_id AND o.state!='synced')
        )
        SELECT id,source,state,title,plain,original_url,created_at,COALESCE(filename,''),kind,projects FROM entries
        WHERE NOT EXISTS (SELECT 1 FROM json_each(?) WHERE instr(hay,value)=0)
        ORDER BY rank,created_at DESC,id LIMIT ?`, accountID, accountID, string(terms), limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hits := make([]LocalSearchHit, 0)
	for rows.Next() {
		var hit LocalSearchHit
		var plain, filename, projects string
		if err := rows.Scan(&hit.ID, &hit.Source, &hit.SyncState, &hit.DisplayTitle, &plain, &hit.OriginalURL, &hit.CreatedAt, &filename, &hit.PrimaryType, &projects); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(projects), &hit.Projects); err != nil {
			return nil, fmt.Errorf("decode cached project associations: %w", err)
		}
		for i := range hit.Projects {
			if latest, ok := projectNames[hit.Projects[i].ProjectID]; ok && latest != "" {
				hit.Projects[i].ProjectName = latest
			}
		}
		hit.Snippet = firstLine(plain, 120)
		if hit.DisplayTitle == "" {
			hit.DisplayTitle = firstLine(plain, 48)
		}
		if hit.DisplayTitle == "" {
			hit.DisplayTitle = hit.OriginalURL
		}
		if hit.DisplayTitle == "" {
			hit.DisplayTitle = filename
		}
		if hit.PrimaryType == "" {
			switch {
			case filename != "":
				hit.PrimaryType = "image"
			case hit.OriginalURL != "":
				hit.PrimaryType = "url"
			default:
				hit.PrimaryType = "text"
			}
		}
		hits = append(hits, hit)
	}
	return hits, rows.Err()
}

func (s *Store) ReplaceCachedProjects(accountID string, projects []api.Project) error {
	if accountID == "" {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.Exec(`DELETE FROM cached_projects WHERE account_id=?`, accountID); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`
		INSERT INTO cached_projects (account_id, id, name, description, state, collection_count, updated_at, raw_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, p := range projects {
		raw, _ := json.Marshal(p)
		if _, err := stmt.Exec(accountID, p.ID, p.Name, p.Description, p.State, p.CollectionCount, p.UpdatedAt, string(raw)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) ListCachedProjects(accountID string) ([]api.Project, error) {
	if accountID == "" {
		return []api.Project{}, nil
	}
	rows, err := s.db.Query(`SELECT raw_json FROM cached_projects WHERE account_id=? ORDER BY name ASC`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]api.Project, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var p api.Project
		if json.Unmarshal([]byte(raw), &p) == nil {
			out = append(out, p)
		}
	}
	return out, rows.Err()
}

func (s *Store) ReplaceCachedTags(accountID string, tags []api.Tag) error {
	if accountID == "" {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM cached_tags WHERE account_id=?`, accountID); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO cached_tags (account_id, id, name, collection_count, raw_json) VALUES (?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, t := range tags {
		raw, _ := json.Marshal(t)
		if _, err := stmt.Exec(accountID, t.ID, t.Name, t.CollectionCount, string(raw)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func (s *Store) ListCachedTags(accountID string) ([]api.Tag, error) {
	if accountID == "" {
		return []api.Tag{}, nil
	}
	rows, err := s.db.Query(`SELECT raw_json FROM cached_tags WHERE account_id=? ORDER BY collection_count DESC, name ASC`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]api.Tag, 0)
	for rows.Next() {
		var raw string
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var t api.Tag
		if json.Unmarshal([]byte(raw), &t) == nil {
			out = append(out, t)
		}
	}
	return out, rows.Err()
}

func (s *Store) GetPref(key, fallback string) string {
	var val string
	if err := s.db.QueryRow(`SELECT value FROM local_prefs WHERE key=?`, key).Scan(&val); err != nil {
		return fallback
	}
	return val
}

func (s *Store) SetPref(key, value string) error {
	_, err := s.db.Exec(`
		INSERT INTO local_prefs (key, value) VALUES (?, ?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value`, key, value)
	return err
}

func (s *Store) loadCatalogNames(accountID string) (map[string]string, map[string]string) {
	projNames := make(map[string]string)
	if rows, err := s.db.Query(`SELECT id, name FROM cached_projects WHERE account_id=?`, accountID); err == nil {
		for rows.Next() {
			var id, name string
			if rows.Scan(&id, &name) == nil {
				projNames[id] = name
			}
		}
		rows.Close()
	}
	tagNames := make(map[string]string)
	if rows, err := s.db.Query(`SELECT id, name FROM cached_tags WHERE account_id=?`, accountID); err == nil {
		for rows.Next() {
			var id, name string
			if rows.Scan(&id, &name) == nil {
				tagNames[id] = name
			}
		}
		rows.Close()
	}
	return projNames, tagNames
}

func hydrateSummaryCatalogNames(item *api.CollectionSummary, projNames, tagNames map[string]string) {
	for i := range item.Projects {
		if latest, ok := projNames[item.Projects[i].ProjectID]; ok && latest != "" {
			item.Projects[i].ProjectName = latest
		}
	}
	for i := range item.Tags {
		if latest, ok := tagNames[item.Tags[i].TagID]; ok && latest != "" {
			item.Tags[i].TagName = latest
		}
	}
}

func hydrateCollectionCatalogNames(c *api.Collection, projNames, tagNames map[string]string) {
	for i := range c.Projects {
		if latest, ok := projNames[c.Projects[i].ProjectID]; ok && latest != "" {
			c.Projects[i].ProjectName = latest
		}
	}
	for i := range c.Tags {
		if latest, ok := tagNames[c.Tags[i].TagID]; ok && latest != "" {
			c.Tags[i].TagName = latest
		}
	}
}

func normalizeSummary(c api.CollectionSummary) api.CollectionSummary {
	if c.PrimaryType == "" {
		switch {
		case slices.Contains(c.ContentTypes, "image") || c.CoverAttachmentID != "" || c.AttachmentCount > 0:
			c.PrimaryType = "image"
		case slices.Contains(c.ContentTypes, "url") || c.OriginalURL != "":
			c.PrimaryType = "url"
		default:
			c.PrimaryType = "text"
		}
	}
	return c
}

func buildSearchableSummary(c api.CollectionSummary) string {
	parts := []string{c.DisplayTitle, c.ManualTitle, c.PlainText, c.Intent, c.OriginalURL}
	for _, p := range c.Projects {
		if p.Decision == "manual" || p.Decision == "confirmed" || p.Decision == "auto" {
			parts = append(parts, p.ProjectName)
		}
	}
	for _, t := range c.Tags {
		if t.Decision != "rejected" {
			parts = append(parts, t.TagName)
		}
	}
	return strings.ToLower(strings.Join(parts, " "))
}

func hasActiveProject(list []api.ProjectAssociation, projectID string) bool {
	for _, p := range list {
		if p.ProjectID == projectID && (p.Decision == "manual" || p.Decision == "confirmed" || p.Decision == "auto") {
			return true
		}
	}
	return false
}

func hasActiveTag(list []api.TagAssociation, tagID string) bool {
	for _, t := range list {
		if t.TagID == tagID && t.Decision != "rejected" {
			return true
		}
	}
	return false
}

func firstLine(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	if idx := strings.IndexByte(s, '\n'); idx >= 0 {
		s = strings.TrimSpace(s[:idx])
	}
	runes := []rune(s)
	if len(runes) > maxRunes {
		return string(runes[:maxRunes]) + "…"
	}
	return s
}
