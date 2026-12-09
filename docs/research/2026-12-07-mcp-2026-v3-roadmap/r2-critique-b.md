<!--
- Model: 4 Carbon
-->

---

### 1. 砍水与挑硬伤
- **通用 CDP 工具凑数**：拿 `chrome-devtools-mcp`、`mcp-chrome` 等强占可见 Tab 的 DOM 工具刷 Issue，对零标签页私有 RPC 升级零增量。
- **“Cookie 腐化”错嫁 MV3**：`OmniRoute #7676` 失效与遮罩卡死是离线快照+UI 点击硬伤；v2.11+ 在 SW 内发同源请求由内核自动续期，属立假靶。
- **塞 `connectNative` 无视代价**：强绑扩展 ID 与 OS 清单毁掉零配置分发；已有 `<25s` 长轮询下罗列该项属无取舍堆料。

### 2. 承认盲区硬事实
- **宿主 Progress 续命普遍失效**：`Claude Code #18684`（74s 硬断、`MCP_TOOL_TIMEOUT` 无效）、`#58687` 与 `opencode #24965`（`resetTimeoutOnProgress` 死代码）直接击穿我方“靠 `progress` 保 >60s 同步流”假设。
- **生成媒体直下必吃 `403`**：我方仅设计传附件与剥 `.md` 落盘，漏掉图/Veo 视频须借 SW 上下文代拉二进制流绕过 Google `403`。

### 3. 未证伪关键事实分歧
- `[DISPUTE]` **SW 5m 强杀（`Chromium #40733525`）边界**：满 5m 被杀时，云端推理随之流产，还是云端照常完结、新 SW 凭 `cid` 重拉即可恢复，缺真机压测。
- `[DISPUTE]` **两代 `Tasks` 与无状态头报文**：SEP-1686（`tasks/result`）与 SEP-2663（`tasks/get`）不兼容且增 `Mcp-Method`/`Mcp-Name` 头；现役宿主实际报文与头校验缺抓包定论。

### 4. 融合后最优主线判断
**弃“靠 `Progress` 扛同步流”幻想，走“无状态底座 + 45s 软超时转云端锚点 + SW 双向字节管道”主线**：守住 v2.11+ 零会话池、零 SQLite 的 per-request 底座（兼容无状态头与旧握手），凭 `base64url(accountHash:cid:turnId)` 拿云端当状态库——<45s 走同步流带 `progress`（早传句柄）；逼近 60s、长推理或遇 SW 5m 强杀时，凭句柄异步回拉云端（`wait=false` 保底，嗅探套 SEP-1686/2663 `Tasks`）；SW 做认证字节管道（上行传 `file_paths`，下行代拉 `403` 媒体与 `.md` 落盘），仅回路径与摘要。
