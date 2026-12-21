-- Better Auth 1.7.5 (jwt, organization, oauth-provider) expects these columns and
-- tables; without them every /api/auth/* route fails with SCHEMA_MISMATCH.
ALTER TABLE jwks ADD COLUMN expires_at INTEGER;
ALTER TABLE jwks ADD COLUMN alg TEXT;
ALTER TABLE jwks ADD COLUMN crv TEXT;

ALTER TABLE invitation ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;

ALTER TABLE oauth_client ADD COLUMN client_discovery_id TEXT;
ALTER TABLE oauth_client ADD COLUMN subject_type TEXT;
ALTER TABLE oauth_client ADD COLUMN client_credentials_scopes TEXT DEFAULT '[]';
ALTER TABLE oauth_client ADD COLUMN backchannel_logout_uri TEXT;
ALTER TABLE oauth_client ADD COLUMN backchannel_logout_session_required INTEGER;
ALTER TABLE oauth_client ADD COLUMN application_type TEXT;
ALTER TABLE oauth_client ADD COLUMN jwks TEXT;
ALTER TABLE oauth_client ADD COLUMN jwks_uri TEXT;
ALTER TABLE oauth_client ADD COLUMN require_pkce INTEGER;
ALTER TABLE oauth_client ADD COLUMN dpop_bound_access_tokens INTEGER DEFAULT 0;

ALTER TABLE oauth_refresh_token ADD COLUMN authorization_code_id TEXT;
ALTER TABLE oauth_refresh_token ADD COLUMN resources TEXT;
ALTER TABLE oauth_refresh_token ADD COLUMN requested_user_info_claims TEXT;
ALTER TABLE oauth_refresh_token ADD COLUMN rotated_at INTEGER;
ALTER TABLE oauth_refresh_token ADD COLUMN rotation_replay_response TEXT;
ALTER TABLE oauth_refresh_token ADD COLUMN rotation_replay_expires_at INTEGER;
ALTER TABLE oauth_refresh_token ADD COLUMN auth_time INTEGER;
ALTER TABLE oauth_refresh_token ADD COLUMN confirmation TEXT;

ALTER TABLE oauth_access_token ADD COLUMN authorization_code_id TEXT;
ALTER TABLE oauth_access_token ADD COLUMN resources TEXT;
ALTER TABLE oauth_access_token ADD COLUMN requested_user_info_claims TEXT;
ALTER TABLE oauth_access_token ADD COLUMN revoked INTEGER;
ALTER TABLE oauth_access_token ADD COLUMN confirmation TEXT;

ALTER TABLE oauth_consent ADD COLUMN resources TEXT;
ALTER TABLE oauth_consent ADD COLUMN requested_user_info_claims TEXT;

CREATE TABLE IF NOT EXISTS oauth_resource (
  id TEXT PRIMARY KEY NOT NULL,
  identifier TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  access_token_ttl INTEGER,
  refresh_token_ttl INTEGER,
  signing_algorithm TEXT,
  signing_key_id TEXT,
  allowed_scopes TEXT,
  custom_claims TEXT,
  dpop_bound_access_tokens_required INTEGER DEFAULT 0,
  disabled INTEGER DEFAULT 0,
  created_at INTEGER,
  updated_at INTEGER,
  policy_version INTEGER DEFAULT 1,
  metadata TEXT
);

CREATE TABLE IF NOT EXISTS oauth_client_resource (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_client(client_id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL REFERENCES oauth_resource(identifier) ON DELETE CASCADE,
  metadata TEXT,
  created_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS oauth_client_resource_client_resource_uidx
  ON oauth_client_resource (client_id, resource_id);

CREATE TABLE IF NOT EXISTS oauth_client_assertion (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at INTEGER NOT NULL
);
