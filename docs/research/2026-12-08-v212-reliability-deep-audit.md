<!--
- Model: Carbon + Neon (Cross-Review)
-->

---

今晚 4 类故障的主链是零标签通道在附件上传（`background.js:1286-1355, 3002-3014` 无并发上限且零重试）与模型缓存（`background.js:48, 2143, 2936` 冷启动未预热且漏配 `"argon"`）双双失守，高并发下集中触发回退并撞上 DOM 通道“持锁超时（30s–70s）远超等锁阈值（25s）”的倒挂死锁（`extension-driver.ts:63, 135, 251, 392-423, 448`；`background.js:777, 902-905`）。协议与鉴权层面上，生图 `403` 源于 `background.js:1442-1472, 2925, 3116-3118, 3675` 漏传 `authSlot`、置 `inner[45]=1` 临时会话提前收紧媒体 ACL 且无 `403` 回退链；`gemini_usage` 报错源于 `background.js:14, 955-985, 1016` 硬编码的 `USAGE_QUERY_SIGNATURE` 引用了已下线字段 `ViewerRpcs.getUserStatus`，且解析器遇首包 `errors` 即早退抛错。跨 5 个核心源码审计还暴露出双连接互踢致 `bridge.ts:396-399` 泄漏 `unauthSockets` 触发全局 `429`、`extension-driver.ts:100-108` 同槽位 Mutex 脑裂、`background.js:86, 2114` 全局 `sessionAuthUser` 串号、`background.js:1966, 3206` 伪心跳废除 `idleTimeoutMs` 及 `openai-compat.ts:468-482, 642-657` 超时孤儿任务泄漏等 P0/P1 隐患。

### 1. 四类线上故障逐行根因定位

1. **图片生成下载 `403`（`background.js:2, 1423, 1442-1472, 2925-2926, 3116-3118, 3673-3675`；`openai-compat.ts:484-496`）**
   - **`authSlot` 丢失与跨站无回退**：`fastGenerate` 调用 `fetchGeneratedImagesZeroTab`（`background.js:3675`）漏传 `authSlot`，多账号下 `[lh3.googleusercontent.com/gg-dl/](https://lh3.googleusercontent.com/gg-dl/)...` 默认按 `u/0` 鉴权；SW 在最小权限（`L2`）下跨站执行 `fetch(img.url, { credentials: "include" })`（`L1459-1463`）无 `gemini.google.com` Referer 且受 `SameSite` Cookie 限制。遇 `403` 时 `L1470-1472` 无 `?authuser=` 或 `credentials: "omit"`（签名 URL）回退，直接吞没为无 `base64` 的 `{ extractionError: "HTTP 403" }`，致 `openai-compat.ts:484-496` 判定 `inlineImages` 为空抛 `502` 或迫使前端降级。
   - **临时会话提前锁死媒体 ACL**：`requiresSessionFeature`（`background.js:2925`）仅排除 `deep_research` 与 `canvas`，使 `create_image` 默认在 `L3116-3118` 注入 `inner[45]=1` 无痕标志，流结束即收紧生图访问权限。

2. **`crossReview` Carbon 25s DOM Mutex 超时（`background.js:48, 777, 791-795, 902-946, 1508-1513, 2143, 2936-2937, 3687`；`extension-driver.ts:63-64, 133-142, 251, 392-423, 437-448`；`cross-review.ts:169-175`）**
   - **零标签被击穿回退 DOM**：`fastGenerate`（`background.js:2936-2937`）冷启动不预热 `dynamicModelCache`，退回硬编码 `FAST_MODEL_HEX.carbon`（`L48`），且 `fastListModels`（`L2143`）漏匹配 Google 混用的 `"argon"` 标签（对比 `L1098`）。一旦 Hex 漂移触发 `detectModelDowngrade`（`L1508-1513, 3687`）或叠加附件 `FAST_UPLOAD_FALLBACK`，流量瞬间涌入 DOM 通道。
   - **持锁/等锁超时倒挂 + 生命周期锁阻塞**：未隔离 `tabSlot` 时 `withDomLock`（`extension-driver.ts:133-135`）共抢 25s `domMutex`（`L63`），但锁内 `uploadFiles` 60s（`L448`）、`openConversation` 45s（`L251`）、`selectModel` 串行补查 `list_models` 60s–70s（`L392-423`）、`sendToContentScript` 35s+重试达 70s（`background.js:777, 791-795`）均大于 25s；叠加 `recycleIdleManagedTab`（`L902-905`）每 30s 抢占默认 `tabLifecycleTail` 串行执行 `inspect_session`（每 Tab 6s），排队的 `r1-carbon` 必撞穿 25s 并由 `cross-review.ts:169-175` 降级单模型。

