-- 到期套餐自动回收:到期的 user_plans 行被删除,回收记录写在这里。
-- 用户名下套餐全部被回收后仍按「套餐已到期」拦截(不会因为没有套餐而变成不限额),
-- 直到管理员重新分配套餐或明确解除拦截。plans = JSON [{plan_id, name, expires_at}]。
CREATE TABLE IF NOT EXISTS user_plan_lapses (
  user_id TEXT PRIMARY KEY,
  plans TEXT NOT NULL DEFAULT '[]',
  reclaimed_at TEXT NOT NULL
);
