<div align="center">
  <img src="assets/icon-app.svg" alt="Whitehole Logo" width="76" height="76" />
  <h1>Whitehole</h1>
  <p>
    <strong>多智能体「船长 / 船员」分屏编排桌面工作台</strong><br />
    兼容官方 <strong>Google Antigravity™ ACP</strong> 与内置 <strong>Pi</strong> RPC 双引擎，基于纯 Go 原生桌面壳构建。
  </p>

  <p>
    <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
  </p>

  <p>
    <a href="https://github.com/ChisaAlter/antigravity-fleet/releases"><img src="https://img.shields.io/badge/release-v0.2.0-2563EB?style=flat-square" alt="Release v0.2.0" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-188038?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/Go-1.27%2B%20(CGO__ENABLED%3D0)-00ADD8?style=flat-square&logo=go&logoColor=white" alt="Go 1.27+" />
    <img src="https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22+" />
    <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS-555555?style=flat-square" alt="Windows | macOS" />
    <img src="https://img.shields.io/badge/engines-Antigravity%20ACP%20%26%20Pi%20RPC-5E35B1?style=flat-square" alt="Antigravity ACP & Pi RPC" />
  </p>
</div>

> [!NOTE]
> **独立第三方与商标声明**：Whitehole 为独立的开源第三方多智能体桌面工作台，兼容 **Google Antigravity™ ACP** 与内置 Pi 引擎，与 Google LLC 无隶属、合作或官方背书关系。*Google Antigravity™* 为 Google LLC 的注册商标或产品名称。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/workspace-split-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/workspace-split-light.png" />
    <img alt="Whitehole 船长与船员左右并排实时分屏工作区" src="assets/screenshots/workspace-split-dark.png" width="100%" />
  </picture>
</p>

---

## 为什么选择 Whitehole？

当一个工程任务同时涉及架构拆解、多模块并发编码、测试与代码审查时，传统单窗口 AI 对话很快会遇到上下文塞满、分支切换割裂、权限审批零散的问题。

**Whitehole** 将多智能体开发抽象为 **「常驻船长 + 多名并行船员（Captain & Crew）」** 的分屏协作工作台：

- 你只需要与 **船长** 对齐目标、约束与关键技术拍板；
- 船长自动拆解任务、在隔离的 Git Worktree 中并行派发 **船员** 推进实现、触发独立只读审查门禁，并把阶段进展汇总到主线；
- 所有需要人类判断的高危命令授权、批量派发确认或方案选型澄清，都会统一收敛到支持纯键盘操作的 **待你审批（Needs you）** 收件箱（也可通过端到端加密中继在手机端远程处理）。

---

## 核心特性

- **常驻船长异步调度（Captain & Crew）**
  - 船长通过内置 HTTP MCP 工具（`dispatch_crew`、`list_crew`、`read_crew`、`message_crew`、`archive_crew`、`task_list` / `task_create` / `task_update`、`drive_read` / `drive_write`、`clarify_questions`、`update_digest`）派发并统筹多名并行船员。
  - 船员通过 HMAC 隔离的 `crew` MCP 工具（`report_to_captain`、`issue_read`、`issue_update`、`clarify_questions`）安全回传进展与报告。
- **船长 + 船员左右并排实时分屏**
  - 宽屏下在船长主对话旁直接展开任意船员的完整实时会话：思考与工具步骤、语法高亮代码块、Mermaid 图表、KaTeX 公式、OpenUI 生成式卡片、Diff 视图、Worktree 合并控制与独立输入框。
- **双引擎模型路由**
  - **官方 ACP 通道**：通过未修改的官方 `agy acp --stdio`（或 `antigravity.exe acp --stdio`）运行官方模型；
  - **自定义 Pi RPC 通道**：通过内置 `@mariozechner/pi-coding-agent`（`--mode rpc`）运行用户自填 API Key 与 Base URL 的 OpenAI / Anthropic 兼容模型，完整桥接本地 MCP 工具与人工权限审批。
- **独立会话（Threads）与一键升格**
  - 支持秒开轻量级单智能体独立对话窗口，随时一键升级为可调度船员舰队的常驻船长。