3. **截图上传 60s 超时 / `Failed to fetch`（`background.js:1286-1355, 2990-3025`）**
   - **无并发上限 + 零重试**：`background.js:3002-3014` 用 `Promise.all` 无节流裸发 MB 级 `FormData` 至 `[content-push.googleapis.com/upload/](https://content-push.googleapis.com/upload/)`（`L1292, 1312`）。不同于 `runStreamTurn`（`L3291-3310`）有瞬断重试，`uploadFastAttachment` 遇 H2 `GOAWAY`/连接重置一次即抛 `FAST_UPLOAD_FALLBACK`（`L1348`）。
   - **60s 死等 + 兄弟连坐引爆雪崩**：单次尝试设死 `60_000ms`（`L3007`，触发 `L1307` `UPLOAD_TIMEOUT`）且未设 `redirect: "manual"`；任一分片失败即调 `uploadController.abort()`（`L3010`）连坐中断同批文件，整批回退 DOM `uploadFiles` 占锁 60s，直接引爆故障 2。

4. **`gemini_status` / `gemini_usage` 报错（`background.js:14, 37, 949-987, 1009, 1015-1019, 3044-3056, 4151`）**
   - **持久化签名腐烂**：`USAGE_QUERY_SIGNATURE`（`background.js:14, 1016`）绑定的服务端查询含已删除字段 `ViewerRpcs.getUserStatus`，被 GraphQL Schema 拒绝。
   - **早退吞数据与冷启动拖累**：`parseGeminiUsagePayload`（`background.js:955-985`）遇含 `errors` 且无 `getUsageInfo` 的前序分片立即 `throw`（`L982-984`），跳过后续有效分片；失败写入 10 分钟 `usageCache`（`L37, 1009`），使 `fastGenerate`（`L3044-3056`）无法识别付费层级，令 Hydrogen/Auto 丢失 `inner[49]=40` 通道。

### 2. 未暴露的 P0/P1 并发竞态、连接泄漏与错误吞没

- **[P0 双连接互踢 + `unauthSockets` 槽位永久泄漏] `background.js:4063-4095, 4120-4149` & `bridge.ts:11, 246, 387-399`**：`connectBridge()` 首行 `await getSettings()`（`L4064`）早于 `socket` 检查（`L4072`），且 `await hmacSha256Hex`（`L4120, 4137`）后未重验 `socket === ws`，SW 唤醒时顶层与 `onStartup`/`onAlarm`（`L4249, 4254, 4416`）并发建连；而 `bridge.ts:397` 踢断重复连接（`4009`）时直接 `ws.close()` 未走 `rejectUnauth()`，未清理 `unauthSockets`（上限仅 4），累积 4 次半开冲突即锁死全局 `429`。
- **[P0 同槽位 Mutex 脑裂] `extension-driver.ts:100-108, 133-142`**：`releaseTabSlotMutex`/`closeTabSlot` 直接 `slotMutexes.delete(slot)`；若旧请求仍在 `withDomLock` 内执行，同 `slot` 新请求会新建第二个 `AsyncMutex` 并发踩踏同一 Tab。
- **[P0 跨请求账号串号] `background.js:86, 991, 2114, 3774, 3886, 3922`**：默认槽位 DOM 操作会覆写模块级全局变量 `sessionAuthUser`，并发零标签请求经 `resolveEffectiveAuthSlot`（`L2114`）误读该值，导致跨 Google 账号读写与删错会话。
- **[P0 伪进度心跳废除 Idle 超时] `background.js:1960-1969, 3203-3208` & `bridge.ts:471-485`**：扩展每 20s 无条件发 `rpc_progress`（即使上游 0 字节返回），不断重置 `bridge.ts:476-484` 的 `idleTimeoutMs`，使空闲超时形同虚设，只能硬等 435s/615s `hardDeadlineMs`（`extension-driver.ts:633-638`）。
- **[P1 HTTP 超时孤儿任务泄漏 & SSE 写已毁流] `openai-compat.ts:468-482, 609-613, 642-657, 664, 687, 706, 754`**：轮询因 `Date.now() >= deadline` 退出时 `clientClosed` 为 `false`，漏调 `cancelImgJob()`/`cancelActiveJob()`，后台 `crossReview` 四路流继续空跑；SSE `res.write` 未前置校验 `!res.writableEnded && !res.destroyed`。
- **[P1 闲置误杀、注入吞错与半关 `ws.send` 崩溃] `background.js:859-862, 3743, 3975-3987, 4168-4204` & `cross-review.ts:94, 112-126`**：`fast_generate` 设 `skipIdleTouch=true`（`L3743`），长耗时失败回退 DOM 瞬间恰逢 30s `onAlarm` 会误关刚要复用的 Tab；`stageUploadFiles`（`L3987`）`.catch(() => {})` 吞掉注入失败致 `content.js` 读空文件；`L4169, 4197` 在 `ws.send` 抛错时中断 `L4176-4193` 孤儿会话清理；`cross-review.ts` 硬编码 `###`（`L94`）、双 R2 成功时吞 R1 `input.errors`（`L112`）且未转义 `</details>`（`L122`）。

