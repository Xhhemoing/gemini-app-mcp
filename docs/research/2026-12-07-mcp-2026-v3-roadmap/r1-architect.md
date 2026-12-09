<!--
- Model: 4 Carbon
-->

---

`gemini-app-mcp` v3.0 升级的最大陷阱，是拿着 2025 年初的过时协议教程去改造一套**已经踩中 2026 终局形态**的无状态底座。从物理拓扑与协议演进做第一性原理推演，结论如下：

## ① 根因与硬边界

1. **物理层不对称性（MV3 悬崖 vs 云端长尾）**：Chrome MV3 Service Worker 受限于 30s 空闲休眠与 5m 执行硬顶，v2.11+ 靠守护进程 25s 长轮询保活、在 SW 内直发 Web RPC 实现“零标签页”。普通问答仅需 5–30s，但 Gemini Web 真正的独占高价值能力（Deep Research、百万上下文重推理）耗时达 **3–12 分钟**，且受个人订阅账号维度的隐式频控约束，本质是**有状态上游 + 脆弱桥接管道**，绝非可无限并发的云端 API。
2. **协议层范式大反转（多数人还在抄半年前的错题）**：[MCP 2026-07-28 正式规范](https://modelcontextprotocol.io/specification/2026-07-28/changelog)已彻底废除 `initialize` 握手、`Mcp-Session-Id` 会话、`GET` SSE 独立推送流与 `Last-Event-ID` 断线重放，全面转向 **Per-Request 纯无状态核心**。这意味着 v2.11+ 现有的**“无池化 per-request `McpServer`”恰恰是超前对齐终局的黄金基线**——任何试图引入会话池的重构都是逆向开倒车。

## ② 必须否决的主流废案

1. **废案 A：接入 MCP `Sampling`（及双向回调）让 Gemini Web 反向调用宿主模型或工具**
   - **否决根因**：① **协议已判死刑**——`Sampling`（SEP-2577）在 [MCP 2026-07-28 废弃清单](https://modelcontextprotocol.io/specification/2026-07-28/deprecated)中已被官方标记废弃（2027-07 移除）；② **脑力与成本倒挂**——桥接 Gemini App 是为了复用个人订阅的搜索接地与超大上下文，反向 `Sampling` 宿主不仅把宿主昂贵的 API Token 当搬运工烧，更会在宿主弹出工具权限确认时卡死 MV3 25s 长轮询通道，制造跨进程死锁。
2. **废案 B：为“满血 Streamable HTTP”改造有状态 `Mcp-Session-Id` 会话池与本地 SSE 事件重放库**
   - **否决根因**：[新版 Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)已移除协议级会话与 `GET` 流。客户端（Claude Code / Cursor）异常中断时极少优雅回收会话，维护内存或 SQLite RingBuffer 只会重新引爆孤儿流堆积与新旧请求串台，亲手毁掉 v2.9.0 刚根治的无残留基线。
3. **废案 C：废除显式 `wait=false` 单押原生 `Tasks`，或在守护进程内建重试队列与状态看板**
   - **否决根因**：① **生态覆盖断层**——`Tasks` 已移出核心协议改为可选扩展（SEP-2663），目前仅 [Claude Code 终端公测支持](https://claude.com/changelog/claude-code-mcp-tasks)，VS Code、Desktop 与主流 IDE 尚未普及，单押等于让 80% 宿主调长任务直接同步超时；② **违反“禁第二控制面”与“前厅极简”**——桥接层私自做后台退避重试，会在用户无感知时高频重放触发 Google 验证码风控，导致多账号连环锁死。

## ③ 非共识高杠杆解法（v3.0 核心三刀）

在 v2.11+ 源码上做外科手术式增量，零新增常驻库，只打透 3 个竞品（Playwright 爬虫系与纯 API 系）做不到的硬核能力：

| v3.0 能力 | 底层机制（增量改动） | 用户体感与生态护城河 |
| :--- | :--- | :--- |
| **1. 双版本无状态嗅探 + `rpc_progress` 原生直通** | 保持 per-request `McpServer` 不动，单端点自适应 `2025-03-26` 与 `2026-07-28`（`server/discover`）；当请求带 `_meta.progressToken` 时，将 SW 已有的 `rpc_progress` 实时映射为当前 POST 响应流上的 [原生 `notifications/progress`](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/progress) | 零轮询喂饱客户端超时计时器；首帧 ≤2s 带回槽位与 `cid` 锚点，长推理不再“黑盒假死”，中途取消也能精准收尾 |
| **2. 指纹化不可变锚点 + `Tasks` / `wait=false` 同构双栈** | 弃用易因重登漂移的 `/u/N` 下标，改用 `base64url(accountHash:cid:turnId)` 作自包含句柄，**拿 Google 云端本身当状态库（本地零 SQLite）**；对支持 SEP-2663 的宿主直接返回 `resultType: "task"` 供 `tasks/get` 轮询，旧宿主自动走 `wait=false`；叠加 **0-Token 被动限流熔断**（仅在捕获 RPC 429/配额码时冷却该槽位，新请求自动切槽，既有锚点请求快速失败绝不串号） | 彻底解锁 10 分钟级 **零标签页 Deep Research** 后台并发；守护进程 `kill -9` 重启后凭原句柄照样取回结果，物理级杜绝多账号串台 |
| **3. 本地路径直传原生附件 + 结构化产物剥离落盘** | 工具入参仅收本地 `file_paths`（指令数据分离），由 Daemon 流式交给 SW 调 Gemini Web 原生上传端点拿引用并配合 `isTemporaryChat` 发完即焚；出参直接解析 JSPB 负载，剥离 Deep Research 真实溯源 URL 与 Canvas 正文独立落盘 `.md`，仅向宿主回传路径与百字摘要 | 省掉主控 Agent 90% 的文件内容搬运 Token，绕开提示词长度截断；实现“深度报告落盘 × 顶层对话极简” |

## ④ 最小可验证闭环（禁 Mock 凑绿，真机三步出关）

1. **W1 协议与进度直通（~150 LOC）**：补齐 `server/discover` 无握手兼容层与 `progressToken` 流式映射。**真机验收**：Claude Code（`2026-07-28`）与旧版客户端同连零报错；发起 >60s Thinking 任务，实测收到 ≥3 帧真实进度通知（首帧含早传 `cid`），且 `isTemporaryChat` 模式下刷新 Gemini 网页历史列表 **0 新增残留**。
2. **W2 异步双栈与防漂移切槽（~200 LOC）**：落地 `accountHash` 指纹锚点、SEP-2663 `tasks/get` 映射与被动冷却切槽。**真机验收**：双账号并发跑 Deep Research，中途强杀重启本地守护进程，凭原 `taskId` 零标签页完整取回报告；人为触发单号限流，验证新会话秒切备用号、在途锚点请求零跨号污染。
3. **W3 零拷贝附件与产物落盘（~180 LOC）**：打通 `file_paths` → SW 原生上传与 JSPB Canvas/Research 提取器。**真机验收**：投喂 >500KB 真实代码包/PDF 跑分析，宿主侧输入 Token <300，本地自动生成带干净外链的 `.md` 产物，全程 Chrome **0 新增标签页、SW 无僵尸监听器泄漏**。
