# 遥测与隐私

kin-gateway 的核心推理路径不依赖遥测。每个槽位只运行控制面要求的官方 `claude` CLI 和开源 `kin-worker`；网关不会伪造客户端 telemetry、硬件指纹、billing header 或 CCH。

## 默认行为

- 控制面只记录调度、延迟、状态码、usage 汇总和脱敏错误。
- OAuth token、API key、Cookie、内部 token、完整 Authorization header 和请求正文默认不写日志。
- worker 的 `/internal/v1/telemetry/*` 端点仅用于兼容控制面健康检查；当前 native CLI 驱动不上传外部 telemetry。
- 槽位的 `HOME`、配置目录、会话记录和网络出口彼此隔离。

## 可选运行指标

管理员可以在面板或环境变量中开启本地运行指标，用于排障和容量规划。指标只包含：

- worker/CLI 是否存活、启动时间、活动请求数、队列深度；
- 请求耗时、首事件耗时、终止原因和响应 usage；
- OAuth 凭据是否存在、是否临近过期（不含 token 值）；
- 代理连通性与槽位调度状态。

指标写入控制面数据库或本地日志，不发送到第三方服务。部署方如需集中收集，应自行配置日志转发并遵守本地隐私政策。

## 数据保留与清理

请求日志、usage 汇总和 worker 会话标记按控制面配置的保留期清理。删除 VM 时同步删除其私有凭据、socket token、会话标记和本地遥测文件。备份 `vms/` 或 `data/` 前请确认其中可能包含个人信息和加密凭据元数据。

## 排障原则

请先查看 `/health`、槽位 worker 日志和代理状态，再决定是否重启单个槽位。不要通过抓包、伪造 header、注入 system prompt 或复制其他槽位的 `HOME` 来“修复”遥测问题；这些做法会破坏官方 CLI 的隔离边界。
