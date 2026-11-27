# 请求与原生 Claude CLI 协议

本文描述 kin-gateway 当前唯一的 Claude 推理路径。控制面负责鉴权、协议转换、调度和隔离；槽位内的开源 Go worker 负责启动并驱动官方 `claude` 可执行文件。仓库不实现 Anthropic Messages API，也不仿造 Claude Code 的请求头或 system prompt。

## 数据流

```text
外部请求
  → Node 控制面（鉴权、策略、协议转换、调度）
  → 槽位私有 Unix socket `/.../worker.sock`
  → `kin-worker serve --config worker.json`
  → 官方 `claude --print --input-format stream-json --output-format stream-json`
  → 官方网络客户端
```

每个槽位都有独立的进程、`HOME`、`CLAUDE_CONFIG_DIR`、`.credentials.json` 别名、会话标记和代理出口。socket 由内部 token 认证，不能暴露给公网。

## Worker API（内部）

worker 只接受带 `X-Kin-Internal-Token`（或兼容的 `X-Internal-Token`）的本地请求：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health`、`/internal/health` | CLI、凭据和 worker 状态 |
| `GET` | `/internal/identity` | 脱敏运行时身份 |
| `POST` | `/internal/v1/messages` | 发送一个 Anthropic 兼容请求；worker 转换为 CLI 输入 |
| `POST` | `/internal/v1/cancel` | 取消指定 `request_id` |
| `POST` | `/internal/v1/messages/count_tokens` | 当前返回 `unsupported_capability` |
| `GET` | `/internal/oauth/usage`、`/internal/oauth/profile` | 当前返回 `unsupported_capability`；额度只被动记录已完成响应 |

请求 body 是内部 envelope：`{ body, request_id, session_id, stream }`。`body` 保存控制面完成的 Anthropic 结构。worker 不把工具调用拼成 prompt；遇到尚未桥接的外部工具能力时返回明确错误。

## 原生会话

首次使用会话时 worker 生成确定性的 UUID，并以 `--session-id` 启动 CLI。成功完成一轮后，仅在槽位私有配置目录写入该 UUID；worker 重启时使用官方 `--resume`。同一会话串行写入 CLI stdin，不在 Node 侧复刻会话状态。

CLI 启动参数固定为官方公开选项：

```text
--print --input-format stream-json --output-format stream-json
--include-partial-messages --verbose
--permission-mode dontAsk
--setting-sources user,project,local
```

模型和调用方明确提供的 system 文本可作为 `--model`、`--append-system-prompt` 传入；网关不会添加“你是 Claude Code”、billing、CCH、Stainless/UA 或其它身份文本。

## 凭据与环境

- OAuth/Setup Token/API key 由面板登录或导入流程写入槽位凭据文件。
- OAuth transport 仅执行登录、授权码交换和 refresh；它不发送 `/v1/messages`。
- API key 模式由官方 CLI 自己读取 `ANTHROPIC_API_KEY`；OAuth 模式由官方 CLI 读取 `CLAUDE_CONFIG_DIR/.credentials.json`。
- worker 过滤继承环境变量，显式设置 `HOME`、`CLAUDE_CONFIG_DIR` 和代理变量，避免跨槽位泄漏。

## 流式与错误

CLI `stream_event` 被转换为内部 SSE；终态 `result` 决定成功、usage 和 stop reason。客户端取消会终止对应 CLI 会话；CLI 退出、凭据缺失、代理失败和不支持的能力都会映射为结构化错误，不会自动改走 OAuth token 直连。

## 模型与能力

模型列表来自控制面策略和管理员配置，不从 Anthropic `/v1/models` 伪造目录。`count_tokens`、外部 tools、MCP/ACP、额度查询等尚未由原生 CLI connector 暴露的能力必须显式返回 `unsupported_capability`。后续实现应继续调用官方 CLI 或其公开扩展点，不能新增 HTTP 模拟层。

## 安全边界

槽位目录和 socket 权限至少为用户私有；内部 token 通过文件传递且不返回 API 响应。控制面只监听配置的服务端口，生产部署应使用 TLS 反向代理并禁止公网访问 worker socket/Docker socket。日志默认脱敏，不记录 OAuth refresh token、API key 或完整 Authorization header。
