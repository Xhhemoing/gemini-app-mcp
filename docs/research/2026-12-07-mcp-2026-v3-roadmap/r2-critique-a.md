<!--
- Model: 4 Neon
-->

---

### 1. 砍掉对手稿里 3 条最水/缺证据/过度防御的论断

- **“直通 `notifications/progress` 即可零轮询喂饱客户端超时计时器”**：脱离野外实测的纸面乐观。实证显示 Claude Code Cowork 路径收到 `notifications/progress` 仍撞 60s 硬超时（#58687），opencode 漏传 `onprogress` 令 `resetTimeoutOnProgress: true` 沦为死代码（#24965）。且 Chrome MV3 外部事件 5 分钟仍被强杀（Chromium #40733525），`progress` 只能做状态展示，绝不能当 3–12 分钟长任务的防超时底座。
- **“本地零 SQLite、以 Google 云端作状态库，同时叠加 `isTemporaryChat` 发完即焚”**：逻辑自相矛盾且违背规范。`isTemporaryChat` 在网页端不留历史，守护进程 `kill -9` 后凭 `cid` 无从取回；且 [SEP-2663](https://modelcontextprotocol.io/seps/2663-tasks-extension) 要求返回 `resultType: "task"` 前任务须持久化创建，Gemini Web 逆向 RPC 并不提供标准任务状态机，纯靠云端裸轮询也未解决 3.5 小时内 5/8 账号 Cookie 腐化弹验证的问题（OmniRoute #7676）。
- **“~150 LOC 实现双代单端点自适应”与“省 90% Token / 80% 宿主”**：低估实现复杂度且核心数据拍脑袋。[MCP TS SDK 2026-07-28 迁移文档](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)明确对跨代方法做强校验（混用直接抛 `-32601` 或 `MethodNotSupportedByProtocolVersion`），2026 版还强制 POST 带 `Mcp-Method`/`Mcp-Name` 与每请求 `_meta`，绝非 ~150 LOC 补丁可兜住；所谓“省 90% Token”无实测依据，且漏掉了生成图/Veo 直下必吃 403、须借浏览器上下文代下的真实硬伤。

### 2. 承认对手稿里真正击中盲区的 2 条硬事实

- **`Sampling`（SEP-2577）已在协议层被判死刑**：我方初稿未检出 [2026-07-28 废弃清单](https://modelcontextprotocol.io/specification/2026-07-28/deprecated)已正式废弃 `Sampling`（最早 2027-07-28 移除），且反向调用宿主模型确实会引发 Token 成本倒挂与权限弹窗卡死 MV3 25s 长轮询，必须彻底否决。
- **多账号 `/u/N` 下标漂移与被动熔断边界**：我方初稿只盯着 Cookie 静态快照过期，忽略了浏览器重登导致的 `/u/N` 索引漂移串号风险；用不可变 `accountHash` 锚定账号，并仅在捕获 429/配额码时被动切槽（严禁后台盲目退避重试触发风控连环锁死），直接补齐了多账号治理盲区。

### 3. 双方仍未证伪的关键事实分歧

- `[DISPUTE]` **零本地存储 vs 极轻量本地任务索引**：以 Google 云端作唯一状态库在 `isTemporaryChat` + `kill -9` + SEP-2663 `ttlMs`/取消态管理下是否可行，尚未有真机验证。
- `[DISPUTE]` **`notifications/progress` 在 2026-07-28 新版宿主中的续命率**：除已知失效的旧客户端外，Claude Code 终端公测版等 2026 宿主是否已全面修复 `progress` 重置 60s 超时的逻辑，缺乏真机矩阵实测。
- `[DISPUTE]` **零标签页 SW 直调原生上传端点与媒体代下的长周期存活率**：在 4 小时以上多账号并发压测下，SW 内直连上传、JSPB 剥离与绕过 403 代下能否稳定抗住 `__Secure-1PSIDTS`/`__Secure-1PSIDCC` 轮换，双方均无实测数据。

### 4. 融合双方优点后的 1 条最优主线判断

坚持 **“无状态核心 + 极简本地句柄索引 + 异步双栈”** 路线：保留 per-request 无池化底座，彻底放弃 `Sampling`、会话池与后台盲目重试；按代际严格隔离 `2025`（`initialize`）与 `2026-07-28`（`server/discover` + 头部路由）；长任务不押宝 `progress` 续命，改以不可变 `accountHash` 锚点配轻量本地任务表，按宿主 `_meta` 能力自动分流 SEP-2663 `Tasks`（`tasks/get`）与旧宿主 `wait=false` 轮询，`progress` 仅作辅助反馈，并叠加 429 被动熔断与 SW 上下文媒体代下落盘。
