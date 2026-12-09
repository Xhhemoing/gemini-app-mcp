<!--
- Model: 4 Neon
-->

---

### ① 野外真痛点与土办法

- **长耗时工具 60s 硬超时与 Progress 普遍失效**：MCP TypeScript SDK 默认 `DEFAULT_REQUEST_TIMEOUT_MSEC = 60000`。实测 Claude Code 2.1.9 在 Streamable HTTP 下对 74s 响应直接收空，设置 `MCP_TOOL_TIMEOUT=600000` 无效（[Claude Code #18684](https://github.com/anthropics/claude-code/issues/18684)）；Cowork 路径即便服务端发 `notifications/progress` 仍照常超时（[Claude Code #58687](https://github.com/anthropics/claude-code/issues/58687)）；opencode 因漏传 `onprogress` 导致 `resetTimeoutOnProgress: true` 沦为死代码（[opencode #24965](https://github.com/anomalyco/opencode/issues/24965)）。**现存土办法**：服务端绕开协议超时，自造 `wait=false` + `job_id` 异步轮询对。
- **Chrome MV3 Service Worker 休眠断连**：SW 闲置 ~30s 即休眠，Anthropic 官方 Chrome 扩展也高频报“未连接”（[Claude Code #61347](https://github.com/anthropics/claude-code/issues/61347) 关联 3 个重复 Issue）。用 `setInterval` 写 `chrome.storage` 无法防杀（[MV3 保活实测](https://medium.com/@dzianisv/vibe-engineering-mv3-service-worker-keepalive-how-chrome-keeps-killing-our-ai-agent-9fba3bebdc5b)），外部触发事件在 5 分钟后仍会被 Chrome 强杀（[Chromium #40733525](https://issues.chromium.org/40733525)）。**现存土办法**：<25s WebSocket 心跳、长轮询，或降级到 `chrome.runtime.connectNative`。
- **Cookie 快照腐化与媒体直下 403**：Google 每次认证访问都会轮换 `__Secure-1PSIDTS`/`__Secure-1PSIDCC`。8 账号池实测仅 3.5 小时即有 5/8 账号因静态快照过期弹出验证遮罩、在点击输入框时 30s 超时（[OmniRoute #7676](https://github.com/cheaper-inference/OmniRoute/issues/7676)）；且生成图/Veo 视频直下必吃 Google 403，必须借浏览器上下文代下（[FarisHijazi/gemini-web-api](https://github.com/FarisHijazi/gemini-web-api)）。

### ② 标杆方案硬对比

| 项目 | 桥接机制 | 长任务 / 媒体处理 | 野外硬伤（实测出处） |
| :--- | :--- | :--- | :--- |
| **`gemini-app-mcp` (v2.11+)** | MV3 SW + 本地守护进程，零标签页 RPC + 25s 长轮询 | `wait=false` 锚点轮询 + 多账号槽位聚合 | 尚未对齐 2026-07-28 无状态头路由与原生 Tasks 映射 |
| **[FarisHijazi/gemini-web-api](https://github.com/FarisHijazi/gemini-web-api)** | Cookie RPC + Chrome 扩展双后端 | 靠可见 Tab 下载媒体绕过 403 | Cookie 易腐化；扩展模式强依赖可见 Tab 排队 |
| **[ntthanh2603/gemini-web-to-api](https://github.com/ntthanh2603/gemini-web-to-api)** | 纯逆向 `StreamGenerate` 代理 | 支持 `GEMINI_TEMPORARY` 与流空闲 60s 重试 | 需人工/定时轮换 Cookie，无浏览器原生活跃态 |
| **[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)** | 懒加载 CDP 接管浏览器 | 同步工具调用 | 多标签页易卡死（[#1921](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/1921)）；授权弹窗易撞 60s 死锁（[#2778](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/2778)） |
| **[BrowserMCP](https://github.com/browsermcp/mcp) / [mcp-chrome](https://github.com/hangwin/mcp-chrome)** | 守护进程 + `chrome.debugger` 扩展 | 通用页面自动化 | `mcp-chrome` 停更 7.5 个月积压 224 Issue（[对比数据](https://browsermcp.dev/compare/mcp-chrome/)）；均强占可见 Tab |

### ③ 平台/技术真限制

- **MCP 2026-07-28 协议断代割裂**：[2026-07-28 正式版](https://modelcontextprotocol.io/specification/2026-07-28/changelog)将核心改为**完全无状态**——废弃 `initialize` 握手、`Mcp-Session-Id` 与 `Last-Event-ID` 断点续传，改用 `Mcp-Method`/`Mcp-Name` 头部路由；跨调用状态一律改为服务端签发的显式参数句柄（[无状态迁移指南](https://xmcp.dev/blog/mcp-2026-07-28-stateless-migration)）。
- **Tasks 两代不兼容且客户端碎片化**：2025-11-25 的实验性 Tasks（SEP-1686）在 2026-07-28 被移入扩展 `io.modelcontextprotocol/tasks`（[SEP-2663](https://modelcontextprotocol.io/seps/2663-tasks-extension)），删去 `tasks/result` 与 `tasks/list`，改轮询 `tasks/get` + `tasks/update`，两代线协议不兼容且 Python SDK 尚未跟进（[Safeguard 分析](https://safeguard.sh/resources/blog/mcp-tasks-explained-long-running-tool-calls-polling-cancellation-and-how-to-secure-them)）。Claude Code 直到 v2.1.331 才部分支持 Tasks，且 `claude.ai` 连接器与 `claude_desktop_config.json` **均不支持**（[Claude Code 文档](https://code.claude.com/docs/en/mcp)）。
- **Sampling / Roots / Logging 已被官方正式废弃**：2026-07-28 通过 SEP-2577 正式弃用三者（[MCP 官方博客](https://blog.modelcontextprotocol.io/posts/2026-07-28/)），且 Claude Code 从未实现 Sampling（[#1785](https://github.com/anthropics/claude-code/issues/1785)）。
- **Chrome MV3 生命周期红线**：Chrome 明确永不恢复常驻 SW，仅允许 Chrome 116+ 活跃 WebSocket（<30s 帧交互）或 `connectNative` 续命，且重连必须按常态设计（[Chrome 官方生命周期文档](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)）。

### ④ 2 条非共识发现与 v3.0 路线裁决

1. **v2.11+ 架构已提前命中 2026-07-28 终局，v3.0 只需做“薄层双栈 + 15s SSE 保活”，坚决否决 3 类过度工程**
   - 你们已上线的“无池化 per-request `McpServer` + 显式 `cid`/槽位句柄 + `wait=false` 轮询”恰好与 2026-07-28 无状态规范和显式句柄模式同构（[Modelence 实测](https://modelence.com/deploy/mcp-server)）。
   - **v3.0 必做（低维护、高收益）**：① **2026-07-28 无状态双栈头路由 + 15s SSE 心跳 + `notifications/progress` 透传**，并用极薄适配层把 `io.modelcontextprotocol/tasks`（`tasks/get`/`tasks/cancel`）直接映射到现有 `wait=false` 作业表，一套内核通吃新旧客户端；② **显式就绪状态机（`connecting|ready|failed`）**，复刻 [chrome-devtools-mcp #2778](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/2778) 建议，SW 掉线/重连时秒返可重试诊断而非拖死客户端 60s。
   - **明确否决（一票否决）**：❌ **Sampling / Elicitation / Roots**（官方已弃用 + 客户端近乎零支持）；❌ **有状态 `Mcp-Session-Id` / `Last-Event-ID` 断流续传**（已被 2026-07-28 淘汰）；❌ **Offscreen 文档保活黑魔法**（Chrome 审核风险高且不如幂等重连+可选 `connectNative` 稳）。
2. **零标签页 SW 的真正护城河不是“省内存”，而是全生态唯一同时吃掉“Cookie 3.5h 腐化 + 媒体 403 + 可见 Tab 争抢”的架构解**
   - 纯逆向代理扛不住 `__Secure-1PSIDTS` 高频轮换，CDP/DOM 方案扛不住多 Tab 锁死与弹窗阻塞；唯有驻留原生活跃浏览器的零标签页 SW 能天然吃到自动轮换 Cookie。
   - **v3.0 核心差异化必做**：在现有多账号槽位上补齐 **③ 零标签页同源媒体直取代理 + 槽位 429/遮罩静默熔断切换**——SW 直接携带当前会话拉取生图/Veo 字节落盘或本地 HTTP 吐出，彻底甩开 `gemini-web-api` 类必须开可见 Tab 下图的竞品。
