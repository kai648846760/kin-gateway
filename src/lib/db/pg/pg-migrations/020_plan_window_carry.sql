-- 迁移结转:从其他系统(vm2api)迁来的用户,当前窗口在迁移那一刻已用的比例。
-- carry_ratio = 0..1;carry_from = 迁移时刻(ms),之后的花费照常累加,之前的花费由
-- carry_ratio 代表(不重复计算)。只对 started_at 对应的那个窗口有效,窗口滚动时清零。
ALTER TABLE plan_user_windows ADD COLUMN IF NOT EXISTS carry_ratio DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE plan_user_windows ADD COLUMN IF NOT EXISTS carry_from BIGINT;
