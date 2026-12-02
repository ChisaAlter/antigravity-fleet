# 打包与 runtime 装配（PACKAGING）

> 2026-12-01 建立。维护者：`scripts/assemble-runtime.mjs` 与本文件同步更新。

本文档定义 `captain-desktop.exe` 的自包含分发形态：dist 布局、runtime 装配命令、
裁剪决策、版本对齐纪律。装配管线的实证基线见文末「验证」。

## dist 布局

```text
dist/
├── captain-desktop.exe            # Go+MyGo 壳（scripts/build-desktop.ps1 产物）
├── hostprobe.exe                  # 验收用探针（go build ./cmd/hostprobe，可不入包）
├── ui/                            # 前端单文件产物（嵌入 exe 前的中间物）
└── runtime/                       # 装配产物，由 scripts/assemble-runtime.mjs 整体拥有
    ├── deepseek-harness/          # DSH Host runtime（依赖闭包 + pnpm 链接图）
    │   ├── package.json           # 版本元数据（HarnessVersion 读取）
    │   ├── apps/cli/              # CLI bundle（lib/bin.js 入口）+ 裁剪后 node_modules 链接
    │   ├── apps/web/dist/         # Web 静态资产（dsh web 服务）
    │   ├── packages/ vendor/ native/   # 闭包内 workspace 包（lib/、assets、cordis 组合文件）
    │   └── node_modules/.pnpm/    # 闭包内外部依赖实体 + 重建的链接农场
    ├── node/
    │   └── node.exe               # vendored Node.js v24.22.3（满足 ^24.22.3 || >=26.13.1）
    ├── captain-runtime-links.json # 链接清单（重定位后 relink 的依据）
    └── assembly-manifest.json     # 装配报告（版本、尺寸、链接数、裁剪决策）
```

`desktop/internal/paths/paths.go` 的解析顺序与此布局对应：exe 同目录
`runtime/deepseek-harness` 优先于开发 fallback，`runtime/node/node.exe` 优先于
PATH/Program Files。开发机上三种解析都可能命中，分发物里只有 runtime/ 布局命中——
验收以 hostprobe 输出的 `source=` 行为准（见「验证」）。

## 装配命令

```powershell
# 标准装配（幂等：先整体清理 dist/runtime 再重建，重复执行不累积）
node scripts/assemble-runtime.mjs

# 保留 LibreOffice 原生引擎（默认裁剪，WASM 兜底，省 ~190 MiB）
node scripts/assemble-runtime.mjs --include-office-native

# 自定义来源/目标/node
node scripts/assemble-runtime.mjs --source <harness-tree> --dest <runtime-dir> --node-bin <node.exe>

# 重定位后重建链接（见「junction 与重定位」）
node scripts/assemble-runtime.mjs --relink dist/runtime
```

装配耗时约 2 分钟（48 并发复制 ~4.9 万文件）。C 盘水位守卫：预计装配后空余低于
50 GiB 时脚本在任何复制前退出。源树只读；若 vendored 树正在并发重建导致
`bin.js` 暂时缺失，脚本自动等待重试。

## 必需面与裁剪决策

vendored 源树是完整开发 monorepo（2.6 GiB，devDependencies 含 typescript/eslint/
vitest/electron 等）。装配**不复制整树**，而是计算 `apps/cli` 的静态依赖闭包：

- 从 `apps/cli` 出发，沿每个包的 `dependencies` + `optionalDependencies` +
  `peerDependencies` 做 node 解析语义遍历（首个命中者优先，跟随 symlink 实体）。
  上游 `verify-cordis-config` 强制 cordis.yml 裸插件必须声明在解析清单的
  dependencies 中，因此静态闭包覆盖插件组合图。
- 闭包内 workspace 包**逐字复制**，但排除：node_modules 链接农场（按解析记录
  精确重建）、顶层 `tests/` 目录（运行时不加载，省 ~44 MiB）。
- `.pnpm` 单元整体复制实体文件；外部链接一律不跟随出树。
- **`.pnpm/node_modules` 隐藏 hoist 层必须重建**（实证发现）：
  `node-addon-native-custom-loader` 从自身模块上下文按名解析平台原生包，
  依赖 hoist 层兜底。装配只重建目标在闭包内的 hoist 链接（643 条），
  闭包外的 dev 依赖链接（999 条）不带入。
- **LibreOffice 原生引擎默认裁剪**：`@deepseek-ai/libreoffice-kit-win32-x64`
  （~190 MiB）是 office-to-pdf 的可选原生引擎；loader（`lib/index.js`
  `resolveEngine`）在原生包缺失时回退 WASM 引擎（保留，~145 MiB）。
  与 WhaleIsle 发布裁剪（`optionalNativeEnginesToSlim`）一致。
  `--include-office-native` 可恢复完整形态。
- 外平台 optional deps（darwin/linux/arm64 的 sharp/koffi/narb 变体）在 win32-x64
  源树上本就不存在，解析缺失属预期，仅作 tolerated 记录。

实证尺寸（harness 0.2.3-alpha.2）：

