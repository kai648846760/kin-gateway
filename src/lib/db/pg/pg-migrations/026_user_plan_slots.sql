-- 同一个套餐可以给同一个用户绑多份(比如两个高级版),每份各自的到期时间和额度。
-- slot = 第几份(1 起)。第 1 份的花费仍记在 usage_logs.plan_id = 套餐 id 下,
-- 第 2 份起记成「套餐 id#份数」,所以旧数据不用改。
ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS slot INTEGER NOT NULL DEFAULT 1;
ALTER TABLE user_plans DROP CONSTRAINT IF EXISTS user_plans_pkey;
ALTER TABLE user_plans ADD CONSTRAINT user_plans_pkey PRIMARY KEY (user_id, plan_id, slot);
