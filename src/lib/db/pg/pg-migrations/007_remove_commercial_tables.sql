-- Retire the old in-repository commerce tables and Gemini key scope.
DROP TABLE IF EXISTS crag_shop_orders;
DROP TABLE IF EXISTS gemini_environment_owners;
DROP TABLE IF EXISTS redeem_codes;
ALTER TABLE api_keys DROP COLUMN IF EXISTS allowed_gemini_envs;
