import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** SQLite schema v1 for radar lifecycle cloud cache (desktop design §2.2). */
export const RADAR_LIFECYCLE_SCHEMA_VERSION = 1;
export const RADAR_LIFECYCLE_DB_FILE = 'radar-lifecycle.db';

export const RADAR_LIFECYCLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS radar_sync_state (
  account_key     TEXT NOT NULL,
  archive_state   TEXT NOT NULL,
  include_reject  INTEGER NOT NULL DEFAULT 0,
  sync_token      TEXT,
  stage_cursor    TEXT,
  last_synced_at  INTEGER,
  last_full_sync_at INTEGER,
  last_error_code TEXT,
  last_error_at   INTEGER,
  rebuilding      INTEGER NOT NULL DEFAULT 0,
  generation      INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (account_key, archive_state, include_reject)
);

CREATE TABLE IF NOT EXISTS radar_tender (
  account_key         TEXT NOT NULL,
  id                  TEXT NOT NULL,
  revision            INTEGER NOT NULL,
  detail_revision     INTEGER,
  content_version     INTEGER,
  attachments_version INTEGER,
  archive_state       TEXT NOT NULL,
  archived_at         TEXT,
  archive_reason      TEXT,
  title               TEXT NOT NULL,
  buyer               TEXT,
  deadline            TEXT,
  updated_at          TEXT,
  payload_json        TEXT NOT NULL,
  fetched_at          INTEGER NOT NULL,
  hidden              INTEGER NOT NULL DEFAULT 0,
  hidden_reason       TEXT,
  generation          INTEGER NOT NULL,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX IF NOT EXISTS idx_radar_tender_rev     ON radar_tender(account_key, revision);
CREATE INDEX IF NOT EXISTS idx_radar_tender_archive ON radar_tender(account_key, archive_state, hidden);
CREATE INDEX IF NOT EXISTS idx_radar_tender_updated ON radar_tender(account_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS radar_tender_removed (
  account_key  TEXT NOT NULL,
  id           TEXT NOT NULL,
  reason       TEXT NOT NULL,
  revision     INTEGER NOT NULL,
  last_title   TEXT,
  removed_at   INTEGER NOT NULL,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX IF NOT EXISTS idx_radar_removed_time ON radar_tender_removed(account_key, removed_at DESC);

CREATE TABLE IF NOT EXISTS radar_annotation_cache (
  account_key     TEXT NOT NULL,
  tender_id       TEXT NOT NULL,
  id              TEXT NOT NULL,
  author_id       TEXT NOT NULL,
  author_name     TEXT NOT NULL,
  body            TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  edited_at       TEXT,
  source          TEXT NOT NULL,
  can_edit        INTEGER NOT NULL,
  tender_revision INTEGER,
  fetched_at      INTEGER NOT NULL,
  PRIMARY KEY (account_key, id)
);
CREATE INDEX IF NOT EXISTS idx_radar_ann_tender ON radar_annotation_cache(account_key, tender_id, created_at DESC, id DESC);

-- Annotation list completeness per tender (an empty complete list has no annotation rows).
-- tender_revision is non-NULL only when the loaded page loop completed without truncation.
CREATE TABLE IF NOT EXISTS radar_annotation_state (
  account_key     TEXT NOT NULL,
  tender_id       TEXT NOT NULL,
  tender_revision INTEGER,
  fetched_at      INTEGER NOT NULL,
  PRIMARY KEY (account_key, tender_id)
);

CREATE TABLE IF NOT EXISTS radar_attachment_cache (
  account_key         TEXT NOT NULL,
  tender_id           TEXT NOT NULL,
  attachment_id       TEXT NOT NULL,
  attachments_version INTEGER NOT NULL,
  path                TEXT NOT NULL,
  name                TEXT NOT NULL,
  content_type        TEXT NOT NULL,
  size_bytes          INTEGER NOT NULL,
  downloaded_at       INTEGER NOT NULL,
  last_access_at      INTEGER NOT NULL,
  superseded          INTEGER NOT NULL DEFAULT 0,
  archived_owner      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_key, tender_id, attachment_id, attachments_version)
);
CREATE INDEX IF NOT EXISTS idx_radar_att_lru    ON radar_attachment_cache(account_key, archived_owner, last_access_at);
CREATE INDEX IF NOT EXISTS idx_radar_att_tender ON radar_attachment_cache(account_key, tender_id);

CREATE TABLE IF NOT EXISTS radar_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export function openRadarLifecycleDatabase(dataDir: string): Database.Database {
  mkdirSync(dataDir, { recursive: true });
  return new Database(join(dataDir, RADAR_LIFECYCLE_DB_FILE));
}

export function initRadarLifecycleSchema(db: Database.Database): void {
  db.exec(RADAR_LIFECYCLE_SCHEMA_SQL);
  const existing = radarLifecycleSchemaVersion(db);
  if (existing !== undefined && existing > RADAR_LIFECYCLE_SCHEMA_VERSION) {
    throw Object.assign(new Error(`radar-lifecycle schema version ${existing} is newer than supported ${RADAR_LIFECYCLE_SCHEMA_VERSION}`), {
      code: 'RADAR_SCHEMA_UNSUPPORTED',
    });
  }
  if (existing === undefined) {
    db.prepare('INSERT INTO radar_meta(key, value) VALUES (?, ?)').run('schema_version', String(RADAR_LIFECYCLE_SCHEMA_VERSION));
  } else if (existing < RADAR_LIFECYCLE_SCHEMA_VERSION) {
    db.prepare("UPDATE radar_meta SET value = ? WHERE key = 'schema_version'").run(String(RADAR_LIFECYCLE_SCHEMA_VERSION));
  }
}

export function createRadarLifecycleDatabase(dataDir: string): Database.Database {
  const db = openRadarLifecycleDatabase(dataDir);
  try {
    initRadarLifecycleSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function radarLifecycleSchemaVersion(db: Database.Database): number | undefined {
  try {
    const row = db.prepare("SELECT value FROM radar_meta WHERE key = 'schema_version'").get() as { value?: string } | undefined;
    if (!row?.value) return undefined;
    const value = Number(row.value);
    return Number.isSafeInteger(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