### 3. 按 ROI 排序的 Top 6 最小外科修复与单测验收

| ROI | 最小外科修复方案（精确位置） | 确定性回归单测验收 |
| :--- | :--- | :--- |
| **1. 上传限流与快失败重试** | `background.js:1286-1355, 2992-3014`：改无界 `Promise.all` 为并发度 `2` 的工作池，移除 `uploadController.abort()` 兄弟连坐；单次超时收紧至 `Math.min(20_000, remaining)` 并加 `redirect: "manual"`，对 `Failed to fetch`/超时/5xx 退避 `600ms` 重试 1 次；仅在单文件真实完成时发 `uploading` 进度。 | Mock `fetch` 首轮抛 `TypeError("Failed to fetch")` 或挂起 20s、次轮返 `/contrib_service/ok`：断言 6 文件并发峰值在途 `<=2`、重试 100% 走通零标签且零触发 `FAST_UPLOAD_FALLBACK`。 |
| **2. 生图 `403` 零权限膨胀回退链** | `background.js:2925, 3116` 将 `create_image` 排除出 `inner[45]=1`（流结束后走 `deferTemporaryDelete`）；`L3675` 传入 `authSlot`；`L1442-1472` 首轮 `401/403` 时依次回退：① `authSlot > 0` 附加 `?authuser=${authSlot}`（`credentials: "include"`）；② `credentials: "omit"` 拉取签名 URL；仍失败保留状态码显式报错。 | Mock `lh3` 首轮返 `403`、带 `?authuser=1` 或 `credentials: "omit"` 返 `200` PNG：断言 `authUser: "1"` 下产出非空 `base64`、`inner[45]` 未置 `1`，且无需修改 `manifest.json` 宿主权限。 |
| **3. 锁死 Carbon 零标签 + 修复 Mutex 脑裂** | `background.js:2143, 2936` 补齐 `hay.includes("argon")` 并在冷缓存时单飞预热 `fastListModels`（3s 超时兜底）；`L902-905, 3743` 将 `recycleIdleSlotTabs()` 移出默认 `withTabLifecycle` 并在 DOM 回退前刷新 `lastRpcActivityMs`；`extension-driver.ts:63, 100-108, 133-142` 为 `slotMutexes` 增 `{ mutex, active }` 引用计数（仅 `active===0` 删除），DOM 回退按任务分配独立 `tabSlot` 且收紧 `selectModel` 串行回查超时 `<20s`。 | 冷缓存 + 过期 `FAST_MODEL_HEX.carbon` 下断言自动刷新拿到 Argon Hex 零回退；同 `slot` 执行 A 时调 `releaseTabSlotMutex` 再并发 B/C，断言严格串行无重叠、零 `25000ms` 超时。 |
| **4. 更新 Usage 签名与分片容错** | `background.js:14, 1016` 替换为仅查 `getUsageInfo` 的新 `USAGE_QUERY_SIGNATURE`；`L955-985` 遍历完全部 `payloads` 提取 `getUsageInfo`，全空才抛 `firstError`；遇 Schema 错误维持 `USAGE_RETRY_MS` 负缓存防 `L3044` 每次白等 2.5s，并回退 `otAQ7b` 推断付费层级保住 `inner[49]=40`。 | 喂入首项含 `ViewerRpcs.getUserStatus` `errors`、次项含 `getUsageInfo` 的 `payloads` 断言返回 `ok: true`；纯 Schema 错误下断言次轮命中负缓存不重发请求且付费账号仍置 `inner[49]=40`。 |
| **5. WS 单飞建连 + 堵住 `4009` 泄漏与串号** | `background.js:4063-4149` 用单飞 `connectingPromise` 包裹 `connectBridge()`，HMAC 后校验 `socket === ws`；`bridge.ts:397` 改调 `rejectUnauth(4009, ...)`；`background.js:86, 2114` 零标签 RPC 禁读 `sessionAuthUser`；`L3987` 去掉 `.catch(() => {})`，`L4169-4204` 用 `safeWsSend` 失败即触发孤儿会话清理。 | 并发调 3 次 `connectBridge()` 断言仅建 1 条 WS；模拟 5 次 `4009` 重复认证断言 `unauthSockets.size === 0` 且第 6 次重连不返 `429`；并发 `start_new_chat(authUser:"2")` 与无参 `fast_generate()` 断言后者仍走默认槽。 |
| **6. 区分伪心跳 + 清理超时孤儿流** | `background.js:1966, 3206` 心跳标 `{ keepalive: true }`，`bridge.ts:475-484` 仅真实数据推进才重置 `idleTimeoutMs`；`openai-compat.ts:477, 652` 循环退出只要非终态一律调 `cancelImgJob()`/`cancelActiveJob()`，SSE `res.write` 前验 `!res.writableEnded && !res.destroyed`；`cross-review.ts:94, 112, 122` 放宽 `#{2,4}`、保留 `input.errors` 并转义 `</details>`。 | Fake timers 下模拟上游 0 字节挂起 + 每 20s `keepalive`：断言精确在 `idleTimeoutMs` 超时取消；模拟轮询超 `deadline`，断言 `pollJob(id, { action: "cancel" })` 恰好调用 1 次。 |

