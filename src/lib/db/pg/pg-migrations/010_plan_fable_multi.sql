-- 套餐第三窗口 Fable(usage-credits 模型,独立额度):mode_fable = 'off' 表示未配置,
-- fable 模型请求回退 5h/7d 门控;'fixed'/'auto' 与 5h/7d 同语义(auto 对齐账号 extra_usage)。
ALTER TABLE plans ADD COLUMN IF NOT EXISTS mode_fable TEXT NOT NULL DEFAULT 'off';
ALTER TABLE plans ADD COLUMN IF NOT EXISTS limit_fable REAL NOT NULL DEFAULT 0;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS account_id_fable TEXT NOT NULL DEFAULT '';
ALTER TABLE plans ADD COLUMN IF NOT EXISTS cap_fable_usd REAL NOT NULL DEFAULT 0;

-- 一个用户可绑定多个套餐:关联表替代 users.plan_id,花费按归属套餐排队累计。
CREATE TABLE IF NOT EXISTS user_plans (
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, plan_id)
);
CREATE INDEX IF NOT EXISTS idx_user_plans_user ON user_plans(user_id, position);
INSERT INTO user_plans (user_id, plan_id, position)
  SELECT id, plan_id, 0 FROM users WHERE plan_id IS NOT NULL AND plan_id <> ''
  ON CONFLICT (user_id, plan_id) DO NOTHING;
ALTER TABLE users DROP COLUMN IF EXISTS plan_id;

-- 多套餐排队:每个请求记录归属套餐,套餐预算只统计归属到它的花费。
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS plan_id TEXT;
CREATE INDEX IF NOT EXISTS idx_usage_logs_user_plan_time ON usage_logs(user_id, plan_id, created_at);
