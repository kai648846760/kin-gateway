# 槽位与原生 CLI 排障

当前版本只有开源 native CLI 驱动。旧的 CRAG、付费内核、注册码和闭源 payload 不再是有效配置；遇到这些字段时应迁移或删除，而不是尝试续期或下载旧包。

## 快速检查

```sh
curl -fsS http://127.0.0.1:8787/health
docker compose ps
docker compose logs --tail=100 kin-gateway
```

在槽位目录确认：

```text
worker.json                 # VMID、socket、代理和 CLI 路径
credentials.json            # 0600，凭据存在且未过期
run/worker.sock             # Unix socket
run/internal.token          # 仅控制面和 worker 可读
```

worker 健康响应应包含 `engine: "native-claude-cli"`、`dataplane: "native-cli"` 和 `execution_mode: "claude_code_cli"`。`claude_executable` 必须指向官方 `claude`，不是旧的 wrap、kernel 或脚本替代品。

## 常见错误

| 现象 | 检查 |
| --- | --- |
| `worker_socket_missing` | 槽位是否启动、`run/worker.sock` 权限和 worker 日志 |
| `credential` 未就绪 | 重新完成 OAuth/Setup Token 导入，检查 `CLAUDE_CONFIG_DIR/.credentials.json` 链接 |
| `proxy_required` | 为该槽位绑定 SOCKS5/HTTP 代理，或显式启用透明出口 |
| `start Claude CLI` 失败 | 检查 `KIN_CLAUDE_EXECUTABLE`、执行权限和官方 CLI 安装 |
| `unsupported_capability` | 当前 native connector 尚未桥接该功能；不要回退到 Messages API 直连 |
| 流式中断 | 查看 CLI stderr、代理超时和 `request_id`；控制面会清理对应 CLI 进程 |

## 升级

升级控制面和槽位镜像后，先排空在途请求，再逐槽重启 worker。升级不会覆盖 `vms/`、OAuth 凭据或代理配置。Docker 镜像中的官方 CLI 版本由 Dockerfile 固定；自定义安装可通过 `KIN_CLAUDE_EXECUTABLE` 指向已验证版本。

不要恢复 CRAG 目录、旧 `share/wrap-cli`、加密 payload 或商业授权文件；它们已从运行时移除。
