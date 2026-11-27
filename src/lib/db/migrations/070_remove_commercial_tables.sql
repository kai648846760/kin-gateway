-- Retire the old in-repository commerce tables.  The historical migrations
-- remain immutable for checksum compatibility; this migration removes their
-- data structures from existing SQLite installations as well as new ones.
DROP TABLE IF EXISTS crag_shop_orders;
DROP TABLE IF EXISTS gemini_environment_owners;
DROP TABLE IF EXISTS redeem_codes;

-- This column was only used to scope removed Gemini environments.  SQLite
-- versions shipped with kin-gateway support DROP COLUMN; keep the guard implicit so
-- fresh databases and upgraded databases converge on the same schema.
ALTER TABLE api_keys DROP COLUMN allowed_gemini_envs;
