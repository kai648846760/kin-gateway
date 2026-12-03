# 推理路径

## 目标

kin-gateway 的 Claude 推理必须进入槽位内的真实官方 `claude` CLI。Node 控制面可以做鉴权、协议转换、模型策略、调度、重试和日志，但不能把 OAuth token 直接发送到 Anthropic Messages API，也不能模拟 Claude Code 的 HTTP 客户端。

## 请求生命周期

1. API key/session 鉴权和权限检查。
2. 将 Anthropic Messages、OpenAI Chat/Responses 转换为统一内部消息结构。
3. 按会话粘性、槽位健康、代理和并发限制选择一个槽位。
4. 在槽位的内部 socket 发送 envelope：`body`、`request_id`、`session_id`、`stream`。
5. `kin-worker` 查找或启动该会话的官方 CLI 进程，并写入 CLI `stream-json` stdin。
6. CLI 的 `stream_event`、`assistant`、`result` 事件转换为 SSE/JSON 响应。
7. 控制面记录脱敏 usage、延迟和终止原因，释放槽位租约。

## 两种运行方式

推理驱动始终是槽内的官方 Claude Code CLI,运行方式有两种,在面板「推理驱动」页选全局默认,槽位详情「运维」里可单独设置;
模式随每个请求下发给 worker,切换不重启槽位。

- **-p 模式**:`claude --print --input-format stream-json --output-format stream-json`。延迟最低。官方把这类请求记为
  `sdk-cli` 入口。
- **交互模式**:`kin-worker claude-tui` 在槽内的伪终端里运行官方交互界面(不带 `--print`),消息像真人一样粘贴进输入框,
  回答从会话记录和 Claude Code 自己的响应流(Bun `--preload` 的只读旁路)读出,再转成同样的 stream-json,所以工具桥、
  计费、续聊都不变。官方把这类请求记为 `cli` 入口。新会话启动多几秒;每轮的推理强度是启动参数,强度变了会在同一会话上
  重启进程(`--resume`)。交互模式只能粘贴文字和图片,带 `document` 内容块(如调用方 Read 读到的 PDF)的一轮自动改走
  `-p`,把块本身交给 CLI;同一会话记录通过 `--resume` 续上,这一轮在等工具结果时结果仍交给同一个进程,下一轮再回到交互模式。
  每轮粘贴后核对会话记录里的这条消息与粘贴的文字:空白、粘贴标签(含调用方消息里自带的 `<pasted_content>` 及 Claude Code
  给它们加的转义)、图片标记按同一种读法忽略。确实丢了字的一轮在出字前以 502 `native_cli_error`「this message can't be
  pasted into Claude Code's interactive mode」结束,不会改走 `-p`:槽位选了交互模式就只按交互模式运行。
  交互模式不接受 `--thinking-display`,自己会在请求里写 `thinking.display: "omitted"`(或只给工具调用间短注的
  `"updates"`),调用方拿到的 thinking 块大多没有文字。现在由同一个旁路按 `-p` 本该带的显示方式改写每个开了思考的
  请求(面板「思考摘要」开时为 `summarized`,透传时用调用方自己的 `thinking.display`);关闭思考、`between_tools`
  和已是该值的请求原样发出。旁路改写的是这个进程发出的所有带思考的请求(包括 Claude Code 自己的辅助请求),
  同一会话前后的思考配置保持一致。

