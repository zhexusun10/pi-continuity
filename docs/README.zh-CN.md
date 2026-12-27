# pi-continuity

**在不重放损坏协议状态、不注入隐藏提示词的前提下恢复 Pi 轮次。**

[English](../README.md) · [设计](design.md) · [研究与源码依据](evidence.md) · [源码](../extensions/index.ts)

## 为什么需要它？

设计动机来自论文 [Finding the Right Fit: Model–Harness Interactions across Agent Tasks](https://arxiv.org/html/2610.00917) 的 **Terminal-Bench 4.0** 分析：openJiuwen 在输出上限后恢复了 **100 个 run**，其中 **48 个后来获得非零 reward**；人工检查的 **6 个 matched pair 中，2 个的恢复机制是决定性因素**。同一分析记录 Kimi 在 PI 的 62 个 TB4 run 中有 **25 个 provider stream failure**。

这些是论文的观测，不是本扩展的成功率。仓库的确定性测试只验证控制流和包加载；详见[研究与源码依据](evidence.md)。

## 安装

推荐使用最新稳定版 Pi 和 Node.js 22.19+。两个版本使用相同的恢复代码，由宿主提供 Pi 模块。**请选择一种安装方式，不要重复安装。**

| 版本 | 安装命令 | 适用场景 |
| --- | --- | --- |
| 轻量版 | `pi install npm:pi-continuity` | 已有 pi-usage，或只需要恢复功能，不需要额外依赖。 |
| 一体化版（从 v0.6.0 开始） | `pi install npm:pi-continuity-bundle` | 希望一次安装完整的 pi-usage 和 pi-continuity。 |

一体化版同时加载 pi-usage 的状态栏、`/usage`、`/fast` 和服务商集成。pi-usage 可能独立发起用量请求；`/pi-continuity usage off` 仅关闭本插件发起的联动查询。GitHub 安装命令 `pi install git:github.com/zhexusun10/pi-continuity` 加载的是轻量版。

切换到一体化版前，先用 `pi list` 检查并移除同一作用域中独立安装的两个扩展。安装后重启 Pi 或执行 `/reload`，用 `/pi-continuity status` 确认。Pi 需支持可操作会话边界；SDK 用户应在执行任务的同一个 `AgentSession` 中加载并绑定扩展。

## 恢复策略

| 场景 | 处理 |
| --- | --- |
| `stopReason: "length"`：文字、纯思考、空输出或工具调用 | 省略中断 assistant 和相关合成工具结果，在 `turn_end` 请求下一轮。 |
| stream 失败，包括 `terminated` / `TypeError: terminated` | 等待后先让原生 retry 处理；耗尽后才安排有预算的 fallback。 |
| `Error: {"detail":"Bad Request"}`、空错误信息及未知错误 | 默认最多额外恢复 **2 次**，同时占用 stream 和总预算；先排除明确终态原因。 |
| 明确 cooldown / 重试时间 | 等待指定时长，再交给原生 retry 或 settlement fallback。 |
| 用量限额没有有效重置时间 | 优先查询可选的 pi-usage；没有可用结果时，默认每 10 分钟重试一次，每个请求最多轮询 5 小时（30 次）。 |
| 成功但为空，或只有思考、没有可见回答/工具调用 | 使用 stream 共享预算恢复。 |
| 工具结果已完成，但任务终止在工具调用 | 保留已完成的结果，在 settlement 请求下一轮，不重新执行工具。 |

**不注入 `Continue` user 文本、隐藏 checkpoint 或其他模型可见提示词。** 被中断响应中的文字、reasoning、工具参数和签名不会被复制到下一次请求；只追加 `context_edit` 投影省略、`continue: true` 决策和不进入模型上下文的 `custom` 计数元数据。已完成的历史回答和工具结果保留，原始 stop reason、失败、用量历史不改写。

Pi 核心保护截断工具参数，扩展不执行工具。普通工具轮次本来就会继续，不会额外安排恢复。正常文字结束、显式取消、认证/权限、安全拒绝及明确参数/证书等错误不盲目重试；输入上下文超限仍由 Pi compaction 处理。

所有扩展等待现在都在取消信号仍有效的 `turn_end` 进行，**settlement 不再等待**。Escape/SDK abort、关闭扩展和新输入会中断等待；直接排队的工作每秒检测。等待后原生 retry 仍优先，并可能再加它自己的 backoff，因此已知瞬时错误的延迟可能比单独运行 Pi 更长。

错误后已有排队输入时，扩展暂时保留 assistant 尾部供 Pi 选择输入，再在请求时省略其损坏协议，避免对旧任务多发一次请求；不会复制 partial 或注入隐藏指令。即使关闭恢复、总预算为零或参数校验失败，旧版本的 pi-continuity 提示词 artifacts 仍从模型上下文排除，原始历史不删除。

## Cooldown 与用量限额

支持错误中的 `cooldown`、`retry in/after`、`try again in/after`、`please wait`、`reset in` 等明确提示；支持 `:` / `：` / `=`、空格和大小写差异。

| 单位 | 支持写法 |
| --- | --- |
| 毫秒 | `ms`、`msec`、`msecs`、`millisecond(s)` |
| 秒 | `s`、`sec`、`secs`、`second(s)` |
| 分钟 | `m`、`min`、`mins`、`minute(s)`；常见误拼 `miutes`、`minuites`、`mintues` |
| 小时 | `h`、`hr`、`hrs`、`hour(s)` |
| 天 | `d`、`day(s)` |

例如：`cooldown: 12s`、`cooldown is 2miutes`、`cooldown: 0.25s`、`retry in 1h2min3s`、`retry after 1 hour, 2 minutes and 3 seconds`。小数时长向上取整到毫秒。

JSON 字段如 `retry_after`、`retryAfterMs`、`cooldown_seconds`、`retry_after_minutes`、`retryDelay: "3.5s"` 也支持：字段后缀决定纯数字的单位。`Retry-After: 120` / `retry_after: 120` 按秒解释；无单位的 `cooldown: 120` 不猜测。`Retry-After` 还支持 RFC 风格的 HTTP 日期。

若出现多个有效提示，取最长等待。`~`、`≈`、`about`、`approximately` 增加最小已声明单位的一半作为取整余量：`~2 min` 加 30 秒，`~2 s` 加 500 毫秒；保留原先 Codex `Try again in ~N min.` 的 30 秒余量。负数、NaN/Infinity、不安全数值、科学计数法、损坏的组合和月份等不支持的单位不解析，也不把 timeout、请求 ID 或普通输出中的数字当重试时间。

明确时间的恢复计入总预算，不占 stream 子预算，也不被 10 秒 stream 上限截短。只有已识别的用量限额缺少有效时间，且没有可用的 pi-usage 重置时间时，才按配置的间隔轮询；轮询有独立窗口，不占总恢复次数。`--continuity=false` 或 `--continuity-max-resumes=0` 关闭这两条路径。认证、安全和上下文错误不会因 cooldown 提示而恢复；无有效时间提示的 billing/quota 耗尽保持终态。

**轮询设置**：用 `--continuity-usage-poll-hours` 设置总时长，用 `--continuity-usage-poll-minutes` 设置重试间隔，两者均支持小数。每个请求的规则相同，最后一次等待按剩余时间缩短。例如总时长 `0.25` 小时、间隔 `6` 分钟，若每次立即收到限额错误，就会在第 6、12、15 分钟尝试。每次轮询都可能发起真实模型请求。总时长设为 `0` 只关闭兜底模型重试，不影响 pi-usage 复查。服务商明确给出的冷却时间优先，不提前重试。

**可选 pi-usage 集成（默认开启）**：通过一体化版或单独安装加载 [`@narumitw/pi-usage`](https://www.npmjs.com/package/@narumitw/pi-usage) 后，如果错误里没有有效等待时间且还有定时恢复预算，本扩展通过公开事件 `usage:query:v1` 请求只读刷新。这可能由 pi-usage 向服务商查询用量。轻量版本身不引入运行时依赖。使用 `--continuity-usage-lookup=false` 或 `/pi-continuity usage off` 可单独关闭查询，不影响原有冷却等待和轮询，也不修改 pi-usage 自身的设置。

只接受当前服务商的有效报告，在适用于当前模型且已耗尽的聊天配额中取最晚重置时间，排除其他模型、MCP 和消费额度。**等待时只复查用量，不用模型请求试探**。复查间隔复用 `--continuity-usage-poll-minutes`（默认 10 分钟），不占用续接预算。若新报告确认所有相关配额都已恢复，就提前续接；若重置时间发生变化，则更新等待时间。复查失败、报告过期或信息不全时保留上次计划。

从首次取得有效重置时间起，单次监测最长 **30 天**（含最多 5 秒余量）。若后续报告把重置时间推到此上限之后，到达上限就停止监测，不强行续接。仅在初次查询时未安装、超时（15 秒）、报告无效、模型分组不明确或重置时间超过 30 天时，回退到有界模型轮询。切换模型或上下文失效时取消旧任务的恢复，不转入轮询。支持中文 GLM `1308/1310/1316–1321`、Kimi 明确表示周额度耗尽的 HTTP 403，以及带有重试时间的 OpenCode Go 限额。普通 403 权限错误和账户欠费不触发恢复；GLM 1316/1317 表示仅超额付费余额不足，订阅额度仍会重置。

保持 Pi 运行；重启/reload 不恢复计时器。`/pi-continuity status` 显示剩余时间和轮询进度。

## 控制项

```text
/pi-continuity [status|on|off]
/pi-continuity usage [on|off]
```

状态显示查询开关、轮询时长和间隔，不打印中断内容。`usage off` 会取消正在进行的查询或据此安排的等待，不自动续接；`usage on` 恢复查询。开关只对当前会话生效，重载后恢复启动参数。参数校验失败后，`on` 不能绕过保护；必须修正配置再 reload。关闭恢复不删除历史，也不修改 Pi 原生 retry 设置。

| 常用参数 | 默认值 | 含义 |
| --- | ---: | --- |
| `--continuity` | `true` | 显式 `--continuity=false` 关闭恢复。 |
| `--continuity-usage-poll-hours` | `5` | 兜底模型轮询总时长（小时）；`0` 仅关闭该兜底。 |
| `--continuity-usage-poll-minutes` | `10` | 额度复查或兜底模型重试间隔（分钟），必须大于 0。 |
| `--continuity-usage-lookup` | `true` | 设为 `false` 单独关闭 pi-usage 查询和监测。 |
| `--continuity-max-resumes` | `16` | 每条真实用户请求的总恢复上限；`0` 关闭，`unlimited` 移除总上限。 |

| 高级参数 | 默认值 | 含义 |
| --- | ---: | --- |
| `--continuity-stream-retries` | `12` | stream/空响应/未知错误共享子上限；默认前 3 次 5 秒，其后 9 次 10 秒。 |
| `--continuity-unknown-retries` | `2` | 未诊断错误的独立子上限，仍受 stream/总预算约束；`0` 禁用此兜底。 |
| `--continuity-stream-delay-ms` | `5000` | live boundary 的基础等待；后续阶段用 2 倍，最多 10 秒。 |
| `--continuity-tool-tail` | `true` | 故意使用 terminal/handoff 工具结束时可设为 `false`。 |

```bash
pi --continuity-max-resumes 20 --continuity-stream-retries 12
pi --continuity-usage-poll-hours=24 --continuity-usage-poll-minutes=30
pi --continuity-stream-delay-ms 5000
pi --continuity-tool-tail=false
```

预算按真实新用户请求重置，不按原生 retry 的每次 `agent_start` 重置。它们不限制原生/provider 内部 retry、正常工具循环或嵌套请求，不是全局费用预算；无人值守仍须设置 harness 总时间和调用/token 上限。

## 集成与限制

- CLI 的 TUI、RPC、JSON、print 模式正常安装即可。
- SDK 必须在接收任务的同一个 `AgentSession` 加载扩展并调用 `session.bindExtensions(...)`；等待 `session.prompt()` 完成或 `agent_settled`，不能把第一个 `agent_end` 当最终结束。
- 裸 `pi-agent-core` 的 `Agent` / `agentLoop()` 不自动加载本扩展，需要额外 adapter。
- 恢复是新的模型请求，不恢复 provider decoder 状态，不保证正确性或不重复操作。
- 被杀进程、永不结束的 stream/工具、provider 未暴露的内容及耗尽的 credits 无法由本扩展修复。
- 原始历史仍可能敏感；其他扩展可覆盖 boundary/context 决策，加载顺序是组合边界。

## 开发与更新

```bash
npm ci --ignore-scripts --omit=peer
npm run pi:latest
npm run release:check
pi -e .
```

`npm run release:check` 执行类型检查、离线测试、加载验证和双包构建，将验证后的压缩包及 SHA-256 校验值放到 `dist/`，不会自动发布。

`npm run pi:latest` 按 npm 的 `latest` 标签在当前仓库安装并打印实际测试的 Pi 版本，不改写锁文件，也不升级全局 Pi。若需复现锁文件快照，改用 `npm ci --ignore-scripts` 并跳过刷新步骤。

测试使用真实 Pi `AgentSession` 和内存 faux provider，不调用真实模型、不需要 API key、不产生付费请求。图片/动画是机制 storyboard，不是 TUI 录屏或模型 benchmark；见 [assets.md](assets.md)。

```bash
pi update npm:pi-continuity
pi remove npm:pi-continuity
# 一体化版：
pi update npm:pi-continuity-bundle
pi remove npm:pi-continuity-bundle
# GitHub 安装：
pi update git:github.com/zhexusun10/pi-continuity
pi remove git:github.com/zhexusun10/pi-continuity
```

之后重新启动或 `/reload`。移除扩展不会删除已有 session entries。协作和发布流程见 [CONTRIBUTING.md](../CONTRIBUTING.md) 与 [releasing.md](releasing.md)。

## License

MIT；独立社区 package，并非 Pi 官方产品。
