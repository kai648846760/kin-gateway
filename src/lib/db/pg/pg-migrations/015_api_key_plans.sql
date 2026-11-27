-- 密钥绑定套餐:JSON 数组,空 = 可用所属用户的全部套餐;非空 = 只消耗所选套餐的额度
-- (按用户的套餐顺序依次扣减,每次请求只归属一个套餐)。
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS plan_ids TEXT NOT NULL DEFAULT '[]';
