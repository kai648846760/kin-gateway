# 面板 API（基础能力）

面板 API 由 Node 控制面提供，默认需要管理员/租户会话或 `KIN_API_KEY`。响应统一为 JSON；错误包含稳定的 `code` 和人类可读的 `message`。具体字段以当前源码的 route handler 为准。

## 健康与总览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 服务、数据库和关闭状态；排空时返回 503 |
| `GET` | `/api/panel/dashboard` | 脱敏总览、并发、队列、代理和 usage 摘要 |
| `GET` | `/api/panel/overview` | 面板首页所需的槽位摘要 |

## 槽位生命周期

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/panel/vms` | 列出可见槽位和调度状态 |
| `POST` | `/api/panel/vms/create` | 创建隔离 Docker/KVM/本机槽位 |
| `GET` | `/api/panel/vms/:id` | 详情、worker 健康、代理和 usage |
| `DELETE` | `/api/panel/vms/:id` | 停止并删除槽位及其私有运行目录 |
| `POST` | `/api/panel/vms/:id/start` | 启动槽位和 native CLI worker |
| `POST` | `/api/panel/vms/:id/stop` | 排空后停止槽位 |
| `POST` | `/api/panel/vms/:id/reload` | 重新加载 worker 配置/进程 |
| `POST` | `/api/panel/vms/:id/test-chat` | 通过同一真实推理路径执行管理员测试请求 |

槽位不会共享 `HOME`、`CLAUDE_CONFIG_DIR`、凭据、socket 或代理。创建/更新接口不接受 CRAG、license、subscription、kernel payload 或闭源组件字段。

## OAuth 与账号

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/panel/vms/:id/oauth/generate-auth-url` | 生成官方 OAuth/PKCE 授权 URL |
| `POST` | `/api/panel/vms/:id/oauth/exchange-code` | 用授权码换取凭据并写入槽位 |
| `POST` | `/api/panel/vms/import` | 导入 OAuth JSON、Setup Token、Cookie 或 API key |
| `POST` | `/api/panel/vms/:id/oauth/refresh` | 在槽位出口刷新凭据，不返回 token |
| `GET` | `/api/panel/vms/:id/oauth` | 脱敏凭据状态、邮箱/组织和过期时间 |

OAuth transport 只用于登录、换码和 refresh；所有 Claude 推理由槽位内官方 CLI 完成。面板不会返回 access/refresh token，也不会主动调用旧的 usage/profile API。

## 代理与集群

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET`/`POST` | `/api/panel/proxies`、`/api/panel/proxies/import` | 查看和导入 SOCKS5/HTTP 代理（凭据脱敏） |
| `POST` | `/api/panel/proxies/:id/probe` | 从控制面或槽位出口探活 |
| `POST` | `/api/panel/proxies/:id/bind`、`/unbind` | 绑定/解绑槽位 |
| `DELETE` | `/api/panel/proxies/:id` | 删除未使用代理 |
| `GET` | `/api/panel/cluster/nodes` | 集群节点状态和槽位摘要 |
| `POST` | `/api/panel/cluster/nodes` | 注册受信节点（SSH 凭据只存服务端） |

生产环境应把面板放在 TLS 反向代理后，不暴露 Docker socket、worker socket 或代理密码。

## 模型、路由与密钥

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET`/`PUT` | `/api/panel/routing` | 会话粘性、池调度、超时和并发设置 |
| `GET`/`PUT` | `/api/panel/model-policy` | 模型白名单和协议策略 |
| `GET` | `/api/panel/models` | 当前策略允许的模型 |
| `GET`/`POST`/`PATCH`/`DELETE` | `/api/panel/api-keys[/:id]` | 受限推理 key（只在创建时返回明文） |
| `GET`/`POST`/`PATCH`/`DELETE` | `/api/panel/api-endpoints[/:id]` | 明确配置的第三方 API 渠道（密钥脱敏） |
| `GET` | `/api/panel/usage`、`/api/panel/billing` | 已记录的请求/usage 汇总；不是实时额度探测 |

`category=oauth` 的 Claude key 只调度 native CLI 槽位；`category=api` 只调度管理员配置的第三方 API endpoint。网关不会根据订阅名称、Fable/Max/Pro 或价格套餐选择槽位。

## Integration API 与权限

外部自动化请使用独立的 `/api/integration/v1`，而不是复用面板 Cookie。见 [INTEGRATION_API.md](INTEGRATION_API.md)。所有资源操作执行 owner/resource 双向校验；未绑定资源的租户 key 默认拒绝。

## 已移除端点

以下历史端点不再提供，调用会返回 404/410：CRAG license、CRAG shop/orders、subscription/redeem、Gemini environments、wrap/kernel payload 下载和闭源 Claude Code 更新。客户端应迁移到 native CLI 槽位、OAuth 导入和普通模型策略接口。