### 交叉互审修订要点

1. **剔除高风险权限膨胀与协议重写（纠偏模型 A）**：放弃 A 初稿修改 `manifest.json` 申请 `*.googleusercontent.com` 宿主权限、借 DOM Tab `MAIN` world 拉图及改写 Scotty 上传协议的重方案，吸收 B 的 `?authuser=${authSlot}` -> `credentials: "omit"` 零标签两步回退与 `redirect: "manual"`，并与 A 定位的 `inner[45]=1` 临时会话锁死 ACL 闭环结合。
2. **联动打通客户端建连竞态与服务端 `429` 死锁（融合 A+B 盲区）**：将 A 发现的 `connectBridge()` 微任务重入双连接与 B 发现的 `bridge.ts:397` `ws.close(4009)` 漏调 `rejectUnauth` 泄漏 `unauthSockets`（4 次即全局 `429`）合并为完整端到端故障链，并补入 B 捕获的半关连接 `ws.send` 抛错中断孤儿会话清理问题。
3. **纠偏上传假心跳与锁超时硬截断（纠偏模型 B）**：删除 B 修复方案中“上传期间每 15s 定时发 `emitProgress`”（会复现 A 定位的伪心跳废除 `bridge.ts` `idleTimeoutMs` 故障），改为仅单文件真实完成时上报；否定 B 单纯把 `uploadFiles` 截断至 22s 的脆弱做法（多请求排队仍超 25s），改为“Carbon Argon 预热保零标签 + 任务级 `tabSlot` 隔离 + `{ mutex, active }` 引用计数 + 剥离 `recycleIdleSlotTabs` 生命周期锁阻塞”。
4. **解决 Usage 负缓存冷启动抖动矛盾（融合 A+B）**：纠正 A 将 Schema 错误负缓存缩至 30s 会导致 `fastGenerate`（`L3044`）频繁白等 2.5s 的副作用，保留 `USAGE_RETRY_MS` 退避同时回退 `otAQ7b` 推断付费层级，兼顾零阻塞与 `inner[49]=40` 通道可用性。
5. **补齐 B 遗漏的跨文件隐患**：保留并收敛 B 初稿未覆盖的 `sessionAuthUser` 跨请求账号串号（`background.js:2114`）、`skipIdleTouch` 闲置 Tab 误杀（`L3743`）、SSE 写已毁流（`openai-compat.ts:664-754`）及 `cross-review.ts:94, 112, 122` 错误吞没与标签注入。

---

## 交叉互审 · Neon 独立修订与补充视角

### Neon R2 核心修订摘要

