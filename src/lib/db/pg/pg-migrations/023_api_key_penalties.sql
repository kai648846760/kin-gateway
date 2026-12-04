-- 023_api_key_penalties（SQLite 086 的 Postgres 版） — 风险审计「惩罚」：同一个 Key 在时间窗内累计命中规则里的
-- 错误码达到次数，就封禁这个 Key；再犯按阶梯加重。一行一个 Key：
--   hits      每条规则在当前计数期内的命中时间（JSON，{rule_id: [iso…]}，只留够阈值的条数）
--   offenses  被规则封过几次（决定下一次封多久），管理员解封时可清零
--   banned_at 有值 = 当前这次封禁开始；banned_until 为空 = 永久
CREATE TABLE IF NOT EXISTS api_key_penalties (
  key_id TEXT PRIMARY KEY,
  hits TEXT,
  offenses BIGINT NOT NULL DEFAULT 0,
  banned_at TEXT,
  banned_until TEXT,
  ban_rule_id TEXT,
  ban_reason TEXT,
  ban_request_id TEXT,
  last_hit_at TEXT,
  last_hit_code TEXT,
  last_hit_request_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_key_penalties_banned ON api_key_penalties(banned_at);
