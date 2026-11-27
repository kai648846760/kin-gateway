-- 2.0 套餐(plan):取代「租户自建 VM 配额 + VM 分配给租户」。
-- 套餐给用户提供 5 小时 / 7 天额度上限:
--   mode_* = 'fixed' → limit_* 为美元花费上限;
--   mode_* = 'auto'  → account_id_* 指定账号,可用额度与该账号的对应窗口完全对齐。
ALTER TABLE users DROP COLUMN IF EXISTS vm_create_quota;

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  mode_5h TEXT NOT NULL DEFAULT 'fixed',
  limit_5h REAL NOT NULL DEFAULT 0,
  account_id_5h TEXT NOT NULL DEFAULT '',
  mode_7d TEXT NOT NULL DEFAULT 'fixed',
  limit_7d REAL NOT NULL DEFAULT 0,
  account_id_7d TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plans_name_active ON plans(name) WHERE deleted_at IS NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS plan_id TEXT;