1. **补齐故障 1/2/4 的上游诱因盲区**：吸收模型 B 指出的 `create_image` 未豁免 `inner[45]=1` 提前锁死 ACL、`fastGenerate` 冷启动未预热缓存且 `fastListModels` 漏配 `"argon"` 致 Carbon 回退 DOM、以及 `usageCache` 10 分钟负缓存连带丢失 `inner[49]=40` 防挂起通道。
2. **吸收三处高危 P0 并发漏洞并与原 P1 闭环**：纳入模型 B 的 `connectBridge` 重入互踢（与模型 A 的 `bridge.ts:397` 4009 泄漏 `unauthSockets` 合并为完整闭环）、`sessionAuthUser` 跨账号串号、以及 `rpc_progress` 伪心跳废掉 `idleTimeoutMs`。
3. **剔除过度设计与低优噪音**：删除模型 B 中风险高、非最小改动的 Scotty `raw` 协议重写与 `/app` 主包正则提取 `query_signature` 方案，以及属于格式微调而非并发/泄漏的 `cross-review.ts` Markdown 标题与 `</details>` 边缘问题。
4. **修正模型 A 的两处偏差**：修正模型 A 对 `cross-review.ts` 的“完全无关”判断（补入 `L169-175` 降级出口），并将生图 403 回退链主方案从低可靠性的 `credentials: "omit"` 升级为 `manifest.json` 权限 + `inner[45]=1` 豁免 + `authuser`/同源 Tab `MAIN` world 拉取。
5. **合并优化上传与锁超时方案**：融合模型 A 的“持锁超时 <=20s 对齐 25s 阈值 + `recycleIdleSlotTabs` 移出生命周期锁 + `stageUploadFiles`/`ws.send` 防吞错”与模型 B 的“移除 `uploadController.abort()` 兄弟连坐 + 强制独立 `tabSlot` 隔离”。

<details>

<summary>展开 Neon R2 完整交叉修订稿（与 Carbon R2 双盲互审对照）</summary>



1. **故障 2/3 链式根因**：`uploadFastAttachment` 无并发闸门、零重试且遇错即 `abort` 同批文件（`background.js:1286-1355,3002-3014`），叠加 `fastGenerate` 冷启动未预热 `dynamicModelCache` 且 `fastListModels` 漏配 `"argon"` 触发 Carbon 降级（`background.js:48,2143,2936,3687`），将高并发流量集中打穿至单锁 DOM 通道；而锁内 RPC 超时（35s–70s，`extension-driver.ts:251,392-448`、`background.js:777`）全面倒挂 25s `domMutex` 阈值，直接饿死 `r1-carbon`。
2. **故障 1/4 协议失配**：生图 403 源于 `create_image` 未豁免 `inner[45]=1` 临时会话提前锁死媒体 ACL（`background.js:2925,3116`），且 SW 跨站拉取 `lh3` 未传 `authSlot`、受 `SameSite` Cookie 剥离影响且无回退（`background.js:1442-1472,3675`）；`getUserStatus` 报错源于硬编码持久化哈希 `USAGE_QUERY_SIGNATURE` 字段下线，且解析器遇错早退并写入 10 分钟负缓存，连带导致 `fastGenerate` 丢失付费防挂起通道（`background.js:14,37,955-985,1009,3044-3056`）。
3. **隐藏 P0/P1 隐患**：`background.js:4063-4149` 重入建连与 `bridge.ts:396-399` 未走 `rejectUnauth` 形成 4009 互踢 + `unauthSockets` 429 泄漏闭环；`background.js:86,2114` 全局 `sessionAuthUser` 导致并发跨账号串号；`extension-driver.ts:100-108` 存在同槽位 Mutex 脑裂；`background.js:1960-1969,3203-3208` 伪心跳废掉 `bridge.ts:471-485` 空闲超时；`openai-compat.ts:468-482,642-657` 超时退出泄漏孤儿任务。

## 一、4 类线上故障精确根因

### 1. 图片生成下载 403（`lh3.googleusercontent.com`）
- **定位**：`background.js:2,1442-1472,2925-2926,3116-3118,3673-3675`；`openai-compat.ts:484-496`。
- **根因**：
  1. **临时会话锁死 ACL**：`requiresSessionFeature`（`L2925`）仅排除 `deep_research`/`canvas`，导致 `create_image` 默认 `temporary=true` 并注入 `inner[45]=1`（`L3116-3118`），流结束即收紧生成图访问权限。
  2. **跨站 Cookie 剥离 + 漏传 `authSlot` + 零回退**：`fetchGeneratedImagesZeroTab`（`L3675`）未传 `authSlot`；扩展在最小权限下从 `chrome-extension://` 直连 `lh3`（`L1459-1463`），无 `*.googleusercontent.com` 宿主权限且无 `gemini.google.com` Referer，受 `SameSite=Lax` 策略剥离 Cookie；遇 403 时 `L1470-1472` 无任何重试/回退即吞为 `extractionError: "HTTP 403"`，下游 `openai-compat.ts:484-496` 因无 `base64` 触发降级。

