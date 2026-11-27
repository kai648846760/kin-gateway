# OAuth 与凭据生命周期

kin-gateway 保留 Claude Code 官方 OAuth 登录方式，但不把 OAuth 凭据当作 Anthropic Messages API 的替代客户端。推理始终由对应槽位内的官方 `claude` CLI 进程执行。

## 支持的流程

1. 面板为槽位生成官方授权 URL（PKCE）。
2. 用户在浏览器完成登录并返回授权码。
3. 控制面通过 `kin-worker oauth` 的 OAuth transport 交换短期 access/refresh 凭据。
4. 凭据以最小权限写入槽位私有 `credentials.json`，并由 worker 链接为官方 CLI 读取的 `.credentials.json`。
5. access token 临近过期时，控制面在该槽位代理出口执行 refresh；刷新结果原子写回同一文件。

Cookie 登录、Setup Token 和 OAuth JSON 导入沿用现有面板接口。导入不会把凭据写入全局环境或共享目录；删除槽位时按现有生命周期清理其凭据。

## 网络边界

OAuth transport（`worker/internal/oauthtransport`）只允许：

- OAuth 授权 URL 所需的组织/授权请求；
- PKCE code exchange；
- refresh token 换取新 access token。

它不处理 `/v1/messages`、`/v1/models`、`count_tokens` 或任何推理请求。推理网络连接由槽位内官方 CLI 创建，并受该槽位的 SOCKS5/HTTP/透明出口约束。

## 文件与权限

典型槽位目录如下：

```text
vms/<slot>/
├── credentials.json          # 控制面维护，0600
├── worker.json               # socket、代理、CLI 路径等配置
└── run/
    ├── worker.sock           # Unix socket
    └── internal.token        # worker 认证 token，0600
```

worker 将 `CLAUDE_CONFIG_DIR` 指向槽位专属目录，并在其中创建 `.credentials.json` 相对链接。每个槽位的 `HOME`、会话标记和 CLI 进程均独立；不要手工把同一凭据目录挂载到多个槽位。

## 刷新失败

- `oauth_expired` / `oauth_revoked`：要求用户重新授权，不会回退为匿名或共享凭据。
- `proxy_required` / `proxy_unreachable`：修复槽位代理或显式选择透明出口。
- `invalid_grant`：确认系统时间、refresh token 是否已被其他客户端轮换，然后重新完成授权。
- CLI 报 credential 错误：检查 `credentials.json` 权限、`.credentials.json` 链接和 `CLAUDE_CONFIG_DIR`，不要删除整个槽位目录。

`GET /api/panel/vms/:id/oauth` 等状态接口只返回脱敏元数据（凭据类型、过期时间、邮箱/组织标识）；不会返回 access/refresh token。

## 额度与模型信息

官方 CLI connector 不主动调用旧的 OAuth usage/profile/count-token API。网关可以展示已经记录的响应 usage 或缓存数据，但不会把历史额度探测当作推理成功，也不会根据套餐名称、Fable/Max/Pro 等商业字段做路由决策。
