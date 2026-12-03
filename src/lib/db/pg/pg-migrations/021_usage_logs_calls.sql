-- 一轮里每次上游调用各自的用量（JSON 数组：input_tokens 未缓存部分、cache_read_input_tokens、output_tokens）。
-- Codex / Antigravity 槽位一轮常调用模型多次，长上下文价按单次调用的提示长度判断；
-- 重新计价时也读它。只有两次以上的调用才记，其余为 NULL。
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS usage_calls TEXT;
