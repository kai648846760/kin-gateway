# kin-gateway

kin-gateway 是一个自托管、隔离式 AI 网关。它保留虚拟机/容器槽位、OAuth 登录、凭据隔离、代理出口、API 密钥、会话路由和 Anthropic/OpenAI 协议转换等基础能力。

## Claude 驱动边界

每个 Claude 槽位只运行一个长驻的官方 `claude` CLI 进程。控制面只通过槽位私有 Unix socket 把结构化请求交给开源 `kin-worker`，worker 再使用官方 CLI 的 `stream-json` 接口串行驱动该进程：

```text
客户端 → kin-gateway 控制面 → 槽位 worker.sock → 官方 claude CLI → Anthropic
```

worker 为每个槽位创建独立的 `HOME`、`CLAUDE_CONFIG_DIR`、凭据文件、会话目录和网络出口。会话使用官方 `--session-id` / `--resume`，不会把 OAuth token 直接当作 Messages API 客户端，也不会实现 Anthropic Messages API 的替代品。

驱动代码位于 `worker/internal/driver`，可从源码审计和构建。OAuth 网络传输位于 `worker/internal/oauthtransport`，只负责登录、授权码交换和 refresh；推理永远由槽位内的官方 CLI 完成。

## 保留的基础能力

- Docker/KVM 槽位隔离、单槽位独立代理和可选集群节点。
- Anthropic `/v1/messages`、OpenAI Chat/Responses 的协议入口和流式响应。
- OAuth、Setup Token、API key 导入以及凭据刷新；凭据只写入所属槽位目录。
- API key 权限、模型策略、会话粘性、池调度、故障转移、取消和审计日志。
- 面板、受限 Integration API、健康检查和可选 PostgreSQL/Redis。

## 明确移除的内容

仓库不再包含或依赖 CRAG/付费内核、商业订阅、兑换码、商城、Gemini 直连、闭源 wrap/kernel/payload、仿冒 Claude Code 的 UA、billing header、CCH 或 system prompt。也不通过提示词注入来伪装客户端身份。调用方的工具通过 MCP 交给槽内官方 Claude Code，思考与推理强度透传为 CLI 自己的参数。

## 一键安装

```sh
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh \
  | sudo bash -s -- install
```

脚本会安装 Docker（缺少时）、下载最新版本到 `/opt/kin-gateway`、生成 `.env` 里的随机密钥和管理员密码、在本机构建镜像并启动，最后打印面板地址和管理员账号。

更新与自动更新（同样直接用 GitHub 上最新的脚本）：

```sh
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- update                    # 更新到最新版本（健康检查失败自动回滚）
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- update --version v2.1.0   # 指定版本
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- check                     # 有没有新版本
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- auto-update off           # 关闭定时自动更新（默认开，每 6 小时检查）
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- status
```

安装目录不是 `/opt/kin-gateway` 时加 `--dir <目录>`。面板「设置 → 关于」显示的就是这条命令，可以直接复制。安装目录里的 `install.sh` 是同一个脚本，也可以直接执行（`sudo /opt/kin-gateway/install.sh update`）。

面板「设置 → 关于」里的「立即更新」也是同一个流程：面板写更新请求，宿主机上的 `kin-gateway-upgrade.path` 执行 `install.sh update`。

控制面不会读取宿主机的 Claude 配置。请在面板中为每个槽位完成 OAuth 登录或导入受支持的凭据；登录结果只保存在该槽位的隔离目录。

## 从源码构建

```sh
npm ci
pnpm -C web install --frozen-lockfile
npm run build:web
npm run build:worker
npm run build:egress
npm run build:gate
```

Docker 槽镜像安装公开的 `@anthropic-ai/claude-code` 包。也可以通过 `KIN_CLAUDE_EXECUTABLE` 指定已安装的官方 CLI 路径。不要把凭据、`vms/`、`.env` 或生成的 `bin/` 提交到 git。

## 运行与文档

- `docs/DEPLOY.md`：Compose、代理和槽位生命周期。
- `docs/PROTOCOL.md`：控制面到原生 CLI 的请求/会话协议。
- `docs/OAUTH.md`：登录、PKCE、refresh 和凭据隔离。
- `docs/INTEGRATION_API.md`：受限外部集成 API。
- `docs/PANEL_API.md`：面板端点（只包含仍受支持的基础能力）。
- `docs/TELEMETRY.md`：隐私边界和可选遥测。

## 许可证与贡献

请阅读 `LICENSE`。提交代码前运行与你改动相关的 Node、Go 或 web 检查；完整回归由 CI 负责。
