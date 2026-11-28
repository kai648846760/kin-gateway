-- 每条请求用的推理驱动:'interactive'(Claude Code 交互模式,Tui)或 'print'(claude -p,Cli);
-- 非 Claude 槽(GPT / API 直连)为 NULL。
ALTER TABLE usage_logs ADD COLUMN IF NOT EXISTS cli_mode TEXT;
