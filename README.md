[English](README.md) | [简体中文](README.zh-CN.md)

# Whitehole

> **Independent Third-Party Notice**: Whitehole is an independent, open-source third-party multi-agent desktop workbench compatible with **Google Antigravity™ ACP** and an embedded Pi engine. It is not affiliated with, endorsed by, or sponsored by Google LLC. *Google Antigravity™* is a trademark of Google LLC.

A multi-agent Captain/Crew split-pane desktop workbench powered by the official **Google Antigravity™ ACP** (`agy acp --stdio` / `antigravity.exe acp --stdio`) and an embedded **Pi** RPC engine (`@mariozechner/pi-coding-agent --mode rpc`), built with a Go + MyGo native Windows & macOS desktop shell and a single-file React / TypeScript UI.

## Key Features

- **Persistent Captain Asynchronous Orchestration (Captain & Crew)**: The Captain dispatches and coordinates multiple parallel Crew threads via built-in HTTP MCP tools (`dispatch_crew`, `list_crew`, `read_crew`, `message_crew`, `archive_crew`, `task_list` / `task_create` / `task_update`, `drive_read` / `drive_write`, `clarify_questions`, `update_digest`), while Crew threads report back through HMAC-isolated `crew` MCP tools (`report_to_captain`, `issue_read`, `issue_update`, `clarify_questions`).
- **Side-by-Side Captain & Crew Split Workspace**: View a Crew member's full live session (reasoning/tool steps, Markdown, Worktree Diff viewer, merge controls, and independent input box) directly alongside the Captain on wide screens.
- **Dual-Engine Model Routing**:
  - Official models run through the unmodified official `agy acp --stdio` (or `antigravity.exe acp --stdio`) binary;
  - Custom OpenAI- and Anthropic-compatible models run via `@mariozechner/pi-coding-agent --mode rpc` with user-provided API keys and Base URLs, bridged to local MCP tools and human permission approvals.
- **Standalone Threads**: Open lightweight single-agent coding threads in one click and promote any thread to a persistent Captain whenever needed.
- **Git Worktree Isolation & Independent Review Gate**: Automatically create isolated Git Worktrees for coding Crew threads, enforce optional independent read-only review gates (`/thermos`, `/interrogate`, `/deslop`), preview unified diffs, and merge cleanly.
- **Needs you Inbox & Captain Drive**: Centralize pending clarification cards and tool permission prompts alongside per-Captain Drive directories (`AGENTS.md`, `CREW.md`, `NOTES.md`, `DIGEST.md`, `reports/`, `skills/`).

## Compliance & Security Boundaries

