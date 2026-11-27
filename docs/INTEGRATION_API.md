# 通用集成 API（`/api/integration/v1`）

集成 API 为外部控制面和运维脚本提供受限的基础管理能力。它与 `/api/panel/*` 和 `/v1/*` 隔离，使用单独的 `sk-int-*` 令牌和细粒度 scope。默认只接受本机回环连接；跨主机部署建议使用 SSH 隧道。

## 鉴权与网络

令牌可通过 `X-Integration-Token`、`Authorization: Bearer` 或 `X-API-Key` 发送。管理员可在 `/api/panel/integration/*` 创建、轮换和吊销令牌；明文只在创建时返回一次。集成令牌不能访问面板、推理端点、shell、集群 SSH 或凭据 reveal。

远程访问必须显式设置 `KIN_INTEGRATION_ALLOW_REMOTE=1`，并配置 `KIN_INTEGRATION_ALLOWED_IPS` 和 TLS 反向代理。生产环境不要直接暴露 Node 端口或槽位 worker socket。

## Scope

| Scope | 能力 |
| --- | --- |
| `overview:read` | 脱敏健康、并发和队列摘要 |
| `vms:read` / `vms:write` | 列出、创建、启动、停止、删除 Claude 槽位 |
| `credentials:write` | 生成 OAuth URL、换码、导入凭据 |
| `proxies:read` / `proxies:write` | 查看、导入、探活、绑定和删除代理 |
| `endpoints:read` / `endpoints:write` | 管理已配置的官方 API key 渠道（响应脱敏） |
| `keys:read` / `keys:write` | 管理受限推理 API key |
| `keys:global` | 可选高危 scope，允许创建未绑定资源的平台 key |

## 端点

所有响应使用 `{ "ok": true, "data": ... }` 或 `{ "ok": false, "error": { "code", "message" } }`。

| 方法 | 路径 | Scope |
| --- | --- | --- |
| `GET` | `/ping`、`/meta` | 任意有效令牌 |
| `GET` | `/overview`、`/dashboard` | `overview:read` |
| `GET`/`POST` | `/vms` | `vms:read` / `vms:write` |
| `GET`/`DELETE` | `/vms/:id` | `vms:read` / `vms:write` |
| `POST` | `/vms/:id/start`、`/vms/:id/stop` | `vms:write` |
| `POST` | `/vms/import` | `credentials:write` |
| `POST` | `/vms/:id/oauth/auth-url`、`/vms/:id/oauth/exchange` | `credentials:write` |
| `GET`/`POST`/`PATCH`/`DELETE` | `/api-endpoints[/:id]` | `endpoints:read` / `endpoints:write` |
| `POST`/`DELETE` | `/api-endpoints/:id/keys[/:keyId]` | `endpoints:write` |
| `GET` | `/proxies` | `proxies:read` |
| `POST` | `/proxies/import`、`/proxies/:id/probe`、`/proxies/:id/bind`、`/proxies/:id/unbind` | `proxies:write` |
| `DELETE` | `/proxies/:id` | `proxies:write` |
| `GET`/`POST`/`PATCH`/`DELETE` | `/api-keys[/:id]` | `keys:read` / `keys:write` |

所有写入接口只接受源码中定义的白名单字段，并校验 owner/resource 归属。上游 API key、OAuth token 和代理密码永不通过集成 API 返回。

## 管理员配置

管理员接口：

- `GET/PUT /api/panel/integration/config`：开关、远程访问和 IP 白名单；
- `GET/POST/PATCH/DELETE /api/panel/integration/tokens[/:id]`：令牌生命周期。

环境变量 `KIN_INTEGRATION_ENABLED`、`KIN_INTEGRATION_ALLOW_REMOTE`、`KIN_INTEGRATION_ALLOWED_IPS`、`KIN_INTEGRATION_AUTH_HEADER` 可用于引导配置。不要把集成令牌写入仓库或日志。
