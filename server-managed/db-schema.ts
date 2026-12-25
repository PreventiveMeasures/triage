import { DEPENDENCY_REVIEW_SCHEMA } from './dependency-reviews.ts'
import { LINK_REPORT_SCHEMA } from './link-reports.ts'
import { REPOSITORY_ALIAS_SCHEMA } from './repository-aliases.ts'
import { WORKSPACE_SHARE_SCHEMA } from './workspace-shares.ts'
import { TEAM_NPM_SCOPE_SCHEMA } from './team-npm-scopes.ts'
import { GITHUB_LINK_SCHEMA } from './github-links.ts'

// Created after the column migration, which predates it on older databases.
export const VIEW_SESSION_INDEX = 'CREATE INDEX IF NOT EXISTS managed_session_viewer_idx ON managed_session(viewer_session);'
// Team scopes join reports and bundles on these. Created after the column
// migrations, as above.
export const REPO_UPLOAD_INDEXES = `CREATE INDEX IF NOT EXISTS managed_report_repo_idx ON managed_report(repo_id, repo_directory);
CREATE INDEX IF NOT EXISTS managed_bundle_repo_idx ON managed_bundle(repo_id, repo_directory);`

// Shared by listing, access checks, and permission aggregation. A team sees
// reports rooted at its path or below it. Literal substring comparison keeps
// separators, case, and SQL wildcard characters significant.
export const withinTeamPath = (path: string) => `(tr.path IS NULL OR tr.path = ''
  OR ${path} = tr.path
  OR substr(${path}, 1, length(tr.path) + 1) = tr.path || '/')`

// `user` is a placeholder or a column; `row` the alias of a row with repo_id and
// repo_directory.
export const inUserTeamScope = (user: string, row: string) => `EXISTS (SELECT 1 FROM managed_team_repo tr
  JOIN managed_team_user tu ON tu.team_id = tr.team_id
  JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
  WHERE tu.user_id = ${user} AND tr.repo_id = ${row}.repo_id AND ${withinTeamPath(`${row}.repo_directory`)})`

// A team's icon (team-icons.ts), added to databases created before it.
export const TEAM_ICON_COLUMNS = [['icon_github_id', 'INTEGER'], ['icon_login', 'TEXT']] as const

// A report's opening (report-opening.ts), added to databases created before it.
export const REPORT_OPENING_COLUMNS = [['confirmed_offered', 'INTEGER'], ['confirmed_default', 'INTEGER NOT NULL DEFAULT 0']] as const