- **Git Worktree 隔离与独立审查门禁**
  - 为编码船员自动创建独立 Git Worktree 互不踩踏；可选开启 `/thermos`、`/interrogate`、`/deslop` 等独立只读审查门禁，支持冲突检测与统一 Diff 预览合并。
- **待你审批收件箱（Needs you）& Captain Drive**
  - 集中汇总澄清提问、批量派发确认与高危命令/越界写入权限审批；每个船长拥有专属 Drive 目录沉淀 `AGENTS.md`、`CREW.md`、`NOTES.md`、`DIGEST.md`、`reports/` 与 `skills/`。
- **纯 Go 原生桌面壳 + 端到端加密远程中继**
  - 桌面端基于 **Go + MyGo**（`CGO_ENABLED=0` 纯 Go 跨平台构建）+ 内嵌 **React 19 / TypeScript** 前端，告别重型 Electron 运行时；
  - 内含零账号、零数据库、纯内存盲转发 WebSocket 中继 `relay/`（Ed25519 宿主机签名校验 + Noise 端到端加密帧）及移动端伴侣 **Whitehole Mobile**（`mobile/`）。

---

## 界面一览

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/workspace-split-light.png" alt="浅色模式船长与船员左右分屏" />
      <p align="center"><sub><strong>船长 + 船员并排实时分屏（浅色主题）</strong><br />左侧船长汇报与内联澄清卡，右侧实时查看船员 Worktree 编码与单测过程。</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/needs-you-inbox.png" alt="Needs you 待你审批收件箱" />
      <p align="center"><sub><strong>Needs you 待你审批收件箱</strong><br />支持纯键盘快速导航，集中处理批量派发确认（难度分档 / Worktree 隔离）与方案选型。</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/settings-models.png" alt="双引擎模型与编排配置" />
      <p align="center"><sub><strong>双引擎模型与编排设置</strong><br />统一管理官方 Antigravity ACP 模型目录与内置 Pi 自定义 OpenAI / Anthropic 端点。</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/settings-remote.png" alt="端到端加密手机远控与配对" />
      <p align="center"><sub><strong>手机远控与端到端加密配对</strong><br />基于 Noise 协议的盲转发中继、托盘驻留、防休眠保活与 180 秒单次配对二维码。</sub></p>
    </td>
  </tr>
</table>

---

## 架构概览

```mermaid
flowchart LR
  UI["React 19 + TypeScript 前端<br/>(内嵌单文件 / 分块构建产物)"] <-->|"WebSocket RPC"| Server["Go 桌面服务端<br/>(MyGo 原生壳, CGO_ENABLED=0)"]
  Server --> Store["原子状态索引 &amp; 分片 JSONL 存储<br/>+ 每船长独立 Drive"]
  Server --> Worktree["Git Worktree 隔离<br/>Diff 与独立审查门禁"]
  Server <-->|"HTTP MCP + HMAC 船员隔离"| Engines
  subgraph Engines["双引擎 Agent 运行时"]
    ACP["官方 Antigravity CLI<br/>(agy acp --stdio)"]
    Pi["内置 Pi RPC 引擎<br/>(@mariozechner/pi-coding-agent)"]
  end
  Server <-->|"Noise E2E + Ed25519 鉴权"| Relay["盲转发中继 (relay/)<br/>零账号 / 零数据库"]
  Relay <-->|"扫码配对 + 零明文推送唤醒"| Mobile["Whitehole Mobile (mobile/)"]
```

---

## 合规边界与安全声明