| 部分 | 尺寸 | 说明 |
|---|---|---|
| `runtime/deepseek-harness` | 648 MiB / 48932 文件 / 3687 junction | 闭包整体 |
| 其中 `node_modules/.pnpm` | 386 MiB | 325 个外部单元（WASM office 145、sherpa 22、node-pty 27、sharp 19） |
| 其中 `packages/` | 231 MiB | 361 个 workspace 包 |
| 其中 `apps/` | 29.5 MiB | cli bundle + web/dist 26 MiB |
| `runtime/node` | 90 MiB | node.exe 单文件（静态链接，无 dll 依赖，实证 standalone 运行） |
| **合计** | **~738 MiB** | 对比源树 2.6 GiB |

对照：实体化（materialize）所有链接需 2.4 GiB（zod 被链接 91 次、
cordis 365 次），**链接是 pnpm 布局的结构性需求，不可实体化**。

## node：vendored 决策

**vendored**（随包分发），理由：

1. harness engines 要求 `^24.22.3 || >=26.13.1`——精确版本窗口，用户机器上
  PATH/Program Files 的 node 版本不可控，prereq check 失败即产品不可用。
2. node.exe 单文件自包含（静态链接 ICU/v8，实证复制到空目录可运行），
  vendored 成本仅 90 MiB，无安装器/权限负担。
3. WhaleIsle 同样 vendored（`runtime/primary-runtime/dependencies/node/bin/node.exe`
  → `node/node.exe`），生产验证过的形态。
4. 装配时实证校验版本窗口，不满足即失败。

## 链接与重定位

pnpm 布局靠 symlink 图工作。装配在 Windows 上以 **junction** 重建全部 3687 条
目录链接（junction 创建不需要管理员权限；本机实证 symlink 创建 EPERM）。

**junction 是绝对路径 reparse point**：`dist/` 树在装配位置直接可用，但整树
移动/复制到别处后 junction 指向旧位置即失效。重定位后必须：

```powershell
node scripts/assemble-runtime.mjs --relink <新位置>/runtime
```

`--relink` 按 `captain-runtime-links.json`（根相对路径清单，随树分发）删除并
重建全部 junction，然后验证树闭合。未来安装器/压缩打包必须在安装后执行等价
relink 步骤（WhaleIsle 的 NSIS 安装器以同样机制处理）。压缩/复制工具不得
跟随 junction（robocopy 默认会实体化链接目标，体积爆炸且语义错误）。

## 版本对齐纪律

- **vendored 树升级后必须重新装配**。`assembly-manifest.json` 记录
  `harnessVersion`、`nodeVersion`、`source` 与装配时间——验收时对照
  `C:/AI/Deepseek-Harness-Desktop/vendor/deepseek-harness/package.json` 的
  version，不一致即过期产物。
- `apps/cli/package.json` 的 `workspace:` 依赖规格在装配副本中被重写为 semver
  （移植自 WhaleIsle `normalizePackagedCliManifest`）：否则 DSH 的
  `officialBundleInstallTarget()` 会把 runtime 误判为完整 monorepo 源码检出，
  按需安装官方 bundle（subagent-codex 等）时失败。装配实证重写 91 条。
- 装配是幂等的全量重建：先清 `dist/runtime` 再装配，重复执行不累积中间物
  （实证两次运行输出一致）。`dist/` 整体在 `.gitignore` 内，产物不进 git。

## 验证

装配后实证 boot（hostprobe 走完整宿主监督链：启动 Host→等待 ready→RPC
session/list+create→mux $events→清理）：

```powershell
cd desktop; $env:CGO_ENABLED='0'; go build -o ../dist/hostprobe.exe ./cmd/hostprobe; cd ..
cd dist
# 清空环境变量，证明解析自 runtime/ 布局而非开发 fallback
env -u CAPTAIN_DSH_ROOT -u CAPTAIN_NODE_BIN ./hostprobe.exe
```

通过判据（2026-12-01 实证输出）：

```text
hostprobe: harness_root=C:\AI\agy-captain\dist\runtime\deepseek-harness source=executable runtime/deepseek-harness
hostprobe: node_bin=C:\AI\agy-captain\dist\runtime\node\node.exe source=executable runtime/node
hostprobe: host_version=0.2.3-alpha.2
hostprobe: endpoint=http://127.0.0.1:3181 port=3181 auth_cookie=present
hostprobe: rpc session/list ok sessions=0
hostprobe: mux $events ready client_id=... host_home=...
hostprobe: rpc session/create ok session_id=... blank_no_model_invocation=true
hostprobe: rpc session/list after_create ok sessions=1 ... created_blank=true created_running=false
hostprobe: cleanup dsh_home=removed
hostprobe: ok
```

注意 `source=` 必须是 `executable runtime/...`；若出现 `development fallback`
或 `PATH`/`Program Files`，说明 runtime 布局缺失或损坏。

补充机制验证：`--relink` 原地重建后重跑 hostprobe 同样通过（2026-12-01 实证）。

已知边界：静态闭包验证（装配第 7 步的重遍历）对**声明依赖**完备，但动态 require
（如原生 loader 按名解析平台包）只能靠 hoist 层 + boot 实证覆盖——hoist 层缺失
曾导致首次 boot 失败（`Cannot find module ...require_builtin.node`），这正是
boot 实证作为最终门禁的原因。运行时才按需安装的官方 bundle
（`@deepseek-ai/dsh-subagent-codex` 等）故意不在 runtime 内，由 plugin-manager
安装到 profile——`workspace:` 重写保证该路径可用。