export const MANAGED_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_user (
  id             TEXT PRIMARY KEY,
  github_user_id INTEGER NOT NULL UNIQUE,
  login          TEXT NOT NULL,
  name           TEXT,
  avatar_url     TEXT,
  role           TEXT NOT NULL DEFAULT 'none',
  -- GitHub user-to-server token, persisted so the repositories page can list
  -- the user's repos (GET /user/repos) on demand. Refresh token + expiry are
  -- null for non-expiring tokens (GitHub App with expiring tokens disabled).
  gh_access_token      TEXT,
  gh_refresh_token     TEXT,
  gh_token_expires_at  INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  -- Presence is independent of admin edits and background token refreshes.
  -- NULL for legacy accounts until a known session authenticates them.
  last_seen_at   INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS managed_session (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES managed_user(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  -- Private X25519 JWK that this session's uploads are sealed to (see
  -- common/managed/upload-seal.ts). Created on first use.
  upload_key TEXT,
  -- An administrator's read-only view as user_id: the admin's own session,
  -- which must stay valid. Ending that session ends the view.
  viewer_session TEXT REFERENCES managed_session(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX IF NOT EXISTS managed_session_user_idx ON managed_session(user_id);
CREATE INDEX IF NOT EXISTS managed_session_expires_idx ON managed_session(expires_at);

-- Keyed by GitHub's numeric repo id (stable across renames). installation_id mints
-- an App token for PRIVATE repos; NULL is a PUBLIC repo readable without the App.
-- added_by is nulled, not cascaded, so the selection survives the user's removal.
CREATE TABLE IF NOT EXISTS managed_selected_repo (
  repo_id         INTEGER PRIMARY KEY,
  full_name       TEXT NOT NULL,
  is_private      INTEGER NOT NULL,
  installation_id INTEGER,
  default_branch  TEXT NOT NULL,
  -- Live browser hint; independent of the default discovered at selection.
  cached_default_branch TEXT,
  html_url        TEXT NOT NULL,
  added_by        TEXT REFERENCES managed_user(id) ON DELETE SET NULL,
  added_at        INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  active          INTEGER NOT NULL DEFAULT 1,
  -- Its pull requests' dependencies reviewed (repository-dependency-reviews.ts):
  -- as many published reviews required of each version, and the commit at
  -- whose lockfiles' versions none is (null for none).
  dependency_review INTEGER NOT NULL DEFAULT 0,
  dependency_reviews_required INTEGER NOT NULL DEFAULT 1,
  dependency_review_since TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS selected_repo_full_name_idx ON managed_selected_repo(full_name);

-- integrity (sha512-<base64>, byte-identical to the client's) dedupes re-uploads
-- and is what a report's bundleHashes match to auto-link. uploaded_by / repo_id
-- are nulled, not cascaded, when the user / selected repo goes away.
CREATE TABLE IF NOT EXISTS managed_bundle (
  id           TEXT PRIMARY KEY,
  slug         TEXT NOT NULL,
  integrity    TEXT NOT NULL UNIQUE,
  filename     TEXT NOT NULL,
  kind         TEXT,
  byte_size    INTEGER NOT NULL,
  uploaded_by  TEXT REFERENCES managed_user(id) ON DELETE SET NULL,
  -- Durable snapshot of the uploader's login at upload time, so "who uploaded
  -- this" survives the uploader being removed (when uploaded_by nulls out).
  uploaded_by_login TEXT,
  repo_id      INTEGER REFERENCES managed_selected_repo(repo_id) ON DELETE SET NULL,
  repo_directory  TEXT NOT NULL DEFAULT '',
  visible      INTEGER NOT NULL DEFAULT 1,
  uploaded_at  INTEGER NOT NULL,
  -- 'upload' or 'build' (generated on this server). A server build of bytes
  -- already stored promotes the row to 'build'; NULL predates the column.
  provenance   TEXT,
  -- JSON {preset, conditions, platforms} of a JS/TS server build; NULL otherwise.
  build_conditions TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS managed_bundle_uploaded_at_idx ON managed_bundle(uploaded_at);

-- bundle_integrity is the report's declared primary bundle, kept so a later upload
-- can re-link. confirmed_offered: whether it may be switched to open on Confirmed
-- (report-opening.ts), NULL until read; confirmed_default is that switch.
CREATE TABLE IF NOT EXISTS managed_report (
  id               TEXT PRIMARY KEY,
  slug             TEXT NOT NULL,
  filename         TEXT NOT NULL,
  content_type     TEXT NOT NULL,
  byte_size        INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  uploaded_by      TEXT REFERENCES managed_user(id) ON DELETE SET NULL,
  -- Durable snapshot of the uploader's login (see managed_bundle).
  uploaded_by_login TEXT,
  repo_id          INTEGER REFERENCES managed_selected_repo(repo_id) ON DELETE SET NULL,
  repo_directory   TEXT NOT NULL DEFAULT '',
  repo_embedded    INTEGER NOT NULL DEFAULT 0,
  analyzer         TEXT,
  visible          INTEGER NOT NULL DEFAULT 0,
  bundle_id        TEXT REFERENCES managed_bundle(id) ON DELETE SET NULL,
  bundle_integrity TEXT,
  uploaded_at      INTEGER NOT NULL,
  confirmed_offered INTEGER,
  confirmed_default INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX IF NOT EXISTS managed_report_uploaded_at_idx ON managed_report(uploaded_at);
CREATE INDEX IF NOT EXISTS managed_report_hash_idx ON managed_report(sha256, uploaded_at, id);
CREATE INDEX IF NOT EXISTS managed_report_bundle_integrity_idx ON managed_report(bundle_integrity);
CREATE INDEX IF NOT EXISTS managed_report_bundle_hash_idx ON managed_report(bundle_id, sha256);

-- finding_id here, and in the trail and comment tables, holds an annotation key
-- (annotation-scope.ts): the place a report sits in, then the finding id. Shared
-- by every report carrying the finding in that place; access is decided per
-- report at the endpoint. A cleared entry keeps its row with every field NULL,
-- so a stale client can't resurrect a teammate's clear; flagged 0 is an un-flag.
CREATE TABLE IF NOT EXISTS managed_finding_triage (
  finding_id       TEXT PRIMARY KEY,
  color            TEXT,
  triage           TEXT,
  comment          TEXT,
  fix              TEXT,
  flagged          INTEGER,
  updated_by       TEXT REFERENCES managed_user(id) ON DELETE SET NULL,
  updated_by_login TEXT,
  updated_at       INTEGER NOT NULL
) STRICT;

-- One row per write that CHANGED an entry, as written; what changed is diffed
-- against the previous row on read. seq breaks ties on at. Kept whole unless
-- TRIAGE_HISTORY_LIMIT bounds it per finding.
CREATE TABLE IF NOT EXISTS managed_finding_triage_event (
  seq          INTEGER PRIMARY KEY,
  finding_id   TEXT NOT NULL,
  batch_id     TEXT NOT NULL,
  color        TEXT,
  triage       TEXT,
  comment      TEXT,
  fix          TEXT,
  flagged      INTEGER,
  actor_id     TEXT REFERENCES managed_user(id) ON DELETE SET NULL,
  actor_login  TEXT,
  at           INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS finding_triage_event_finding_idx ON managed_finding_triage_event(finding_id, seq);
CREATE INDEX IF NOT EXISTS finding_triage_event_actor_at_idx ON managed_finding_triage_event(actor_id, at);

-- Hidden teams grant no access. icon_github_id is the GitHub organization whose
-- avatar the team shows (team-icons.ts), icon_login its login then; both NULL for
-- the default icon.
CREATE TABLE IF NOT EXISTS managed_team (
  id          TEXT PRIMARY KEY,
  slug        TEXT NOT NULL,
  name        TEXT NOT NULL UNIQUE,
  hidden      INTEGER NOT NULL DEFAULT 0,
  dependency_review INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  icon_github_id INTEGER,
  icon_login  TEXT
) STRICT;

-- An empty path is the whole repo. Distinct paths can coexist; adding the whole
-- repo replaces them.
CREATE TABLE IF NOT EXISTS managed_team_repo (
  team_id  TEXT NOT NULL REFERENCES managed_team(id) ON DELETE CASCADE,
  repo_id  INTEGER NOT NULL REFERENCES managed_selected_repo(repo_id) ON DELETE CASCADE,
  path     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (team_id, repo_id, path)
) STRICT;

CREATE INDEX IF NOT EXISTS team_repo_repo_idx ON managed_team_repo(repo_id);

-- Per-membership visibility permissions (common/managed/permissions.ts), off by default.
CREATE TABLE IF NOT EXISTS managed_team_user (
  team_id           TEXT NOT NULL REFERENCES managed_team(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES managed_user(id) ON DELETE CASCADE,
  view_dependencies INTEGER NOT NULL DEFAULT 0,
  view_security     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, user_id)
) STRICT;

CREATE INDEX IF NOT EXISTS team_user_user_idx ON managed_team_user(user_id);
` + WORKSPACE_SHARE_SCHEMA + LINK_REPORT_SCHEMA + REPOSITORY_ALIAS_SCHEMA + TEAM_NPM_SCOPE_SCHEMA + DEPENDENCY_REVIEW_SCHEMA + GITHUB_LINK_SCHEMA
