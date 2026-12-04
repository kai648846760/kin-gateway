-- 087_keylogs_ip_guard — 公开的「Key 用量查询」页（/console#/apikeylogs）防试 Key：
-- 每个 IP 一行（IPv6 按 /64 算一个）。
--   fails         当前计数期内输错 API Key 的次数（计数期从 first_fail_at 起 24 小时）
--   banned_until  有值且晚于现在 = 这个 IP 被封，查询页的所有接口都拒绝它
-- 只封查询页，不影响这个 IP 调用 API。
CREATE TABLE IF NOT EXISTS keylogs_ip_guard (
  ip TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  first_fail_at TEXT,
  last_fail_at TEXT,
  banned_at TEXT,
  banned_until TEXT,
  user_agent TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_keylogs_ip_guard_updated ON keylogs_ip_guard(updated_at);
-- 按 Key 查日志、做统计用已有的 idx_reqlog_key（001 建在 request_logs 上，改名后在
-- usage_logs(api_key_id, created_at DESC)）。不要再建一份同样的索引。