Whitehole is engineered to comply strictly with the updated **2026-12-01** [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) (Section 6) and the [official ACP documentation](https://antigravity.google/docs/ide/extensions/acp):

1. **Unmodified Official Runtime & Supported Interfaces Only**:
   - Discovers and launches only the unmodified official Antigravity CLI (`agy` / `antigravity.exe`) and explicitly rejects Electron desktop GUI executables (`resources.pak`, etc.);
   - Uses only allowlisted official ACP stdio arguments (`acp --stdio`, plus optional `--sandbox` and `--disable-telemetry`), never injecting permission-bypass flags (`--dangerously-skip-permissions`), UA spoofing, or backend endpoint overrides;
   - Negotiates the standard ACP `systemPrompt` capability (`mode: "append"`) during `initialize` and falls back to `_meta.antigravity.systemPrompt.append` only for older CLI builds that do not advertise standard `systemPrompt` support, alongside standard `mcpServers` and `auth/logout`;
   - Honestly identifies itself as `whitehole-desktop` during `initialize` without impersonating official allowlisted IDEs. Built-in preset catalogs contain no hardcoded Partner models — available models are populated strictly from what the official ACP server advertises.
2. **Zero Credential Extraction, Pooling, or Raw Model Proxying**:
   - Never reads, extracts, caches, or rotates personal Google / Antigravity OAuth tokens; sign-in and session state remain completely owned by the official CLI;
   - Never repurposes the Antigravity harness as an external raw model proxy (OpenAI/Anthropic gateway);
   - Custom Pi RPC models run in isolated in-memory auth storage (`AuthStorage.inMemory`) and require user-supplied API keys.
   - Per the 2026-12-01 Section 6 clarification, running the unmodified harness through ACP, subagents, MCP servers, and supported prompt extensions is permitted, and any Antigravity-specific policy enforcement affects only Antigravity access without impacting your broader Google account.
3. **Safe Defaults, Automation Circuit Breaker, Privacy & Operator Responsibility**:
   - Out-of-the-box permission mode defaults to `accept-edits` (human approval still required for shell commands and out-of-workspace writes), concurrent crew capacity is capped at `12`, and consecutive auto-wake callbacks are protected by an `8`-turn circuit breaker to prevent runaway loops or rate-limit abuse;
   - Personal Google accounts may use interaction data for model improvement by default; enable `--disable-telemetry` (plus `--sandbox`) in **Settings → Runtime & Remote Nodes** or disable data sharing in your Google account settings if privacy isolation is required;
   - In accordance with the Antigravity Terms, the user remains solely responsible for authorizing, supervising, and reviewing all actions performed by AI Agents.

## Repository Layout

```text
├── desktop/                     # Go desktop server, ACP/Pi runtime managers, MyGo native shell
│   ├── cmd/captain-desktop/     # Windows desktop entrypoint, native shell hooks & embedded UI
│   ├── internal/acp/            # Official Antigravity ACP client, binary discovery & flag allowlist
│   ├── internal/piagent/        # Embedded Pi RPC runtime & MCP bridge extension
│   ├── internal/server/         # WebSocket RPC / HTTP MCP server & Captain/Crew orchestration
│   ├── internal/store/          # Atomic state index & sharded JSONL event store
│   ├── internal/worktree/       # Git Worktree isolation, diffing & merge engine
│   └── third_party/mygo/        # Vendored MyGo native window library (MIT License)
├── src/
│   ├── shared/protocol.ts       # Shared TypeScript protocol & RPC/settings types
│   └── ui/                      # React + TypeScript single-file web UI
├── skills/                      # Built-in Captain/Crew delegation & verification skill templates
└── scripts/                     # Build (build-desktop.ps1), installer (install-local.ps1), and release packager (package-release.mjs)
```

## Prerequisites

- **Node.js** >= 22 + **npm**
- **Go** >= 1.27 (`CGO_ENABLED=0` for both Windows and macOS cross-compiled builds via `purego`)
- **Antigravity CLI** (for official ACP models; if not yet signed in, run `agy acp --login` or `antigravity.exe acp --login` in your terminal first)

## Development, Testing & Build

```powershell
# 1. Install frontend & embedded Pi dependencies
npm ci

# 2. Type-check & build the single-file UI bundle (dist/ui/index.html)
npm run check
npm run build:ui

# 3. Run the Go backend test suite
cd desktop
$env:CGO_ENABLED = "0"
go test ./internal/... ./cmd/...

# 4. Build the Windows native executable (dist/captain-desktop.exe)
cd ..
npm run build:desktop
```

> If your machine uses a custom Go/MyGo environment script, set `$env:CAPTAIN_GO_ENV_SCRIPT` before running `npm run build:desktop`.

## Local Windows Installation

Build and install `captain-desktop.exe` to `%LOCALAPPDATA%\Programs\Whitehole` with Desktop and Start Menu shortcuts (`Whitehole.lnk`):

```powershell
npm run install:local
# Or skip rebuilding if dist/captain-desktop.exe is already built:
powershell -ExecutionPolicy Bypass -File scripts/install-local.ps1 -SkipBuild
```

> **Note on Custom Pi Models**: When launching the installed executable outside the source repository, either install `@mariozechner/pi-coding-agent` globally (`npm i -g @mariozechner/pi-coding-agent`), or set `PI_BIN_PATH` / `CAPTAIN_PI_ROOT` to your local installation directory.

## Packaging Windows & macOS Release Archives

Cross-compile and package Windows x64 (`.zip`) and macOS Apple Silicon / Intel `Whitehole.app` bundles (`.tar.gz` with POSIX `+x` permissions and `AppIcon.icns`) plus `SHA256SUMS.txt` into `dist/release/`:

```powershell
npm run package:release
# Optional target filter / UI rebuild skip:
node scripts/package-release.mjs --targets=windows-amd64,darwin-arm64 --skip-ui
```

> **macOS Signing / Gatekeeper Note**: Cross-compiled `darwin/arm64` binaries carry Go's linker-generated ad-hoc signature (`LC_CODE_SIGNATURE`) and are not notarized with an Apple Developer ID. When opening a downloaded archive on macOS for the first time, authorize the app or re-sign it with an Apple Developer ID certificate locally.

## License

- Licensed under the [MIT License](LICENSE).
- Embedded native window layer `desktop/third_party/mygo` is licensed under the MIT License ([desktop/third_party/mygo/LICENSE](desktop/third_party/mygo/LICENSE)).
