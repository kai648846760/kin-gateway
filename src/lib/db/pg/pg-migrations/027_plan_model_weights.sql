-- 套餐的模型系数(Opus / Sonnet / Haiku / 其他;Fable 一格仍是 fable_7d_weight):
-- 请求花费 × 系数 = 扣掉的 5 小时 / 7 天额度。已有套餐按默认 1 / 2 / 40 / 1。
ALTER TABLE plans ADD COLUMN IF NOT EXISTS model_weights TEXT;
UPDATE plans SET model_weights = '{"opus":1,"sonnet":2,"haiku":40,"other":1}' WHERE model_weights IS NULL;
-- 这条请求扣套餐时乘的系数(请求当时套餐的设置);为空 = 上线前的旧行,按旧规则算。
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS plan_weight DOUBLE PRECISION;
