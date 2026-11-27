-- auto 套餐改为「反推账号窗口美元总额,作为用户美元预算」:
-- cap_*_usd 持久化历史最大估算(已用金额 ÷ 官方已用比例),只增不减。
ALTER TABLE plans ADD COLUMN IF NOT EXISTS cap_5h_usd REAL NOT NULL DEFAULT 0;
ALTER TABLE plans ADD COLUMN IF NOT EXISTS cap_7d_usd REAL NOT NULL DEFAULT 0;
