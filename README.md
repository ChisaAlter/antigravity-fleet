<div align="center">
  <img src="assets/icon-app.svg" alt="Whitehole Logo" width="76" height="76" />
  <h1>Whitehole</h1>
  <p>
    <strong>Multi-Agent Captain &amp; Crew Split-Pane Desktop Workbench</strong><br />
    Powered by official <strong>Google Antigravity™ ACP</strong> &amp; embedded <strong>Pi</strong> RPC engine, wrapped in a pure Go native desktop shell.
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
> **Independent Third-Party & Trademark Notice**: Whitehole is an independent, open-source third-party multi-agent desktop workbench compatible with **Google Antigravity™ ACP** and an embedded Pi engine. It is not affiliated with, endorsed by, or sponsored by Google LLC. *Google Antigravity™* is a trademark of Google LLC.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/workspace-split-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/workspace-split-light.png" />
    <img alt="Whitehole Captain & Crew Side-by-Side Split Workspace" src="assets/screenshots/workspace-split-dark.png" width="100%" />
  </picture>
</p>

---

## Why Whitehole?

Single-window coding agents get bogged down quickly when a real engineering task spans architecture design, parallel module implementation, tests, and code review—context windows fill up fast and switching across terminal tabs breaks flow.

**Whitehole** models multi-agent software engineering as a **persistent Captain coordinating parallel Crew members** inside one lightweight native window:

- You stay aligned with the **Captain** on goals, constraints, and key architectural decisions.
- The Captain decomposes work, launches isolated **Crew** threads in parallel Git Worktrees, runs independent read-only review gates, and summarizes results back to your main timeline.
- Whenever a permission check, batch dispatch, or design trade-off needs human judgment, everything funnels cleanly into one keyboard-first **Needs you** inbox (or securely to your phone via the blind E2E relay).

---

## Key Features

- **Persistent Captain Asynchronous Orchestration (`Captain & Crew`)**
  - Captains dispatch and coordinate parallel Crew threads over built-in HTTP MCP tools (`dispatch_crew`, `list_crew`, `read_crew`, `message_crew`, `archive_crew`, `task_list` / `task_create` / `task_update`, `drive_read` / `drive_write`, `clarify_questions`, `update_digest`).
  - Crew threads report progress and blockers back through HMAC-isolated `crew` MCP tools (`report_to_captain`, `issue_read`, `issue_update`, `clarify_questions`).
- **Side-by-Side Captain & Crew Split Workspace**
  - View any Crew member's full live session—reasoning and tool call steps, syntax-highlighted code, Mermaid diagrams, KaTeX math, OpenUI interactive cards, unified Worktree Diff viewer, merge controls, and an independent composer—directly alongside the Captain on wide screens.
- **Dual-Engine Model Routing**
  - **Official ACP Channel**: Runs official models through the unmodified `agy acp --stdio` (or `antigravity.exe acp --stdio`) CLI binary.
  - **Custom Pi RPC Channel**: Runs user-configured OpenAI- and Anthropic-compatible endpoints via the embedded `@mariozechner/pi-coding-agent --mode rpc` runtime with full local MCP tool bridging and human approval prompts.
- **Standalone Threads with One-Click Promotion**
  - Open lightweight single-agent coding threads in one click and promote any thread to a persistent Captain whenever a task grows in scope.
- **Git Worktree Isolation & Independent Review Gates**
  - Automatically provision isolated Git Worktrees for coding Crew members, enforce optional independent read-only review gates (`/thermos`, `/interrogate`, `/deslop`), inspect unified diffs with conflict checks, and merge cleanly.
- **Needs you Inbox & Captain Drive**
  - Centralize pending clarification cards, batch dispatch confirmations, and command/edit permission approvals alongside per-Captain Drive directories (`AGENTS.md`, `CREW.md`, `NOTES.md`, `DIGEST.md`, `reports/`, `skills/`).
- **Pure-Go Native Desktop Shell + E2E Encrypted Remote Companion**
  - Built with a `CGO_ENABLED=0` **Go + MyGo** native Windows & macOS shell and an embedded **React 19 / TypeScript** UI—no heavy Electron runtime.
  - Includes a zero-account, zero-database blind WebSocket relay (`relay/`) with Ed25519 host identity verification and Noise E2E encrypted frames, paired with **Whitehole Mobile** (`mobile/`).