公开的对照测试(anthropics/claude-code#97074)显示,同样的工作量,`sdk-cli` 入口消耗的 5 小时额度约是 `cli` 入口的
1.8 倍。交互模式的实现移植自一个 MIT 许可的开源项目(版权声明见
`worker/internal/claudetui/LICENSE.third-party`)。

## 槽位隔离

一个槽位只拥有自己的：

- `HOME`、`CLAUDE_CONFIG_DIR` 和 `.credentials.json`；
- `credentials.json`、内部 token、Unix socket 和会话标记；
- worker/CLI 进程组和代理出口。

worker 在槽位内按对话(会话 id + 对话指纹)保持官方 CLI 进程,同一进程的 turn 串行,不同对话并行,总数受「槽位进程数」限制。

## 对话续接

一个请求只有在**正好接着**某个活着的进程离开调用方的位置时,才在这个进程里原地继续:

- 进程停在工具调用上:请求必须带回它交给调用方的**每一个**调用的结果;
- 进程空闲:请求历史的最后一条 assistant 消息必须就是它上一轮的回复。

其余情况都另起一个进程,不碰原来的进程。这些情况包括:Claude Code 在对话旁边发的副请求(下一句提示、子代理的
「3-5 个词」进度摘要、离开后的回顾、不带工具的标题/摘要)、进程正在跑或已经没了(空闲回收、worker 重启)、历史和进程分叉了。
新进程会用 `--resume` 打开槽内会话记录的一份副本。副本切在请求接续的位置:工具调用那条消息之前,或共同的那条回复之后。这样前面的部分
从提示缓存里读,只把切点之后的几条消息作为上下文告诉它。只有槽内没有任何会话记录含有这段历史时,才把整段历史粘贴进去。
副请求的进程答完就退出,它的副本随之删除。一轮里出现了流里没展示过的工具调用时,会在 1 秒后作为 tool_use 交回调用方,不会空等到超时。
每个请求在 worker 日志里有一行决定(`conversation #<指纹> request <请求 id 前 8 位>: in place … / new process (<原因>): resumes … / pastes …`),只记决定和原因,不含内容。
原因是「选项不同」时,会写明是哪一项:模型、思考开关、effort、thinking display、agent、工具、交互模式;system prompt 只写长度、短哈希和第一个不同字符的位置。

**system prompt 只取对话开头的部分**:请求的 `system` 字段,加上 `messages` 开头、第一条 user/assistant 之前的 system/developer 轮
(OpenAI 形态调用方的系统提示),去掉调用方的环境报告(`# Environment…`)。对话中途出现的 system 轮——例如工具调用后剩余上下文的
`<total_tokens>`、新的日期、「用户很久没收到你的消息」——按 API 的语义放在它出现的位置:新的一轮把它和这轮的用户消息一起发出
(前后各自标 `System:`),工具结果后面的放进最后一个工具结果里,整段历史粘贴时按原位置写进历史。以前这些文字被并进 system prompt,
调用方每次工具调用都加一条时 system 每轮都变,每轮都起新进程、整段重写缓存。
**停在工具调用处的进程不因 system 变化换进程**:这一轮保持它开始时的 system(和它保持开始时的工具一样),调用方中途加载工具等
导致的 system 变化从下一轮起生效。

## 支持与不支持

支持流式和非流式文本、图片、文档(`document` 内容块;交互模式槽位上带文档的轮次自动走 `-p`)、Anthropic/OpenAI 协议转换、取消、模型策略和池级故障转移。当前未桥接的 `count_tokens`、外部 tools、MCP/ACP、主动 OAuth usage/profile 探测会返回 `unsupported_capability`；不得通过 prompt 拼接或 HTTP 直连绕过这一边界。

API key 渠道（`category=api`）仍可按管理员配置直接转发到明确授权的第三方 Anthropic/OpenAI 兼容端点；这与 Claude OAuth 槽位是两条独立路径，不能混用凭据。

## 超时、取消与重试

首字节和流式 idle 超时由控制面配置。请求已交给 worker 后，取消会终止对应 CLI 进程或 turn；已收到上游事件的请求不会自动重放。只有在尚未提交到 worker 前才允许换槽位重试；OAuth refresh、代理失败和 CLI 崩溃会以结构化错误返回。

由请求本身造成的错误不计入槽位熔断:「Prompt is too long」按 API 的语义返回 400,不换槽位重试;交互模式粘贴不全、冷启动参数过长(`argument list too long`)仍可换槽位(持有会话记录的槽位能续接而不必粘贴),但不算作槽位故障。槽位熔断打开时,绑定在它上面的对话会被改派到别的槽位,所以只有槽位自己的故障才应该让它熔断。

## 可观测性

`/health` 和槽位详情展示 worker/CLI 是否运行、凭据是否存在、活动请求数和最近错误。请求日志默认不保存完整 prompt、Authorization、OAuth token 或 API key。需要调试时应使用脱敏采样，不要抓取或重放官方 CLI 的私有请求。

### 槽内 CLI 自己的调用

槽内的 Claude Code 除了调用方要的那一轮,自己还会发一些请求:会话标题、每轮结束后的提示建议、`/compact` 的摘要、缓存预热(cache touch)。这些请求的花费落在账号上,但调用方看不到。2.1.46 起:

- 关掉两类对调用方毫无用处的调用:起标题(`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`)和提示建议(`CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false`),它们的结果只显示在槽内终端里。
- 其余的每一次调用都记账:worker 的旁路(tap)记下槽内 Claude Code 发出的每个 `/v1/messages` 回复的用量,交互模式和 `-p` 都算,不分类别;一轮结束时随回复交给控制面(`X-Kin-Cli-Calls`,流式是 trailer,JSON 是 header;失败的轮也带着)。
- 控制面为每次调用单独写一行 `usage_logs`:`via = 'cli-internal'`,`request_id = <请求 id>#cli-<n>`(面板里归在触发它的请求下面),`stop_reason` 是调用类别(`summary-extraction`、`cache_touch` 等),用量和花费按该轮实际用的模型计价。以后 Claude Code 新增内部调用也会自动记上。
- 这些行计入账号额度校准(`sumVmCost` / `listVmSpendRows` 按 vm_id 汇总),也计入租户套餐额度(有租户 key 的请求);运维 master key 的请求只记到账号,不计入任何租户。
- 失败和拒答的请求按流里已报出的用量记花费,不再记 $0。
