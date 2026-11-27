# 文档

- [DEPLOY.md](DEPLOY.md) — 安装与升级（含根目录 `install.sh` 一键安装 / 更新 / 自动更新）
- [托管节点内核排障与验收](managed-kernel-troubleshooting.md) — 控制面连接、单槽重装、Claude CLI 版本与账号状态检查
- [nginx-shell.md](nginx-shell.md) — 集群 / 槽运维终端 WebSocket 连不上时查 nginx Upgrade
- [DEVELOPMENT.md](DEVELOPMENT.md) — 分支（dev 开发 / main 发布）、工作树、验证、CI 触发与发版流程
- [开发验证与 CI](../README.md#开发验证与-ci) — 核心集、指定测试文件、按目录触发与手动全量 / ARM 检查
- [FORMAT.md](FORMAT.md) — 仅格式化改动文件；手动全量 CI 使用同一套 Biome / gofmt / Prettier 配置（LF）
- [API.md](API.md) — `/v1`
- [RISK.md](RISK.md) — 封控拦截（蒸馏 → 硬正则 → 拒答缓存 → 决策模型 → 放行出站）
- [PANEL_API.md](PANEL_API.md) — 管理台 API
- [INTEGRATION_API.md](INTEGRATION_API.md) — 通用外部集成 API（`/api/integration/v1`，独立令牌、细粒度权限与回环/SSH 安全接入）
- [redaction/README.md](redaction/README.md) — 可启停内容脱敏：默认关闭；helper 未就绪时阻断，不发明文
- 抄本：[deploy/env.example](deploy/env.example) · [deploy/kin-gateway.service](deploy/kin-gateway.service)

总览：[README](../README.md)。版本：[CHANGELOG.md](../CHANGELOG.md)


GitHub：[@kai648846760](https://github.com/kai648846760)