---

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/workspace-split-light.png" alt="Light Mode Captain & Crew Split Workspace" />
      <p align="center"><sub><strong>Captain &amp; Crew Split Workspace (Light Theme)</strong><br />Live Captain summary &amp; inline clarify card paired with a Crew Worktree coding session.</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/needs-you-inbox.png" alt="Needs you Inbox" />
      <p align="center"><sub><strong>Needs you Approval Inbox</strong><br />Keyboard-navigable queue for batch crew dispatches, Worktree isolation tags, and architecture decisions.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="assets/screenshots/settings-models.png" alt="Dual-Engine Model Settings" />
      <p align="center"><sub><strong>Dual-Engine Model Routing</strong><br />Official Antigravity ACP catalog alongside custom OpenAI/Anthropic endpoints powered by Pi.</sub></p>
    </td>
    <td width="50%">
      <img src="assets/screenshots/settings-remote.png" alt="E2E Encrypted Remote Relay Settings" />
      <p align="center"><sub><strong>E2E Encrypted Mobile Relay &amp; Pairing</strong><br />Noise protocol encrypted remote control, system tray persistence, and one-time QR pairing.</sub></p>
    </td>
  </tr>
</table>

---

## Architecture Overview

```mermaid
flowchart LR
  UI["React 19 + TypeScript UI<br/>(Embedded Single/Multi-Chunk Bundle)"] <-->|"WebSocket RPC"| Server["Go Desktop Server<br/>(MyGo Native Shell, CGO_ENABLED=0)"]
  Server --> Store["Atomic State &amp; Sharded JSONL Store<br/>+ Per-Captain Drive"]
  Server --> Worktree["Git Worktree Isolation<br/>Diff &amp; Review Gate Engine"]
  Server <-->|"HTTP MCP + HMAC Crew Scope"| Engines
  subgraph Engines["Dual-Engine Agent Runtime"]
    ACP["Official Antigravity CLI<br/>(agy acp --stdio)"]
    Pi["Embedded Pi RPC Engine<br/>(@mariozechner/pi-coding-agent)"]
  end
  Server <-->|"Noise E2E + Ed25519 Auth"| Relay["Blind Relay (relay/)<br/>Zero-Account / Zero-DB"]
  Relay <-->|"QR Pair + Push Wake"| Mobile["Whitehole Mobile (mobile/)"]
```

---

## Compliance & Security Boundaries

