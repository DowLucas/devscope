-- Bot API keys: keys for automated Claude Code sessions (agents, CI, scheduled
-- jobs). Events sent with one land on a separate bot developer row, never on
-- the key owner's, so automation never counts as the human who owns the key.
--
-- developers.kind tells bots from people. Every existing row is a person, and
-- the column default keeps it that way for plugin ingestion with normal keys.
ALTER TABLE developers
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'human';

DO $$
BEGIN
  ALTER TABLE developers
    ADD CONSTRAINT developers_kind_check CHECK (kind IN ('human', 'bot'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Which better-auth keys are bot keys. Written only by POST /api/bot-keys, so
-- bot-ness is decided by the server when the key is minted and never by
-- anything the plugin sends. A side table rather than apikey.metadata because
-- better-auth lets the key owner rewrite metadata through its own update
-- endpoint, which would turn a bot key back into a personal one.
--
-- No foreign key to apikey: a deleted (revoked) key stops verifying, but the
-- row stays so the bot's history keeps its owner (owner_user_id decides who
-- sees the bot's sessions in full) and a new key with the same bot name in the
-- same org continues the same bot developer (key rotation).
--
-- developer_id is `bot:<organization_id>:<bot_slug>`: stable per bot and org,
-- and never derived from the owner's email.
CREATE TABLE IF NOT EXISTS bot_api_keys (
  key_id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
  bot_name TEXT NOT NULL,
  bot_slug TEXT NOT NULL,
  developer_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_bot_api_keys_org_slug ON bot_api_keys (organization_id, bot_slug);
CREATE INDEX IF NOT EXISTS idx_bot_api_keys_developer ON bot_api_keys (developer_id);
CREATE INDEX IF NOT EXISTS idx_bot_api_keys_owner ON bot_api_keys (owner_user_id);