本项目的架构与交互严格对齐 **2026-12-01** 更新版 [Google Antigravity Additional Terms of Service](https://antigravity.google/terms)（第 6 条）与 [ACP 官方集成规范](https://antigravity.google/docs/ide/extensions/acp)：

1. **仅调用未修改的官方运行时与受支持接口**：
   - 桌面端仅发现并启动未修改的官方 Antigravity CLI（`agy` / `antigravity.exe`），并显式拒绝 Electron 桌面 GUI 主程序误入（如检测 `resources.pak`）；
   - 仅使用官方白名单 ACP stdio 参数（`acp --stdio` 及可选 `--sandbox`、`--disable-telemetry`），绝不传入权限绕过（`--dangerously-skip-permissions`）、UA 伪装或后端端点覆盖参数；
   - `initialize` 握手如实上报第三方客户端标识 `whitehole-desktop`，并在协商服务端 `agentCapabilities` 后优先使用 ACP 标准 `systemPrompt`（`mode: "append"`），仅在旧版 CLI 不声明该能力时回退至 `_meta.antigravity.systemPrompt.append` 兼容扩展（内置初始目录移除硬编码 Partner 模型，实际可用模型完全由官方 ACP 服务端实时返回决定）。
2. **零凭证提取、池化与原始模型代理**：
   - 不读取、提取、缓存或轮换用户的个人 Google / Antigravity OAuth Token；认证与会话延续完全交由官方 CLI 原生管理；
   - 不将 Antigravity harness 改装为对外暴露 OpenAI/Anthropic 协议的原始模型代理（raw model proxy）；
   - 自定义模型通道（Pi RPC）使用独立内存存储（`AuthStorage.inMemory`）与用户自行配置的外部 API Key，与 Antigravity 运行时物理隔离；
   - 根据 2026-12-01 最新条款第 6 条，通过官方 ACP、子代理、MCP 服务器及受支持的提示词扩展运行未修改的官方 harness 属于明文允许范围，相关产品限制仅影响 Antigravity 访问而不连坐个人主 Google 账号。
3. **默认安全基线、自动唤醒熔断、隐私与用户监督责任**：
   - 开箱默认权限模式已收紧为 `accept-edits`（终端命令与越界写入仍需人工审批），并行船员上限为 `12`，且船员完工自动唤醒船长设有连续 `8` 轮自动熔断器，防止循环失控或触发服务端高频限流；
   - 个人 Google 账号默认可能将交互数据用于改进模型，如需隐私隔离请在「设置 → 运行环境与节点」按需开启 `--disable-telemetry`（及 `--sandbox`），或在 Google 账号侧关闭数据共享；
   - 根据 Antigravity 条款，用户需自行对 AI Agent 执行操作、权限审批决定以及生产环境接入承担判断与监督责任。

---

## 环境要求

- **Node.js** >= 22 + **npm**
- **Go** >= 1.27（Windows 与 macOS 均通过纯 Go / `purego` 方案启用 `CGO_ENABLED=0` 编译）
- **Antigravity CLI**（用于官方 ACP 模型；如尚未登录，请先在本机终端运行 `agy acp --login` 或 `antigravity.exe acp --login` 完成认证）

---

## 本地开发、测试与构建

```powershell
# 1. 安装前端与内置 Pi 依赖
npm ci

# 2. 类型检查与构建前端产物（dist/ui/）
npm run check
npm run build:ui

# 3. 运行 Go 后端单元测试
cd desktop
$env:CGO_ENABLED = "0"
go test ./internal/... ./cmd/...

# 4. 打包 Windows 原生桌面可执行文件（dist/captain-desktop.exe）
cd ..
npm run build:desktop
```

> 若本机使用自定义 Go/MyGo 工具链环境脚本，可在执行 `npm run build:desktop` 前先设置 `$env:CAPTAIN_GO_ENV_SCRIPT`。

---

## Windows 本机一键安装

运行以下命令将编译并安装 `captain-desktop.exe` 至 `%LOCALAPPDATA%\Programs\Whitehole`，同时生成桌面与开始菜单快捷方式（`Whitehole.lnk`）：

```powershell
npm run install:local
# 如已提前构建好 dist/captain-desktop.exe，可跳过编译直接安装：
powershell -ExecutionPolicy Bypass -File scripts/install-local.ps1 -SkipBuild
```

> **关于自定义 Pi 模型的路径提示**：脱离源码仓库直接从安装目录启动时，若需启用自定义 Pi 模型通道，请全局安装 `@mariozechner/pi-coding-agent`（`npm i -g @mariozechner/pi-coding-agent`），或配置 `PI_BIN_PATH` / `CAPTAIN_PI_ROOT` 指向对应的本地包目录。

---

## 打包 Windows 与 macOS 发行版

运行以下命令可将 Windows x64（`.zip`）、macOS Apple Silicon（`darwin-arm64` `.tar.gz`）与 macOS Intel（`darwin-amd64` `.tar.gz`）的完整桌面包（含标准 `Whitehole.app` 结构、`AppIcon.icns`、`Info.plist` 与 POSIX 可执行权限位）及 `SHA256SUMS.txt` 输出至 `dist/release/`：

```powershell
npm run package:release
# 按需筛选目标或跳过前端重编：
node scripts/package-release.mjs --targets=windows-amd64,darwin-arm64 --skip-ui
```

> **macOS 签名与 Gatekeeper 说明**：交叉编译的 `darwin/arm64` 产物包含 Go 链接器自动生成的 ad-hoc 签名（`LC_CODE_SIGNATURE`），未经 Apple Developer ID 公证。若从网络下载压缩包并在 macOS 真机首次打开，请通过系统隐私设置允许运行或在 macOS 本机使用 Apple Developer ID 证书重签。

---

## 自建盲转发中继（`relay/`）

如需在自有服务器上部署移动端端到端加密中继服务：

```bash
cd relay
docker compose up -d --build
```

中继服务端零账号、零数据库、零明文留存，仅校验宿主机 Ed25519 签名并转发 Noise 加密二进制帧。详细 WSS 反向代理（Caddy / Nginx）与零明文推送唤醒配置请参阅 [relay/README.md](relay/README.md)。

---

## 目录结构

```text
├── assets/                      # 应用图标、SVG Logo 与界面截图
├── desktop/                     # Go 桌面服务端、ACP/Pi 运行时管理、远程加密与 MyGo 原生壳
│   ├── cmd/captain-desktop/     # Windows/macOS 桌面端入口、原生壳钩子与嵌入式 UI 资源
│   ├── cmd/hostprobe/           # 内嵌 Harness / Crew 闭环验证工具
│   ├── internal/acp/            # 官方 Antigravity ACP 客户端、CLI 发现与参数白名单
│   ├── internal/piagent/        # 内置 Pi RPC 运行时与 MCP 桥接扩展
│   ├── internal/remote/         # Noise 端到端加密远程管理与设备配对存储
│   ├── internal/server/         # WebSocket RPC / HTTP MCP 服务与船员编排
│   ├── internal/store/          # 原子状态存储与分片 JSONL 事件持久化
│   ├── internal/worktree/       # Git Worktree 隔离、Diff 与合并检查
│   └── third_party/mygo/        # 内聚的 MyGo 原生窗口库（MIT License）
├── mobile/                      # Whitehole Mobile 移动端应用与 Rust Noise/QR 原生扩展
├── plugins/dsh-captain/         # 面向内嵌 Harness Host 的独立 Cordis 服务插件
├── relay/                       # 零账号、零数据库、纯内存 Ed25519 + Noise 盲转发中继
├── skills/                      # 船长/船员内建基础技能模板
├── src/
│   ├── shared/protocol.ts       # 前后端共享协议与类型定义
│   └── ui/                      # React 19 + TypeScript 前端界面（OpenUI / Mermaid / KaTeX）
└── scripts/                     # 桌面端构建、Pi 打包、UI 自动化验证、本机安装与跨平台发版脚本
```

---

## 鸣谢

- **[LINUX DO](https://linux.do/)（L 站）**：特别感谢 **LINUX DO** 社区——一个真诚、友善、团结、专业的开源与技术交流家园。感谢社区佬友们在创意碰撞、技术探讨与开源推广中给予的灵感与支持！
- **核心开源生态致谢**：
  - [MyGo](desktop/third_party/mygo/LICENSE) — 轻量级纯 Go 原生桌面窗口层（`CGO_ENABLED=0`）
  - [@mariozechner/pi-coding-agent](https://github.com/badlogic/pi-mono) — 支撑自定义 OpenAI / Anthropic 兼容端点的嵌入式 RPC 引擎
  - [OpenUI](https://github.com/thesysdev/openui)、[Mermaid](https://mermaid.js.org/) 与 [KaTeX](https://katex.org/) — 富交互生成式界面、架构图表与公式渲染支持

---

## 开源许可

- 本项目基于 [MIT License](LICENSE) 开源。
- 内置原生窗口层 `desktop/third_party/mygo` 基于 MIT License 授权，许可文本见 [desktop/third_party/mygo/LICENSE](desktop/third_party/mygo/LICENSE)。