Whitehole is engineered to comply strictly with the **2026-12-01** [Google Antigravity Additional Terms of Service](https://antigravity.google/terms) (Section 6) and the [official ACP documentation](https://antigravity.google/docs/ide/extensions/acp):

1. **Unmodified Official Runtime & Supported Interfaces Only**:
   - Discovers and launches only the unmodified official Antigravity CLI (`agy` / `antigravity.exe`) and explicitly rejects Electron desktop GUI executables (`resources.pak`, etc.);
   - Uses only allowlisted official ACP stdio arguments (`acp --stdio`, plus optional `--sandbox` and `--disable-telemetry`), never injecting permission-bypass flags (`--dangerously-skip-permissions`), UA spoofing, or backend endpoint overrides;
   - Negotiates the standard ACP `systemPrompt` capability (`mode: "append"`) during `initialize` and falls back to `_meta.antigravity.systemPrompt.append` only for older CLI builds that do not advertise standard `systemPrompt` support, alongside standard `mcpServers` and `auth/logout`;
   - Honestly identifies itself as `whitehole-desktop` during `initialize` without impersonating official allowlisted IDEs. Built-in preset catalogs contain no hardcoded Partner models — available models are populated strictly from what the official ACP server advertises.
2. **Zero Credential Extraction, Pooling, or Raw Model Proxying**:
   - Never reads, extracts, caches, or rotates personal Google / Antigravity OAuth tokens; sign-in and session state remain completely owned by the official CLI;
   - Never repurposes the Antigravity harness as an external raw model proxy (OpenAI/Anthropic gateway);
   - Custom Pi RPC models run in isolated in-memory auth storage (`AuthStorage.inMemory`) and require user-supplied API keys;
   - Per the 2026-12-01 Section 6 clarification, running the unmodified harness through ACP, subagents, MCP servers, and supported prompt extensions is permitted, and any Antigravity-specific policy enforcement affects only Antigravity access without impacting your broader Google account.
3. **Safe Defaults, Automation Circuit Breaker, Privacy & Operator Responsibility**:
   - Out-of-the-box permission mode defaults to `accept-edits` (human approval still required for shell commands and out-of-workspace writes), concurrent crew capacity is capped at `12`, and consecutive auto-wake callbacks are protected by an `8`-turn circuit breaker to prevent runaway loops or rate-limit abuse;
   - Personal Google accounts may use interaction data for model improvement by default; enable `--disable-telemetry` (plus `--sandbox`) in **Settings → Runtime & Remote Nodes** or disable data sharing in your Google account settings if privacy isolation is required;
   - In accordance with the Antigravity Terms, the user remains solely responsible for authorizing, supervising, and reviewing all actions performed by AI Agents.

---

## Prerequisites

- **Node.js** >= 22 + **npm**
- **Go** >= 1.27 (`CGO_ENABLED=0` for both Windows and macOS cross-compiled builds via `purego`)
- **Antigravity CLI** (for official ACP models; if not yet signed in, run `agy acp --login` or `antigravity.exe acp --login` in your terminal first)

---

## Development, Testing & Build

```powershell
# 1. Install frontend & embedded Pi dependencies
npm ci

# 2. Type-check & build the UI bundle (dist/ui/)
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

---

## Local Windows Installation

Build and install `captain-desktop.exe` to `%LOCALAPPDATA%\Programs\Whitehole` with Desktop and Start Menu shortcuts (`Whitehole.lnk`):

```powershell
npm run install:local
# Or skip rebuilding if dist/captain-desktop.exe is already built:
powershell -ExecutionPolicy Bypass -File scripts/install-local.ps1 -SkipBuild
```

> **Note on Custom Pi Models**: When launching the installed executable outside the source repository, either install `@mariozechner/pi-coding-agent` globally (`npm i -g @mariozechner/pi-coding-agent`), or set `PI_BIN_PATH` / `CAPTAIN_PI_ROOT` to your local installation directory.

---

## Packaging Windows & macOS Release Archives

Cross-compile and package Windows x64 (`.zip`) and macOS Apple Silicon / Intel `Whitehole.app` bundles (`.tar.gz` with POSIX `+x` permissions and `AppIcon.icns`) plus `SHA256SUMS.txt` into `dist/release/`:

```powershell
npm run package:release
# Optional target filter / UI rebuild skip:
node scripts/package-release.mjs --targets=windows-amd64,darwin-arm64 --skip-ui
```

> **macOS Signing / Gatekeeper Note**: Cross-compiled `darwin/arm64` binaries carry Go's linker-generated ad-hoc signature (`LC_CODE_SIGNATURE`) and are not notarized with an Apple Developer ID. When opening a downloaded archive on macOS for the first time, authorize the app or re-sign it with an Apple Developer ID certificate locally.

---

## Self-Hosting the Blind Relay (`relay/`)

If you want to self-host the end-to-end encrypted mobile relay on your own server:

```bash
cd relay
docker compose up -d --build
```

The relay stores zero accounts, zero databases, and zero plaintext transcripts—it verifies host ownership via Ed25519 signatures and forwards Noise-encrypted binary frames. See [relay/README.md](relay/README.md) for HTTPS/WSS reverse proxy examples (Caddy / Nginx) and zero-plaintext push wake configuration.

---

## Repository Layout

```text
├── assets/                      # App icons, logo SVGs & README screenshots
├── desktop/                     # Go desktop server, ACP/Pi managers, E2E remote & MyGo shell
│   ├── cmd/captain-desktop/     # Windows/macOS entrypoint, native shell hooks & embedded UI
│   ├── cmd/hostprobe/           # Embedded Harness / Crew loop verification harness
│   ├── internal/acp/            # Official Antigravity ACP client, CLI discovery & flag allowlist
│   ├── internal/piagent/        # Embedded Pi RPC runtime & MCP bridge extension
│   ├── internal/remote/         # Noise E2E remote manager & pairing store
│   ├── internal/server/         # WebSocket RPC / HTTP MCP server & Captain/Crew orchestration
│   ├── internal/store/          # Atomic state index & sharded JSONL event store
│   ├── internal/worktree/       # Git Worktree isolation, diffing & merge engine
│   └── third_party/mygo/        # Vendored MyGo native window library (MIT License)
├── mobile/                      # Whitehole Mobile companion app & Rust Noise/QR native module
├── plugins/dsh-captain/         # Standalone Cordis service plugin for embedded Harness host
├── relay/                       # Zero-account, zero-DB Ed25519 + Noise blind WebSocket relay
├── skills/                      # Built-in Captain/Crew delegation & verification skill templates
├── src/
│   ├── shared/protocol.ts       # Shared TypeScript protocol & RPC/settings types
│   └── ui/                      # React 19 + TypeScript UI (OpenUI, Mermaid, KaTeX, Code)
└── scripts/                     # Build, Pi runtime bundling, UI verifier, local install & packager
```

---

## Acknowledgements

- **[LINUX DO](https://linux.do/)**: Special thanks to the **LINUX DO** community — a sincere, friendly, united, and passionate developer & open-source community — for the inspiration, technical discussions, feedback, and support that helped shape Whitehole.
- **Open-Source Ecosystem**:
  - [MyGo](desktop/third_party/mygo/LICENSE) — Lightweight pure-Go native desktop window layer (`CGO_ENABLED=0`)
  - [@mariozechner/pi-coding-agent](https://github.com/badlogic/pi-mono) — Embedded RPC coding agent powering custom OpenAI / Anthropic compatible models
  - [OpenUI](https://github.com/thesysdev/openui), [Mermaid](https://mermaid.js.org/), and [KaTeX](https://katex.org/) — Rich generative UI, diagram, and math rendering

---

## License

- Licensed under the [MIT License](LICENSE).
- Embedded native window layer `desktop/third_party/mygo` is licensed under the MIT License ([desktop/third_party/mygo/LICENSE](desktop/third_party/mygo/LICENSE)).
