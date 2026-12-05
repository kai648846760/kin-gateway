-- Fable 花费在 7 天额度里按几倍扣(每个套餐单独设,默认 3 倍)。
ALTER TABLE plans ADD COLUMN fable_7d_weight REAL NOT NULL DEFAULT 3;