### 2. `crossReview` Carbon 25s DOM Mutex 超时
- **定位**：`background.js:48,777,791-795,902-905,1508-1513,2143,2936-2937,3687`；`extension-driver.ts:63-64,133-142,251,392-406,437-448`；`cross-review.ts:169-175`。
- **根因**：
  1. **零标签通道被击穿**：`fastGenerate`（`L2936-2937`）仅读内存 `dynamicModelCache`，SW 唤醒后不预热 `fastListModels`，退回过期 `FAST_MODEL_HEX.carbon`（`L48`），且 `fastListModels`（`L2143`）漏配 `"argon"`（对比 `L1098`）。Hex 漂移触发 `detectModelDowngrade`（`L1508-1513,3687`）或叠加上传回退，迫使任务掉入 DOM 通道。
  2. **持锁超时倒挂 + 生命周期阻塞**：未分配独立槽位时 `withDomLock`（`extension-driver.ts:133-135`）退化为 25s 全局 `domMutex`，但锁内单次耗时远超 25s：`uploadFiles` 60s（`L448`）、`openConversation` 45s（`L251`）、`selectModel` 失败补查 `list_models` 达 60s（`L392-406`）、`sendToContentScript` 含重试达 70s（`background.js:777,791-795`）。叠加 30s `RECONNECT_ALARM` 触发 `recycleIdleManagedTab`（`L902-905,4255`）抢占 `tabLifecycleTail`，排队中的 `r1-carbon` 必然超时并由 `cross-review.ts:169-175` 降级单模型。

### 3. 截图上传 60s 超时 / `Failed to fetch`
- **定位**：`background.js:1286-1355,2992-3014`。
- **根因**：
  1. **无并发上限 + 零重试**：`L3002-3014` 用 `Promise.all` 无上限并发裸发 `FormData`，高并发触发 H2 `GOAWAY`/连接重置时，不同于 `runStreamTurn`（`L3299-3310`）有瞬断重试，`uploadFastAttachment`（`L1312-1348`）一次失败即抛 `FAST_UPLOAD_FALLBACK`。
  2. **60s 死等 + 兄弟连坐**：单次超时高达 60s（`L3007`）且未设 `redirect: "manual"`，半开连接挂死 60s 且无进度续期（`L2992`）；任一文件报错即 `uploadController.abort()`（`L3010`）连坐中断同批上传，集体回退 DOM `uploadFiles` 引爆故障 2。

### 4. `gemini_status` / `gemini_usage` 报 `ViewerRpcs.getUserStatus` 不存在
- **定位**：`background.js:14,37,955-985,1009,1016,3044-3056,4151`。
- **根因**：
  1. `USAGE_QUERY_SIGNATURE`（`L14,1016`）硬编码的 persisted query 含已下线字段 `ViewerRpcs.getUserStatus`，被 GraphQL schema 拒绝。
  2. `parseGeminiUsagePayload`（`L955-985`）遇首个含 `errors` 且无 `getUsageInfo` 的分片即 `throw`（`L982-984`），跳过后续有效分片；失败被 `usageCache` 负缓存 10 分钟（`L37,1009`），连带使 `fastGenerate`（`L3044-3056`）误判付费状态、丢失 `inner[49]=40` 防挂起通道。

## 二、未暴露的 P0/P1 并发竞态、连接泄漏与错误吞没

