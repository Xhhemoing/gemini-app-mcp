<!--
- Model: 4 Carbon
-->

---

## 1. 一锤定音

1. **底座不折腾**：[MCP 2026-07-28 正式版](https://blog.modelcontextprotocol.io/posts/2026-07-28/)已废除 `initialize` 握手、`Mcp-Session-Id` 会话与 `GET` 推送流，`gemini-app-mcp` v2.11+ 的 per-request 无状态设计恰是终局底座，v3.0 严禁回退会话池或引入本地 SQLite。
2. **长任务换轨道**：主流宿主 `notifications/progress` 续命普遍失效，叠加 Chrome MV3 Service Worker（SW）5 分钟强杀硬顶（[Chromium #40733525](https://issues.chromium.org/40733525)），必须放弃“靠 `progress` 硬撑同步长流”，转向“45s 软超时切 HMAC 自包含云端句柄 + `SEP-2663 Tasks` 与 `wait=false` 同构双栈”。
3. **字节管道全闭环**：借浏览器原生活跃态规避 Chromium DBSC 短效 Cookie 失效与刷新互踢（[HanaokaYuzu/Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)），由 SW 直传附件、直拉 `lh3` 原图，仅在下载 Veo 视频时瞬时拉起 `chrome.offscreen` 破除 `OSID` 403 墙并落盘。

## 2. 硬核对比

| 方案流派 | 认证与桥接拓扑 | 长耗时 (>60s) 机制 | 媒体与附件处理 | 野外实测硬伤 |
| :--- | :--- | :--- | :--- | :--- |
| **纯逆向 Cookie 代理**（[Gemini-API](https://github.com/HanaokaYuzu/Gemini-API)、[gemini-web-to-api](https://github.com/ntthanh2603/gemini-web-to-api)） | 导出 `__Secure-1PSID*` 直调 `StreamGenerate` | 服务端挂长流或内存轮询 | 直下生图与 Veo 视频必吃 HTTP `403` | 受 Chromium DBSC 限制数小时即失效，后台刷 `1PSIDTS` 会把本机浏览器踢登出 |
| **可见 Tab / CDP 驱动**（[gemini-web-api](https://github.com/FarisHijazi/gemini-web-api)、[chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/1921)） | 扩展脚本或 CDP 接管已登录页面 | 同步阻塞或单 Tab 串行排队 | 借可见 Tab 页面代下绕过 `403` | 单 Tab 单并发占前台；多标签枚举易卡死（[#1921](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/1921)），授权窗易撞 60s 死锁（[#2778](https://github.com/ChromeDevTools/chrome-devtools-mcp/issues/2778)） |
| **`gemini-app-mcp` v2.11 旧土办法** | MV3 SW + `<25s` 长轮询 + 无状态底座 | 手工 `wait=false` + `/u/N` 锚点 | 缺代下落盘，直连媒体 `403` | 未对齐 `2026-07-28` 强校验头与原生 `Tasks`；重登致 `/u/N` 漂移串号 |
| **`gemini-app-mcp` v3.0 推荐方案** | SDK v2 `createMcpHandler` + MV3 SW | `<45s` 同步流，超时切 `SEP-2663` 或 `wait=false` | SW 直传文件与拉图，瞬时 Offscreen 拉视频 | 仅增 ~500 LOC 与 `offscreen` 权限，实现零常驻 Tab、零本地库、双代通吃 |

核心取舍是用“45s 软超时切云端句柄 + 瞬时 Offscreen”换取零会话泄漏、零 Cookie 互踢与全宿主长任务兼容。

## 3. 非共识洞察、真实证据锚点与明确否决的废案

### Round 3 五大 `[DISPUTE]` 联网终审铁裁
- **裁决 1（零本地库 vs `isTemporaryChat`）**：**长任务禁开 `isTemporaryChat`，本地零 SQLite 成立**。Google 官方确认临时会话断连即永久销毁，无法凭 `cid` 找回（[Gemini Help #423667803](https://support.google.com/gemini/thread/423667803/i-lost-my-data-from-my-temporary-chat-i-want-can-you-help-getting-back-my-temporary-chat?hl=en)），且禁用思考与生图（[Gemi2Api-Server](https://github.com/zhiyu1998/Gemi2Api-Server)）；须走普通会话 + 终态按需 `delete_chat`。因 [SEP-2663](https://modelcontextprotocol.io/seps/2663-tasks-extension) 已删 `tasks/list` 且 `tasks/cancel` 为空 Ack，将 `accountHash:cid:turnId:createdAt:ttlMs` 用 `createRequestStateCodec` HMAC 签入 `taskId`（[TS SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)），守护进程 `kill -9` 后直查云端 `read_chat` 即可恢复。
- **裁决 2（`progress` 2026 宿主续命率）**：**不可作 >60s 防超时底座**。Claude Code HTTP 74s 收空（[#18684](https://github.com/anthropics/claude-code/issues/18684)）、Cowork 漏传 `progressToken` 撞 60s 超时且被官方 `Closed as not planned`（[#58687](https://github.com/anthropics/claude-code/issues/58687)），[Scalekit 2026-10 实测](https://www.scalekit.com/blog/mcp-server-errors-troubleshooting)确认其超时仍是 `progress` 无法展期的硬顶；`opencode` 亦因漏传 `onprogress` 致 `resetTimeoutOnProgress` 失效（[#24965](https://github.com/anomalyco/opencode/issues/24965)）。
- **裁决 3（SW 5m 强杀边界）**：**按任务形态二分**。单事件满 5m 必杀 SW 并断 `fetch()`（[Chrome SW Lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle)）：Deep Research（5–10m+）与 Veo 确认后**在 Google 服务端脱离会话独立运行**（[Gemini Help #15719111](https://support.google.com/gemini/answer/15719111?hl=en&co=GENIE.Platform%3DDesktop)），新 SW 凭 `cid` 调 `read_chat` 可完整取回；普通 `StreamGenerate` 长流满 5m 则截断，故同步流硬限 45s。
- **裁决 4（两代 `Tasks` 与头校验）**：**砍掉 SEP-1686，唯一对齐 `2026-07-28` + `SEP-2663`**。[Claude Code 2026-11 公测 Tasks](https://claude.com/changelog/claude-code-mcp-tasks) 仅在 `2026-07-28` 下生效，走 `SEP-2663`（`resultType: "task"`、`tasks/get`），调旧 `tasks/result` 必抛 `-32601`。[2026-07-28 Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 强制校验 `MCP-Protocol-Version`、`Mcp-Method` 与 `Mcp-Name`（`tasks/*` 必填 `taskId`，失配返 `400` + `-32020`），直接用 SDK v2 `createMcpHandler(factory)`（默认 `legacy: 'stateless'`）即可单端点原生双栈。
- **裁决 5（SW 上传与 `403` 媒体代下）**：**上传与生图纯 SW 直通，仅 Veo 需瞬时 Offscreen**。`https://www.google.com/search?q=content-push.googleapis.com/upload/` 走固定 `Basic` 头协议，不强绑会话 Cookie（[web2gem](https://github.com/Guardinary/web2gem)）；`lh3.googleusercontent.com` 原图由 SW 免 CORS 直拉；唯 Veo 所在的 `*.usercontent.google.com` 强验页面专属 `OSID` Cookie（[gemini-web-api](https://github.com/FarisHijazi/gemini-web-api)），须按需拉起瞬时 `chrome.offscreen` 代拉即焚。

### 非共识洞察与明确否决项
- **非共识 1（协议与无状态锚点同构）**：官方明示移除协议层会话后应由工具签发显式句柄交客户端回传（[MCP 2026-07-28 Blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/)），HMAC `taskId` 恰好同时充当 `SEP-2663` 任务 ID 与旧宿主 `wait=false` 锚点。
- **非共识 2（`accountHash` + 0-Token 被动熔断）**：弃用易漂移的 `/u/N`，仅在捕获上游 429/配额码时冷却该账号槽位切新请求；已绑定 `cid` 的在途请求快速报错绝不跨号重放，根绝后台盲目重试触发连环验证码锁号。
- **明确否决 3 大废案**：① **否决 `Sampling` 反向回调**（SEP-2577 已官宣废弃，倒烧宿主 API Token 且权限弹窗会卡死 SW 25s 长轮询）；② **否决回退 `Mcp-Session-Id` 会话池或建本地重放库**（逆 2026 规范，引爆孤儿流）；③ **否决删 `wait=false` 单押 `Tasks` 或上 `connectNative`**（VS Code 与 Desktop 尚未支持 `Tasks`，单押必超时；`connectNative` 绑死注册表毁掉 `npx` 零配置分发）。

## 4. 下一步具象可拍板选项

1. **选项 A（首推拍板）：v3.0 无状态双栈 + SW 全媒体管道版**
   - **日常怎么用**：Claude Code 终端调 Deep Research / Veo 自动转 `/tasks` 后台非阻塞运行；Cursor / Desktop 超 45s 自动拿 HMAC 句柄走 `wait=false` 续拉；本地传 `file_paths` 直析附件，原图、MP4、研究 `.md` 全自动落盘回传路径。
   - **产出物**：SDK v2 `createMcpHandler` 双代端点、HMAC `SEP-2663` + `wait=false` 状态机、`accountHash` 被动熔断器、SW 上传/拉图 + Veo `offscreen` 代拉模块。
   - **代价**：约 500 LOC 改动 + 扩展增 `offscreen` 与 `*.usercontent.google.com` 权限（3–4 人日）。
2. **选项 B（轻量过渡）：v3.0-lite 协议双栈 + Deep Research 闭环版（暂缓 Veo 落盘）**
   - **日常怎么用**：跑通双代无状态协议、10 分钟零标签页 Deep Research `.md` 落盘与原图直下；Veo 视频仅返回浏览器可点开的原始链接。
   - **产出物**：选项 A 去掉 `offscreen` 视频代拉容器。
   - **代价**：约 300 LOC（1.5–2 人日），牺牲 Veo 视频无人值守落盘。
3. **选项 C（保守止血）：v2.12 维持 2025 协议补丁版**
   - **日常怎么用**：全宿主统一靠 45s 软超时 + `wait=false` 两步轮询防 60s 暴毙，补齐 `accountHash` 防串号与 SW 拉原图。
   - **产出物**：v2.11 增量补丁（不升 SDK v2）。
   - **代价**：约 150 LOC（1 人日），放弃 Claude Code `/tasks` 原生后台并发体验与 `2026-07-28` 网关头兼容。
