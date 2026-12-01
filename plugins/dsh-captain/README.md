# dsh-captain (M3 skeleton)

Standalone TypeScript cordis service plugin for the agy-captain refactor: the
first native DSH milestone, proving that a locally authored plugin mounts into
the embedded DeepSeek Harness Host launched by the Go `hostprobe` harness —
with zero model calls.

## Scope (skeleton only)

- In-memory captain registry: create/list captains (captain metadata + owning
  host session id). Volatile by design; no persistence.
- Model-facing tools registered on the shared `tools` registry:
  - `crew_list` — list captains and their (always empty, for now) crews.
  - `report_to_captain` — record a crew report (`final` | `blocked` |
    `progress` + summary) into registry memory.
- RPC projection through Typert Gateway, reachable from the Go host:
  - `captain/create` — args `{name, hostSessionId?}`.
  - `captain/list` — args `{}`.
  - `captain/reports` — args `{}`.

Explicitly out of scope: wake buffer, hibernation, atomic rollback, real crew
spawning, durable storage, model calls.

## Build

```sh
npm run build   # tsc -p tsconfig.json → lib/index.js + lib/index.d.ts
```

TypeScript and `@types/node` resolve from the repository-root
`node_modules`; the vendored Harness type entries resolve through tsconfig
`paths` into `C:/AI/Deepseek-Harness-Desktop/vendor/deepseek-harness`
(read-only reference). Nothing is copied out of the vendored tree.

The package is a **service plugin**: it default-exports `CaptainService`
(Cordis service key `captain`, which is also the Typert wire namespace) and
has no named `apply`/`Config` exports — the two plugin forms must not mix.

## Mounting into a host

1. Build (`npm run build`) — `lib/index.js` must exist.
2. Junction the package into the target profile before boot:
   `<DSH_HOME>/profiles/web/node_modules/dsh-captain` → this directory.
3. Apply `overlay/captain.patch.yml` through the boot `--patch` flag.

The Go `hostprobe` harness automates both steps:
`hostprobe -link-plugin <abs path to this dir> -patch <abs path to overlay/captain.patch.yml> -captain-probe`.

## Verified (M3, 2026-12-01)

Empirical hostprobe evidence — zero model calls, blank sessions only:

```
hostprobe: linked plugin ...\profiles\web\node_modules\dsh-captain -> C:\AI\agy-captain\plugins\dsh-captain
hostprobe: rpc captain/create ok captain_id=3adb1411-... host_session_id=session-ef3c89c4-... crew=0 reports=0
hostprobe: rpc captain/list ok captains=1 created_present=true
hostprobe: rpc captain/reports ok reports=0
hostprobe: cleanup dsh_home=removed
hostprobe: ok
```

Control run without `-patch`/`-link-plugin`: `rpc captain/create failed: dsh
captain/create: HTTP 404: not found` — the overlay is exactly what mounts the
plugin. Key confirmed mechanics:

- The junctioned profile `node_modules` entry is discovered as a linked
  profile root at boot-time resolution; no profile `package.json` dependency
  declaration is needed.
- The plugin's bare imports (`@deepseek-ai/cordis`,
  `@deepseek-ai/dsh-typert-protocol`, `@deepseek-ai/dsh-tools`) resolve
  through the Host's module-resolution interception against the installation
  package closure; the plugin ships no `node_modules` of its own.
- The Cordis service key (`captain`) is the Typert wire namespace; `@Remote`
  standard decorators compile with plain `tsc` (no experimental flags);
  SRC-mode wire args are the method's exact parameter names.
