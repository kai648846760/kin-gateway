-- 用户套餐到期时间(ISO 时间串,NULL = 永久)。到期的套餐不再参与门控,
-- 用户名下的套餐全部到期时请求返回 402「套餐已到期」(不会变成不限额)。
ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS expires_at TEXT;