| 级别 | 位置 | 隐患与触发路径 |
| :--- | :--- | :--- |
| **P0** | `background.js:4063-4149` & `bridge.ts:396-399` | **WS 重入互踢 + 429 配额泄漏**：`connectBridge` 在 `await getSettings()`（`L4064`）后才检 `socket`，SW 唤醒并发重入建双连接且 `await hmacSha256Hex`（`L4120,4137`）后未重验 `socket === ws`；`bridge.ts:397` 拒收 4009 时直调 `ws.close()` 未走 `rejectUnauth`，泄漏 `unauthSockets`（上限仅 4，满即全局 429）。 |
| **P0** | `background.js:86,2114,3774,3886,3922` | **跨请求账号串号**：默认槽位 DOM 操作覆写模块全局 `sessionAuthUser`，并发零标签请求未传 `authUser` 时 `resolveEffectiveAuthSlot`（`L2114`）误读他人账号，引发跨账号读写/误删。 |
| **P0** | `extension-driver.ts:100-108,133-142` | **同槽位 Mutex 脑裂**：`releaseTabSlotMutex`/`closeTabSlot` 无条件 `slotMutexes.delete(slot)`；旧请求仍在锁内执行时，新请求为同 slot 新建第二个 `AsyncMutex` 并发踩踏同一 Tab。 |
| **P0** | `background.js:1960-1969,3203-3208` & `bridge.ts:471-485` | **伪心跳废掉 Idle 超时**：扩展每 20s 无条件发 `rpc_progress`（即使上游 0 字节），持续重置 `bridge.ts:476-484` 的 `idleTimeoutMs`，迫使挂死流硬等 435s/615s `hardDeadlineMs`。 |
| **P1** | `openai-compat.ts:468-482,642-657,664-754` | **超时孤儿泄漏 + SSE 写已毁流**：`while` 因 `deadline` 退出时未调 `cancelImgJob()`/`cancelActiveJob()`，后台任务持续空跑；SSE `res.write` 未前置校验 `writableEnded \|\| destroyed`。 |
| **P1** | `background.js:859-862,3743,3975-3987,4168-4204` | **吞错与误杀**：`stageUploadFiles` 注入用 `.catch(() => {})` 吞错仍发 `upload_files`；`ws.send` 无 `try/catch` 致半关连接中断孤儿清理；`fast_generate` 设 `skipIdleTouch=true`（`L3743`）致失败回退 DOM 瞬间被 30s `onAlarm` 回收托管 Tab。 |

## 三、按 ROI 排序的 Top 6 最小外科修复与单测验收

1. **上传并发闸门 + 快失败重试 + 去连坐取消（根治故障 3，切断故障 2 雪崩源）**
   - **改动**：`background.js:1286-1355,3002-3014` 引入全局信号量限流并发 `<=2`；单次超时缩至 `Math.min(20_000, remaining)` 并设 `redirect: "manual"`，对 `Failed to fetch`/超时/5xx 做 1 次 `500ms` 退避重试；移除 `L3010` 兄弟连坐 `abort()`，改为单文件独立重试后汇总，每 15s 续发上传进度。
   - **单测**：Mock `fetch` 第 1 次抛 `Failed to fetch` 或挂起 21s、第 2 次返回 `/contrib_service/ok`，断言重试成功且零触发 `FAST_UPLOAD_FALLBACK`；6 文件并发断言在途峰值 `<=2` 且单文件失败不中断兄弟请求。

2. **稳固 Carbon 零标签通道 + 对齐 DOM 锁超时与修复 Mutex 脑裂（根治故障 2 + P0）**
   - **改动**：`background.js:2143,2936` 补齐 `"argon"` 匹配并在 `dynamicModelCache` 未命中时单飞预热 `fastListModels`（3s 超时兜底）；`extension-driver.ts:100-108,133-142` 给 `slotMutexes` 增 `active` 引用计数，仅 `active === 0` 时删除，且 DOM 回退强制分配独立 `tabSlot`；锁内单次 RPC 及 `background.js:777` 超时统一下调至 `<=20s`（低于 25s 等锁阈值），`L902-905` 将 `recycleIdleSlotTabs` 移出默认 `tabLifecycleTail`。
   - **单测**：冷缓存下断言 `fastGenerate` 自动刷新拿到新 Argon/Carbon Hex 不回退 DOM；同 slot 并发 A/B 中途调 `releaseTabSlotMutex` 再发 C，断言严格串行；Mock 持锁 RPC 挂起，断言 20s 内释放锁、后续 `r1-carbon` 不触发 25s 超时。

3. **修复生图 403：解除 `inner[45]=1` + 透传 `authSlot` 与多级回退（根治故障 1）**
   - **改动**：`manifest.json` 补 `https://*[.googleusercontent.com/](https://.googleusercontent.com/)*`；`background.js:2925` 豁免 `create_image` 的 `inner[45]=1`（流后由 `deferTemporaryDelete` 清理）；`L3675` 传入 `authSlot`，`L1442-1472` 遇 401/403 依次回退：① 附加 `authuser=${authSlot}`（`authSlot > 0`）重拉；② 借托管 `gemini.google.com` Tab `MAIN` world 同源 `fetch` 转 `base64`（若无托管 Tab 再尝试 `credentials: "omit"`）；全失败时保留状态码与 `authSlot`。
   - **单测**：Mock `lh3` 扩展源首请返 403、带 `authuser=1` 或同源 Tab 请求返 PNG，断言 `create_image` 未置 `inner[45]=1` 且返回有效 `base64`。

