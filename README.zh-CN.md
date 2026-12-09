# gemini-app-mcp

[![CI](https://github.com/Xhhemoing/gemini-app-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Xhhemoing/gemini-app-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](package.json)
[![Version](https://img.shields.io/badge/Version-2.11.0-6366f1.svg)](package.json)
[![Chrome MV3](https://img.shields.io/badge/Chrome%20Extension-MV3-4285F4.svg)](extension/manifest.json)

[English](README.md) | 简体中文

一个**零标签页、最小权限的 MCP Server**，让本地 AI Agent（Claude Code / Codex / Cursor / Windsurf / T3 Code 等）安全接入你日常已登录的 **Gemini Web App**（`https://gemini.google.com/app`）——直接复用你现有的 Gemini Web 订阅额度，**无需单独 API Key、无需重启 Chrome 或开启 CDP 端口、零弹窗、零抢焦点**。

> **免责声明**：`gemini-app-mcp` 为非官方社区开源工具，与 Google 无关。它通过复用你本机已登录的 Chrome 会话与非公开 Web 接口运行，Google 随时可能变更协议或触发风控。仅供个人本地开发与研究使用，严禁用于批量爬取或绕过登录、CAPTCHA、配额限制。

---

## 核心特性

- **默认全程零标签页**：常规对话、文件/目录上传（≤64KB 文本/代码自动内联）、`create_image` 生图、`gemini_get_conversation` 读取对话、`gemini_list_notebooks`（`notebookIds` 挂载 NotebookLM）、`gemini_list_gems`（`gemId`）、`gemini_tasks`（云端定时任务）、`gemini_usage` 与 `gemini_status`（默认 `ensureOpen=false`）全部走 Chrome MV3 Service Worker 直连，不打开浏览器标签页。
- **零残留历史清理**：一次性 `gemini_ask` 调用默认注入原生临时对话标记并配合持久化 `CleanupQueue` 兜底删除，即便思考中途取消或超时也不会污染你的 Gemini 侧边栏。需要保留多轮上下文时传 `keepInHistory: true` 或 `sessionKey` 即可。
- **Deep Research 云端脱钩**：仅在确认 `"Start research"` 阶段短时使用后台标签页，确认后立刻关闭，后续 5–45 分钟零标签页轮询云端直至出稿。
- **无锁并发、默认 Carbon 高思考与长任务韧性**：默认路由至 `Carbon` 并开启高思考模式（默认 420s 超时，流式超时时自动保留已输出正文并标记 `partial: true`，永不默认降级到 `Hydrogen`）；支持 `Carbon` + `Neon` 零标签页双路并行调研、135s 同步软转异步、`saveToFile` 落盘全文时内联自动瘦身为 2,500 字预览、可选多账号槽位负载均衡（`GEMINI_AUTH_USER_POOL=0,1` 或在 `bridge.json` 配置 `authUserPool`）以及 `gemini_poll(jobIds=[...])` 批量轮询。
- **真正零 Playwright 纯扩展运行**：扩展模式核心链路零顶层 `playwright` 导入，配合 `npm install --omit=optional` 即可轻量启动，无需下载浏览器内核。
- **内置本地 OpenAI 兼容 HTTP 网关（`http://127.0.0.1:17321/v1`）**：在守护进程同端口复用 `bridge.json` Bearer 鉴权暴露 `GET /v1/models`（支持 `?include_notebooks=1` 自动列出你的 NotebookLM 笔记本）、`POST /v1/chat/completions`（流式 SSE / 非流式 JSON，内置 `gemini-fast` / `gemini-carbon` / `gemini-council` / `gemini-council-brief` / `gemini-notebook:<id>`）与 `POST /v1/images/generations`（零标签页生图返回 `b64_json`），让任意本地应用或 OpenAI SDK 零账单直连。

```mermaid
flowchart LR
  A["MCP 客户端 (Claude Code / Codex / Cursor)"] -->|"stdio (--connect)"| B["本地守护进程 (127.0.0.1:17321)"]
  B <-->|"本机 WS + 双向 HMAC-SHA256"| C["Chrome MV3 Service Worker (零标签页)"]
  C <-->|"同源会话 RPC"| D["gemini.google.com"]
```

---

## 环境要求

- **Node.js `>= 20`**
- **Google Chrome**（或 Edge / Brave 等 Chromium 116+ 浏览器），且已在其中登录 `https://gemini.google.com/app`

---

## 快速上手（3 分钟，跨平台）

### 1. 构建并一键生成本地配对

```bash
git clone https://github.com/Xhhemoing/gemini-app-mcp.git
cd gemini-app-mcp
npm install --omit=optional   # 如需 Playwright 兜底模式可直接运行 npm install
npm run build
npm run setup
```

`npm run setup` 会在系统应用数据目录生成 64 位随机 HMAC 密钥 `bridge.json`，自动写入已 `.gitignore` 的 `extension/local-config.json`，并打印可直接粘贴的 MCP 客户端配置。

### 2. 在 Chrome 加载扩展

1. 打开已登录 Gemini 的 Chrome，进入 `chrome://extensions`。
2. 右上角打开 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本项目的 `extension/` 目录。
4. 点击扩展图标自动配对。守护进程启动前显示 **待命 / Standby**，启动后显示 **已连接 / Connected**。

### 3. 注册到你的 MCP 客户端

Chrome 扩展是默认驱动。`--connect` 在 Windows / macOS / Linux 上均会按需启动本地守护进程（`127.0.0.1:17321`）。

**Claude Code CLI**：
```bash
claude mcp add gemini-app -- node /abs/path/to/gemini-app-mcp/dist/index.js --connect
```

**Cursor（`.cursor/mcp.json`）/ 通用 MCP JSON**：
```json
{
  "mcpServers": {
    "gemini-app": {
      "command": "node",
      "args": ["/abs/path/to/gemini-app-mcp/dist/index.js", "--connect"]
    }
  }
}
```

**Codex（`~/.codex/config.toml`）**：
```toml
[mcp_servers.gemini-app]
command = "node"
args = ["/abs/path/to/gemini-app-mcp/dist/index.js", "--connect"]
```

---

## 典型用法示例

### 1. 零上传挂载 NotebookLM 知识库
```json
// 第 1 步：零标签页获取你的 NotebookLM 笔记本列表
{ "tool": "gemini_list_notebooks", "arguments": {} }

// 第 2 步：在一次性调研中直接挂载笔记本并落盘
{
  "tool": "gemini_ask",
  "arguments": {
    "model": "Neon",
    "notebookIds": ["<notebook-id>"],
    "prompt": "总结这些文档中的核心架构约束与风险点。",
    "saveToFile": "./docs/research/summary.md"
  }
}
```

### 2. 云端定时任务管理（`gemini_tasks`）
在 Google 云端创建、修改、暂停、恢复或删除定时任务，零本地 CPU 消耗：
```json
{
  "tool": "gemini_tasks",
  "arguments": {
    "action": "create",
    "title": "每周 AI 开源雷达",
    "prompt": "汇总过去 7 天主流开源 AI Agent 与 MCP 生态的重要版本更新。",
    "unit": "week",
    "daysOfWeek": [1],
    "hour": 9,
    "minute": 0,
    "timeZone": "Asia/Shanghai"
  }
}
```
支持动作：`list`、`get`、`create`、`update`、`pause`、`resume`、`confirm`、`delete`。

### 3. 异步 Deep Research 与批量并发轮询
```json
// 发起异步 Deep Research（自动确认研究计划后立即关页，零标签页云端跟进）
{
  "tool": "gemini_ask",
  "arguments": {
    "feature": "deep_research",
    "wait": false,
    "prompt": "对比 2026 年浏览器端 WebGPU LLM 推理框架的性能与生态。",
    "saveToFile": "./docs/research/webgpu-runtimes.md"
  }
}

// 任一任务结束或等待确认研究计划时，返回全部任务快照
{ "tool": "gemini_poll", "arguments": { "jobIds": ["job_1", "job_2"] } }
```

`gemini_poll` 默认最多等待 25 秒。传 `waitMs: 0` 可立即获取快照。客户端订阅进度时，等待期间会收到保活通知。

---

## 安全与最小权限矩阵

完整威胁模型与漏洞披露说明见 [SECURITY.md](SECURITY.md)。

| 安全防线 | 保障机制（由 `npm run check` 静态强制校验） |
| --- | --- |
| **最小扩展权限** | 仅申请 `tabs`、`scripting`、`storage`、`alarms`；**绝不申请** `cookies`、`<all_urls>`、`debugger`、`activeTab`、`webRequest`。 |
| **精准域名白名单** | 仅限 `gemini.google.com`、`content-push.googleapis.com`（上传）与 Google 图片 CDN（生图下载）。 |
| **本机双向认证** | 仅监听 `127.0.0.1`，校验 `Host` 与 `chrome-extension://` `Origin`（防 CSWSH），执行双向 HMAC-SHA256 握手。 |
| **零弹窗 / 零抢焦点** | `scripts/check-guardrails.mjs` 静态禁止 `chrome.windows.create`、`focused: true` 及无条件 `active: true`。 |
| **凭据与符号链接拦截** | 单文件与目录打包均拒绝 `.env*`、`bridge.json`、`local-config.json`、`auth.json`、`*.pem`、`*.key`、`*secret*`、`*credential*`、`*cookie*` 及所有符号链接（`fs.lstat`）。 |
| **绝不绕过人机校验** | 遇到登录失效、2FA 或 CAPTCHA 立即停机返回 `needs_login` / `needs_human_verification`。 |

---

## MCP 工具

扩展默认提供 `gemini_ask`、`gemini_poll`、`gemini_sessions`、`gemini_status`、`gemini_usage`、`gemini_get_conversation`、`gemini_list_conversations`、`gemini_list_notebooks`、`gemini_list_gems` 和 `gemini_tasks`。

调用 `gemini_ask` 时，传 `sessionKey` 复用命名会话，传 `conversationId` 续接已有对话，或传 `keepInHistory: true` 保留单次对话。这三种用法以及 Deep Research、Canvas 都会自动使用会话模式。其他单次调用在支持时使用临时模式，默认清理远端对话。旧调用仍可传 `isolation` 或 `newChat`。

`gemini_list_conversations` 在默认扩展模式下无需打开标签页即可读取 Gemini Web 历史记录（需要扩展 2.4.0 或更高版本）。列出、读取或绑定会话时可传 `authUser` 指定账号。`gemini_status(includeUsage=true)` 在 `usage` 返回所选账号配额，在 `usageByAuthUser` 返回配置池中每个账号的配额。

Playwright/CDP 模式或设置了 `GEMINI_LEGACY_DOM_TOOLS=1` 的扩展模式还会提供 `gemini_new_chat`、`gemini_send_message`、`gemini_stop_generation`、`gemini_wait_for_ready`、`gemini_open_conversation`、`gemini_list_models` 和 `gemini_select_model`。`gemini_screenshot` 仅在 Playwright/CDP 模式下可用。

---

## 常见问题排查

- **扩展配对**：弹窗显示 **未连接 / Disconnected** 时，重新读取 setup 配置或导入 `bridge.json`。显示 **待命 / Standby** 时，通过 `--connect` 启动 MCP 客户端即可唤起守护进程。
- **端口 `17321` 冲突**：在 MCP 客户端环境变量和扩展弹窗同时修改 `GEMINI_EXTENSION_PORT`（如 `17322`）。
- **返回 `needs_login` 或 `needs_human_verification`**：在同一 Chrome 窗口打开 `https://gemini.google.com/app` 手动完成登录或验证，再调用 `gemini_status` 即可恢复。
- **Chrome 多账号切换**：在扩展弹窗填入账号槽位（如 `1` 对应 `/u/1/app`），或在工具参数中传 `authUser: "1"`。
- **Playwright 兜底模式**：用 `npm install playwright` 安装依赖，直接启动服务端入口并设置 `GEMINI_DRIVER=playwright`，或通过 `GEMINI_CDP_URL` 连接已有浏览器。

---

## 开发与验证

```bash
npm run check      # 最小权限、零弹窗、三处版本号一致与隐私路径守卫
npm run build      # TypeScript 编译
npm test           # 全量单测 + 扩展 E2E + Playwright 集成测试
```

## 开源协议

[MIT](LICENSE)
