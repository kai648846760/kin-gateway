# 构建与发布

kin-gateway 的控制面、隔离 worker 和官方 Claude CLI 驱动均可从公开源码/公开 npm 包构建。项目不下载或解密闭源 kernel、CRAG、wrap 或商业 payload。

## 依赖

- Node.js 22+
- Go 1.25+
- pnpm 10+
- Docker Engine/Compose（镜像构建）

## 本地构建

```sh
npm ci
pnpm -C web install --frozen-lockfile
npm run build:web
npm run build:worker
npm run build:egress
npm run build:gate
```

构建产物：

| 文件 | 作用 |
| --- | --- |
| `bin/kin-worker` | 槽位内原生 Claude CLI driver 与 OAuth 命令 |
| `bin/kin-egress` | 代理/透明出口隔离 |
| `bin/kin-slot-gate` | 集群节点 socket 转发 |
| `web/dist` | 管理台静态资源 |

`kin-worker serve --config worker.json` 启动 native CLI driver；`kin-worker oauth ...` 只执行 OAuth 登录/换票/refresh。不要为推理构建或恢复其他 worker。

## 官方 Claude CLI

Docker 槽镜像通过 npm 安装 `@anthropic-ai/claude-code`。版本由 Dockerfile 固定，升级时同步检查官方 CLI 的公开参数兼容性。源码部署可设置 `KIN_CLAUDE_EXECUTABLE` 或 `CLAUDE_CODE_EXECUTABLE` 指向已验证的官方 `claude` 可执行文件。

worker 启动参数仅使用官方公开选项：`--print`、`--input-format stream-json`、`--output-format stream-json`、`--session-id`/`--resume` 以及权限模式。网关不编译、打包或修改 Claude Code 本体。

## 镜像构建

```sh
docker compose build kin-gateway
docker compose up -d
```

`Dockerfile` 和 `deploy/Dockerfile.arm64-control` 在镜像内直接编译 `worker/`、`api-kernel` 和 `redact`。所有依赖都来自 lockfile、发行版包或公开 npm 模块；构建不执行远程 payload 下载。

## 版本与发布

应用版本来自根目录 `VERSION`。发布前在干净 checkout 中运行 Node 语法检查、Go build/vet、web build，并生成对应容器镜像。发布资产只包含源码构建的 `kin-worker`、`kin-egress`、`kin-slot-gate` 和 web/control-plane 镜像；不上传凭据、槽位目录或第三方闭源二进制。

## 验证

```sh
node --check src/server.mjs
npm run build:worker
go vet ./worker/...
pnpm -C web build
```

本地没有 Go 工具链时可跳过 Go 命令，由 CI 执行。按用户要求，普通开发不需要运行完整回归；改动 driver、OAuth 或协议时应至少运行相应的单元/语法检查。
