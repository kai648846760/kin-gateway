# Linux ARM64 控制面部署

kin-gateway 的控制面和 `kin-worker` 均从仓库源码构建。ARM64 主机可以原生运行
控制面；需要运行 amd64 槽位时，通过 Docker/QEMU 使用同一套隔离配置。项目不再
下载或安装外部签名载荷、闭源 CLI 或第三方推理内核。

## 支持范围

| 组件 | ARM64 控制面 | amd64 槽位 |
| --- | --- | --- |
| Node.js 控制面 | 原生 | — |
| `kin-worker`、`kin-egress`、`kin-slot-gate` | 原生 Go 构建 | 可按目标架构构建 |
| Docker 槽位 | 原生 ARM64 或 QEMU amd64 | 取决于镜像架构 |
| KVM 槽位 | 需要 `/dev/kvm` 与对应 guest 镜像 | 需要 `/dev/kvm` |

真实请求由开源 `worker/` 驱动通过 OAuth 凭据访问 Anthropic；槽位、网络出口、
凭据目录和 socket 仍由 kin-gateway 的隔离层管理。控制面镜像不包含远程二进制下载步骤。

## 主机要求

- Linux `aarch64`，建议 4K 页内核；
- Docker Engine 20.10+ 与 Compose V2；
- 运行 amd64 槽位时启用 `binfmt_misc` 和 `qemu-x86_64`；
- 运行 KVM 槽位时可读写 `/dev/kvm`；
- 能访问 Node、Go 和基础镜像的构建源。

检查或准备 QEMU handler：

```sh
python3 deploy/prepare-arm64.py --check
python3 deploy/prepare-arm64.py
```

脚本只管理 `qemu-x86_64` handler；失败时会恢复原有注册状态。

## 预构建镜像

安装脚本按 `uname -m` 选择镜像架构：

```sh
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- install   # 安装
curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh | sudo bash -s -- update    # 更新
```

ARM64 镜像内的 Go helper 与控制面来自同一源码版本；不会从 Release 或私有仓库
拉取推理组件。安装目录保留 `.env`、`vms/`、`data/` 和 `bin/`，升级不覆盖这些
持久数据。

## 从源码构建

在仓库根目录准备 `.env` 后执行：

```sh
python3 deploy/init-arm64-env.py
docker compose build kin-gateway
docker compose up -d kin-gateway
```

`deploy/Dockerfile.arm64-control` 使用 ARM64 Go builder 编译 `worker/`、`api-kernel`
和 `redact`，再把产物放入镜像的 `image-bin`。入口脚本启动时将这些文件同步到
挂载的 `bin/`，并检查 `kin-worker`、`kin-egress` 和 `kin-api-kernel` 可执行。

如需源码构建 amd64 槽位，在对应的 amd64 builder 中运行同样的 Go 命令；不要把
一个架构的 ELF 复制到另一架构的 `bin/`。

## 运行检查

```sh
docker compose ps
docker compose logs --tail=100 kin-gateway
docker compose exec kin-gateway node -p process.arch
curl -fsS http://127.0.0.1:8787/health
```

检查控制面能够读取 OAuth 凭据、创建槽位并连接 `kin-worker`。首次请求前确认
代理出口可达 `claude.ai`/Anthropic OAuth 端点；不要在日志中打印 token 或完整请求体。

## 故障处理

- `kin-worker missing`：确认镜像是当前架构并重新执行 `docker compose build`；不要下载
  旧版二进制覆盖 `bin/`。
- amd64 槽位无法启动：运行 `prepare-arm64.py --check`，确认 `binfmt_misc` handler
  已恢复，再检查 Docker 的目标平台。
- 请求返回 `502`：查看槽位的 worker 日志、代理配置和 `worker.sock` 权限；不要重置
  `vms/` 中的凭据文件。
- KVM 槽位失败：确认 `/dev/kvm` 设备权限和 guest 镜像架构，必要时先使用 Docker
  槽位验证控制面配置。

升级前排空正在处理的请求，备份 `.env`、`vms/` 和 `data/`，升级后重复健康检查和
一次实际请求。控制面升级不会改变现有 OAuth 凭据或槽位隔离目录。
