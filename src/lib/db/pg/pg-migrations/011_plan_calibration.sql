-- 套餐 auto 窗口总额校准改为「按账号 × 窗口」:对齐同一账号的套餐共用一份校准。
-- 读数表:同一窗口(window_reset)内每个不同的已用比例(万分比)记录首次/最后一次见到的时间,
-- 用于按阶段增量反推(总额 ≥ Δ网关花费 ÷ (Δ已用比例 + 读数精度))。
CREATE TABLE IF NOT EXISTS plan_usage_readings (
  account_id TEXT NOT NULL,
  window_key TEXT NOT NULL,
  window_reset BIGINT NOT NULL,
  util_bp INTEGER NOT NULL,
  first_at BIGINT NOT NULL,
  last_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, window_key, window_reset, util_bp)
);
CREATE INDEX IF NOT EXISTS idx_plan_usage_readings_window ON plan_usage_readings(account_id, window_key, window_reset);

-- 校准结果:历史所有样本中最大的下界(网关外用量只会让估算偏低,取最大即最接近真实)。
CREATE TABLE IF NOT EXISTS plan_calibrations (
  account_id TEXT NOT NULL,
  window_key TEXT NOT NULL,
  cap_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  basis_util DOUBLE PRECISION NOT NULL DEFAULT 0,
  basis_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
  window_reset BIGINT NOT NULL DEFAULT 0,
  sample_from BIGINT NOT NULL DEFAULT 0,
  sample_to BIGINT NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, window_key)
);

-- 旧的 plans.cap_*_usd 是「网关花费 ÷ 账号总比例」,把网关外用量算进了分母,系统性偏低且只增不减,作废清零。
UPDATE plans SET cap_5h_usd = 0, cap_7d_usd = 0, cap_fable_usd = 0;
