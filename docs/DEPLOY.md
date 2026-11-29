# 部署

kin-gateway 推荐使用 Docker Compose。控制面、隔离槽位以及 Anthropic 转发 worker 都
由本仓库源码构建；运行时不下载外部签名载荷或闭源 CLI。

## 运行环境

Ubuntu 24.04 或 Debian 12、Docker Engine 20.10+、Compose V2，以及能够访问
Anthropic OAuth 端点的网络。KVM 槽位还需要宿主机可读写 `/dev/kvm`；没有 KVM 时
使用 Docker 槽位即可。

至少设置以下变量（保存于权限 `0600` 的 `.env`，不要提交到 git）：

```dotenv
KIN_API_KEY=随机生成的长字符串
KIN_ADMIN_PASSWORD=管理面板密码
KIN_DB_SECRET=随机生成的数据库密钥
```

可选的 PostgreSQL、Redis、HTTP/SOCKS5 代理变量见 `.env.example`。控制面不能直接
读取宿主机的 Claude Code 配置；登录流程生成的 OAuth 凭据只写入对应槽位的隔离
目录。

## 安装脚本（推荐）

```sh
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- install   # 安装
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- update    # 更新
```

脚本把最新版本检出到 `/opt/kin-gateway`、生成 `.env` 里的随机密钥、在本机构建镜像（不从镜像仓库拉取）并启动。

## 手动 Docker Compose

镜像在本机构建，不发布到镜像仓库。手动部署时必须和安装脚本用同一组 compose 文件——
只用 `docker-compose.yml` 时 PostgreSQL / Redis 会落在另一组命名卷上（空库）：

```sh
git clone --branch "$(git ls-remote --tags --refs https://github.com/kai648846760/kin-gateway.git 'v*' | awk -F/ '{print $3}' | sort -V | tail -n1)" \
  https://github.com/kai648846760/kin-gateway.git /opt/kin-gateway
cd /opt/kin-gateway
cp .env.example .env && chmod 600 .env   # 填好 KIN_API_KEY、KIN_DB_SECRET、POSTGRES_PASSWORD 等
printf 'COMPOSE_PROJECT_NAME=kin-gateway\nCOMPOSE_FILE=docker-compose.yml:docker-compose.build.yml:docker-compose.local.yml\n' >> .env
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/health
```

保留安装目录中的 `.env`、`vms/`、`data/` 和 `bin/`。升级不会删除槽位、OAuth 凭据
或代理配置，也不会覆盖非空环境变量。

### 容器组成

| 容器 | 用途 |
| --- | --- |
| `kin-gateway` | Node.js 控制面、面板和 API 路由 |
| `kin-gateway-postgres` | 可选 PostgreSQL 数据库 |
| `kin-gateway-redis` | 可选 Redis 缓存（不可用时降级到本地缓存） |
| `kin-<slot>` | 每个运行中的隔离槽位，一个开源 `kin-worker` 实例 |

槽位不共享进程、家目录或凭据。`kin-worker` 通过 Unix socket 接收控制面转发的
Anthropic Messages 请求；`kin-egress` 负责按槽位代理出口，`kin-slot-gate` 负责
启动准入和生命周期信号。

## 从源码构建

安装 Node.js 22、Go 1.25、Python 3 和 pnpm 后：

```sh
npm ci
pnpm -C web install --frozen-lockfile
npm run build:web
npm run build:worker
npm run build:egress
npm run build:gate
docker compose build kin-gateway
docker compose up -d kin-gateway
```

`Dockerfile` 和 `deploy/Dockerfile.arm64-control` 都直接编译 `worker/`、`api-kernel`
和 `redact`。构建不会执行远程载荷下载步骤；输出只来自当前 checkout。

ARM64 主机需要先运行：

```sh
python3 deploy/prepare-arm64.py --check
```

详见 [ARM64.md](ARM64.md)。

## 账号与请求

首次登录可在面板导入 OAuth 凭据，或使用保留的 OAuth 登录辅助命令。控制面将凭据
写入槽位私有目录，并向 worker 提供短期内部 token；外部 API key 只授予面板允许的
路由。请求路径为：

```text
客户端 → Node 控制面 → 隔离槽位 worker.sock → Anthropic OAuth 端点
```

可在 `routing.json` 或面板中为槽位设置 SOCKS5/HTTP 代理。生产环境建议限制控制面
仅监听回环地址，再通过反向代理提供 TLS；不要暴露 worker socket 或 Docker socket。

## 健康检查与日志

```sh
docker compose ps
docker compose logs --tail=100 kin-gateway
docker compose exec kin-gateway node -p process.arch
curl -fsS http://127.0.0.1:8787/health
```

面板的槽位详情会显示 worker 的健康、身份和最近错误。遇到 `502` 时先确认代理
出口、`worker.sock` 权限及 OAuth 凭据有效期；不要删除 `vms/<slot>` 目录来“修复”
凭据问题。请求日志默认只保存脱敏元数据，调试时仍不要复制完整 Authorization 头。

## 更新与回滚

升级前先排空长请求并备份 `.env`、`data/`、`vms/` 和 `routing.json`：

```sh
docker compose pull
docker compose up -d --remove-orphans
curl -fsS http://127.0.0.1:8787/health
```

源码部署在干净 checkout 中更新后重建镜像。若新版本启动失败，恢复上一版本镜像
并使用相同持久目录；不要用旧数据库覆盖已经写入新字段的数据。控制面升级只替换
worker 可执行文件和 Node 代码，不会重置槽位家目录、OAuth 刷新 token 或代理身份。

## 本机 Node（可选）

用于调试或 systemd 部署：

```sh
npm ci
pnpm -C web install --frozen-lockfile
npm run build:web
npm run build:worker && npm run build:egress && npm run build:gate
node src/server.mjs
```

可使用 `deploy/kin-gateway.service` 作为 systemd 模板。生产环境请为服务设置独立用户、
`KIN_PROJECT_ROOT` 和 `KIN_DATA_DIR`，并通过防火墙限制面板端口。

## 常见问题

- **worker 缺失**：确认 `bin/kin-worker`、`bin/kin-egress` 和 `bin/kin-slot-gate` 是
  当前架构的可执行文件，重新运行对应 `npm run build:*`。
- **槽位无法启动**：检查 Docker daemon、内存限额、代理出口和 `worker.sock`；KVM
  还需检查 `/dev/kvm`。
- **OAuth 失败**：重新执行登录/刷新流程，确认系统时间、代理和 Anthropic 端点可达；
  不要把 refresh token 粘贴到工单或日志。
- **端口冲突**：每个安装目录只运行一个控制面；停止旧 Compose 项目后再启动新的，
  不要仅修改 HTTP 端口让两个实例共享 `vms/` 或 `data/`。
