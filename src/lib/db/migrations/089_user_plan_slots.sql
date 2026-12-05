-- 同一个套餐可以给同一个用户绑多份(比如两个高级版),每份各自的到期时间和额度。
-- slot = 第几份(1 起)。第 1 份的花费仍记在 usage_logs.plan_id = 套餐 id 下,
-- 第 2 份起记成「套餐 id#份数」,所以旧数据不用改。SQLite 改不了主键,重建表。
CREATE TABLE user_plans_slots (
  user_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  slot INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  PRIMARY KEY (user_id, plan_id, slot)
);
INSERT INTO user_plans_slots (user_id, plan_id, slot, position, expires_at)
  SELECT user_id, plan_id, 1, position, expires_at FROM user_plans;
DROP TABLE user_plans;
ALTER TABLE user_plans_slots RENAME TO user_plans;
CREATE INDEX IF NOT EXISTS idx_user_plans_user ON user_plans(user_id, position);
