-- 「入站准入 → 仅允许 Claude Code 家族请求」的判定，每个请求一行都写：
-- family/tier/reasons（如 claude-code/claude-code-direct、third-party/third-party (clone:opencode)）。
-- 开关关着也写，用来在真实流量上核对规则有没有误判；不参与任何筛选。
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS inbound_family TEXT;
