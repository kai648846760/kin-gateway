-- 套餐对齐改为「按套餐类型」(Team 高级 / Team 标准 / Max 5x …):同类所有账号的读数一起推算,
-- 结果存在 account_id = 'tier:<类型>' 的行里。series = 参与推算的窗口数,accounts = 参与的账号数。
-- 旧算法(阶段对取最大)系统性偏高,作废旧结果,由新算法从已存读数重算。
ALTER TABLE plan_calibrations ADD COLUMN IF NOT EXISTS series INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plan_calibrations ADD COLUMN IF NOT EXISTS accounts INTEGER NOT NULL DEFAULT 0;
DELETE FROM plan_calibrations;