4. **修复 `get_usage` 失效签名、早退解析与长负缓存（根治故障 4）**
   - **改动**：替换 `background.js:14` 为不含 `getUserStatus` 的新 `USAGE_QUERY_SIGNATURE`；`L955-985` 扫完所有 `payloads` 优先提取 `getUsageInfo`，全空再抛 `firstError`；schema 错误负缓存缩至 `30_000ms`（`L37,1009`），且 `L3044-3056` 在 usage 失败时回退 `otAQ7b` 模型列表推断付费状态。
   - **单测**：输入首片含 `ViewerRpcs.getUserStatus` 错误、次片含 `getUsageInfo` 的双片夹具，断言 `ok: true`；纯错误夹具断言负缓存 30s 且 `fastGenerate` 仍正确判定 `isPaid`。

5. **消除 WS 重入互踢、4009 泄漏与 `sessionAuthUser` 串号（修复两处 P0）**
   - **改动**：`background.js:4063-4149` 用模块单飞 `connectingPromise` 包裹 `connectBridge()`，`await hmacSha256Hex` 后校验 `if (socket !== ws) return`；`bridge.ts:397` 改为 `rejectUnauth(4009, ...)`；废除全局 `sessionAuthUser` 对零标签 RPC 的隐式读取，`background.js:2114` 仅读 `params.authUser ?? settings.authUser`。
   - **单测**：同步并发 3 次 `connectBridge()` 断言仅建 1 条 WS；连续 5 次重复认证断言 `unauthSockets.size === 0` 且第 6 次不被 429；并发 `start_new_chat(authUser:"2")` 与无参 `fast_generate()`，断言后者请求默认 `/app`。

6. **修复伪心跳、OpenAI 孤儿流与吞错/误杀（修复 P0/P1 泄漏）**
   - **改动**：`background.js:1966,3206` 给心跳标记 `{ keepalive: true }`，`bridge.ts:475` 仅在真实数据推进时重置 `idleTimeoutMs`；`openai-compat.ts:477-482,652-657` 在 `deadline` 跳出且未终态时补调 `cancelImgJob()`/`cancelActiveJob()`，SSE `res.write` 前校验 `!res.writableEnded && !res.destroyed`；`background.js:3987` 移除 `.catch(() => {})`、`L4169-4197` 封装 `safeWsSend` 失败走孤儿清理、DOM 回退前刷新 `lastRpcActivityMs`。
   - **单测**：Fake timers 下 0 字节每 20s 发 `keepalive`，断言精确在 `idleTimeoutMs` 超时取消；`/v1/chat/completions` 超 `deadline` 断言 `pollJob(id, { action: "cancel" })` 调用 1 次；`stageUploadFiles` 抛错断言 `upload_files` 立即 reject。

### 交叉互审修订要点
1. **补齐故障 1/2/4 的上游诱因盲区**：吸收模型 B 指出的 `create_image` 未豁免 `inner[45]=1` 提前锁死 ACL、`fastGenerate` 冷启动未预热缓存且 `fastListModels` 漏配 `"argon"` 致 Carbon 回退 DOM、以及 `usageCache` 10 分钟负缓存连带丢失 `inner[49]=40` 防挂起通道。
2. **吸收三处高危 P0 并发漏洞并与原 P1 闭环**：纳入模型 B 的 `connectBridge` 重入互踢（与模型 A 的 `bridge.ts:397` 4009 泄漏 `unauthSockets` 合并为完整闭环）、`sessionAuthUser` 跨账号串号、以及 `rpc_progress` 伪心跳废掉 `idleTimeoutMs`。
3. **剔除过度设计与低优噪音**：删除模型 B 中风险高、非最小改动的 Scotty `raw` 协议重写与 `/app` 主包正则提取 `query_signature` 方案，以及属于格式微调而非并发/泄漏的 `cross-review.ts` Markdown 标题与 `</details>` 边缘问题。
4. **修正模型 A 的两处偏差**：修正模型 A 对 `cross-review.ts` 的“完全无关”判断（补入 `L169-175` 降级出口），并将生图 403 回退链主方案从低可靠性的 `credentials: "omit"` 升级为 `manifest.json` 权限 + `inner[45]=1` 豁免 + `authuser`/同源 Tab `MAIN` world 拉取。
5. **合并优化上传与锁超时方案**：融合模型 A 的“持锁超时 <=20s 对齐 25s 阈值 + `recycleIdleSlotTabs` 移出生命周期锁 + `stageUploadFiles`/`ws.send` 防吞错”与模型 B 的“移除 `uploadController.abort()` 兄弟连坐 + 强制独立 `tabSlot` 隔离”。



</details>
