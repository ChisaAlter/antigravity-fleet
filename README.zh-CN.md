[English](README.md) | [简体中文](README.zh-CN.md)

# 白洞 (Whitehole)

> **独立第三方与商标声明**：白洞（Whitehole）为独立的开源第三方多智能体桌面工作台，兼容 **Google Antigravity™ ACP** 与内置 Pi 引擎，与 Google LLC 无隶属、合作或官方背书关系。*Google Antigravity™* 为 Google LLC 的注册商标或产品名称。

基于官方 **Google Antigravity™ ACP**（`agy acp --stdio` / `antigravity.exe acp --stdio`）与内置 **Pi**（`@mariozechner/pi-coding-agent --mode rpc`）双引擎的多智能体船长/船员分屏编排桌面工作台（Go + MyGo 原生桌面外壳 + React / TypeScript 单文件前端）。

## 核心特性

- **常驻船长异步调度（Captain & Crew）**：船长通过内置 HTTP MCP 工具（`dispatch_crew`、`list_crew`、`read_crew`、`message_crew`、`archive_crew`、`task_list` / `task_create` / `task_update`、`drive_read` / `drive_write`、`clarify_questions`、`update_digest`）派发并统筹多名并行船员；船员则通过 HMAC 隔离的 `crew` MCP 工具（`report_to_captain`、`issue_read`、`issue_update`、`clarify_questions`）安全回传进展与报告。
- **船长 + 船员左右并排实时分屏**：宽屏下在船长左侧主对话旁直接展开船员完整实时会话（思考/工具步骤、Markdown、Diff 切换、Worktree 合并与独立输入框），顶栏仅保留手工拖拽/新建的固定标签。
- **双引擎模型路由**：
  - 官方模型通过未修改的官方 `agy acp --stdio`（或 `antigravity.exe acp --stdio`）运行；
  - 自定义 OpenAI / Anthropic 兼容模型通过内置 `@mariozechner/pi-coding-agent`（`--mode rpc`）运行，使用用户自填独立 API Key 与 Base URL，并桥接本地 MCP 工具与权限审批。
- **独立会话（Threads）**：支持秒开轻量独立对话窗口并随时一键升级为常驻船长。
- **Git Worktree 隔离与独立审查门禁**：支持为编码船员自动建立独立 Git Worktree，并通过 `/thermos`、`/interrogate`、`/deslop` 等 Poteto (`pstack`) 技能执行独立只读审查及冲突 Diff 预览合并。
- **Needs you 收件箱 & Captain Drive**：集中汇总待拍板澄清问题与命令权限审批，配合每船长独立 Drive 目录管理 `AGENTS.md`、`CREW.md`、`NOTES.md`、`DIGEST.md`、`reports/` 与 `skills/`。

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
   - 个人 Google 账号默认可能将交互数据用于改进模型，如需隐私隔离请在「设置 → 运行环境与远程节点」按需开启 `--disable-telemetry`（及 `--sandbox`），或在 Google 账号侧关闭数据共享；
   - 根据 Antigravity 条款，用户需自行对 AI Agent 执行操作、权限审批决定以及生产环境接入承担判断与监督责任。

## 目录结构

```text
├── desktop/                     # Go 桌面服务端、ACP/Pi 运行时管理、MyGo 原生壳
│   ├── cmd/captain-desktop/     # Windows 桌面端入口、原生壳钩子与嵌入式 UI 资源
│   ├── internal/acp/            # 官方 Antigravity ACP 客户端、CLI 发现与参数白名单
│   ├── internal/piagent/        # 内置 Pi RPC 运行时与 MCP 桥接扩展
│   ├── internal/server/         # WebSocket RPC / HTTP MCP 服务与船员编排
│   ├── internal/store/          # 原子状态存储与分片 JSONL 事件持久化
│   ├── internal/worktree/       # Git Worktree 隔离、Diff 与合并检查
│   └── third_party/mygo/        # 内聚的 MyGo 原生窗口库（MIT License）
├── src/
│   ├── shared/protocol.ts       # 前后端共享协议与类型定义
│   └── ui/                      # React + TypeScript 单文件前端界面
├── skills/                      # 船长/船员内建基础技能模板
└── scripts/                     # 桌面端构建（build-desktop.ps1）、本机安装（install-local.ps1）与跨平台发版打包（package-release.mjs）
```

## 环境要求

- **Node.js** >= 22 + **npm**
- **Go** >= 1.27（Windows 与 macOS 均通过纯 Go / `purego` 方案启用 `CGO_ENABLED=0` 编译）
- **Antigravity CLI**（用于官方 ACP 模型；如尚未登录，请先在本机终端运行 `agy acp --login` 或 `antigravity.exe acp --login` 完成认证）

## 本地开发、测试与构建

```powershell
# 1. 安装前端与内置 Pi 依赖
npm ci

# 2. 类型检查与构建前端单文件产物（dist/ui/index.html）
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

## Windows 本机一键安装

运行以下命令将编译并安装 `captain-desktop.exe` 至 `%LOCALAPPDATA%\Programs\Whitehole`，同时生成桌面与开始菜单快捷方式（`白洞.lnk`）：

```powershell
npm run install:local
# 如已提前构建好 dist/captain-desktop.exe，可跳过编译直接安装：
powershell -ExecutionPolicy Bypass -File scripts/install-local.ps1 -SkipBuild
```

> **关于自定义 Pi 模型的路径提示**：脱离源码仓库直接从安装目录启动时，若需启用自定义 Pi 模型通道，请全局安装 `@mariozechner/pi-coding-agent`（`npm i -g @mariozechner/pi-coding-agent`），或配置 `PI_BIN_PATH` / `CAPTAIN_PI_ROOT` 指向对应的本地包目录。

## 打包 Windows 与 macOS 发行版

运行以下命令可将 Windows x64（`.zip`）、macOS Apple Silicon（`darwin-arm64` `.tar.gz`）与 macOS Intel（`darwin-amd64` `.tar.gz`）的完整桌面包（含标准 `Whitehole.app` 结构、`AppIcon.icns`、`Info.plist` 与 POSIX 可执行权限位）及 `SHA256SUMS.txt` 输出至 `dist/release/`：

```powershell
npm run package:release
# 按需筛选目标或跳过前端重编：
node scripts/package-release.mjs --targets=windows-amd64,darwin-arm64 --skip-ui
```

> **macOS 签名与 Gatekeeper 说明**：交叉编译的 `darwin/arm64` 产物包含 Go 链接器自动生成的 ad-hoc 签名（`LC_CODE_SIGNATURE`），未经 Apple Developer ID 公证。若从网络下载压缩包并在 macOS 真机首次打开，请通过系统隐私设置允许运行或在 macOS 本机使用 Apple Developer ID 证书重签。

## 开源许可

- 本项目基于 [MIT License](LICENSE) 开源。
- 内置原生窗口层 `desktop/third_party/mygo` 基于 MIT License 授权，许可文本见 [desktop/third_party/mygo/LICENSE](desktop/third_party/mygo/LICENSE)。
