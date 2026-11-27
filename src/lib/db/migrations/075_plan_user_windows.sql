-- 套餐窗口按用户自己的使用计时:用户在某套餐下第一笔有花费的请求开启窗口,窗口到期后
-- 下一笔请求再开启新窗口(与官方 5 小时会话同规则)。这里缓存每个用户×套餐×窗口当前
-- 窗口的起点(ms),由 usage_logs 推导,丢了可以重建。
CREATE TABLE IF NOT EXISTS plan_user_windows (
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  window_key TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, plan_id, window_key)
);
