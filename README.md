# 反重力舰队 (Antigravity Fleet)

基于 **Antigravity ACP**（`antigravity.exe acp --stdio`）与内置 **Pi**（`@mariozechner/pi-coding-agent --mode rpc`）双引擎的多智能体船长/船员分屏编排桌面工作台（Go + MyGo 原生桌面外壳 + React / TypeScript 前端）。

## 核心特性

- **常驻船长异步调度（Captain & Crew）**：船长通过内置 HTTP MCP（`dispatch_crew`、`read_crew`、`message_crew`、`task_create` / `task_update`、`clarify_questions`、`update_digest`）派发并统筹多名并行船员。
- **船长 + 船员左右并排实时分屏**：宽屏下在船长左侧主对话旁直接展开船员完整实时会话（思考/工具步骤、Markdown、Diff 切换、Worktree 合并与独立输入框），顶栏仅保留手工拖拽/新建的固定标签。
- **双引擎模型路由**：
  - 官方模型走 `antigravity.exe acp --stdio`；
  - 自定义 OpenAI / Anthropic 兼容模型通过内置 `@mariozechner/pi-coding-agent`（`--mode rpc`）运行，并桥接本地 MCP 工具与权限审批。
- **独立会话（Threads）**：支持秒开轻量独立对话窗口并随时一键升级为常驻船长。
- **Git Worktree 隔离与独立审查门禁**：支持为编码船员自动建立独立 Git Worktree，并通过 `/thermos`、`/interrogate`、`/deslop` 等 Poteto (`pstack`) 技能执行独立只读审查及冲突 Diff 预览合并。
- **Needs you 收件箱 & Captain Drive**：集中汇总待拍板澄清问题与命令权限审批，配合每船长独立 Drive 目录管理 `AGENTS.md`、`CREW.md`、`NOTES.md`、`DIGEST.md` 与 `skills/`。

## 目录结构

```text
├── desktop/                     # Go 桌面服务端、ACP/Pi 运行时管理、MyGo 原生壳
│   ├── cmd/captain-desktop/     # 桌面端入口与嵌入式 UI 资源
│   ├── internal/acp/            # 官方 Antigravity ACP 客户端
│   ├── internal/piagent/        # 内置 Pi RPC 运行时与 MCP 桥接扩展
│   ├── internal/server/         # WebSocket RPC / HTTP MCP 服务与船员编排
│   ├── internal/store/          # 状态与 JSONL 事件持久化
│   ├── internal/worktree/       # Git Worktree 隔离、Diff 与合并检查
│   └── third_party/mygo/        # 内聚的 MyGo 原生窗口库
├── src/
│   ├── shared/protocol.ts       # 前后端共享协议与类型定义
│   └── ui/                      # React + TypeScript 单文件前端界面
├── skills/                      # 船长/船员内建基础技能模板
└── scripts/                     # 单文件构建与桌面端打包脚本
```

## 环境要求

- **Node.js** >= 22 + **npm**
- **Go** >= 1.27（Windows 桌面构建采用 `CGO_ENABLED=0`）
- **Antigravity CLI**（用于官方 ACP 模型）

## 本地开发与构建

```powershell
# 1. 安装前端与内置 Pi 依赖
npm install

# 2. 类型检查与构建前端单文件产物（dist/ui/index.html）
npm run check:ui
npm run build:ui

# 3. 运行 Go 后端单元测试
cd desktop
$env:CGO_ENABLED = "0"
go test ./internal/... ./cmd/...

# 4. 打包 Windows 原生桌面可执行文件（dist/captain-desktop.exe）
cd ..
powershell -ExecutionPolicy Bypass -File scripts/build-desktop.ps1
```
