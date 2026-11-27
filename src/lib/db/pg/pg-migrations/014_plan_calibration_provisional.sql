-- 套餐总额校准分「正式推算」(账号用量增长 ≥5 个百分点,cap_usd)与「初步推算」
-- (1–4 个百分点,provisional_*,只在还没有正式推算时使用)。
ALTER TABLE plan_calibrations ADD COLUMN IF NOT EXISTS provisional_cap_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE plan_calibrations ADD COLUMN IF NOT EXISTS provisional_basis_util DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE plan_calibrations ADD COLUMN IF NOT EXISTS provisional_basis_usd DOUBLE PRECISION NOT NULL DEFAULT 0;
-- 旧校准把读数前 2 分钟内结束的请求排除在外(正是造成用量增长的那些),系统性偏低:清空,用已记录的读数重算。
DELETE FROM plan_calibrations;
