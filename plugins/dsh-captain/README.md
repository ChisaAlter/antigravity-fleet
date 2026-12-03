# dsh-captain

Standalone TypeScript Cordis service plugin for the agy-captain refactor. It
mounts an in-memory captain registry into the embedded DeepSeek Harness Host
and proves the first native captain/crew loop: a captain session can dispatch a
real in-process spawn subagent and receive its completion back through the
native parent-delivery notice.

## Current scope

- In-memory captain registry: create/list captains (captain metadata + owning
  host session id). Volatile by design; no persistence.
- Model-facing tools registered on the shared `tools` registry:
  - `crew_list` — list captains and their crew members.
  - `report_to_captain` — record a crew report (`final` | `blocked` |
    `progress` + summary) into registry memory.
  - `crew_dispatch` — start one child through `ctx.subagents.startActivation`
    with `provider: "spawn"`. The default `delivery: "parent"` uses the
    upstream durable `subagent-settled` user notice to wake the captain;
    `delivery: "caller"` is accepted for later wake-buffer experiments but is
    not the proven path.
- Activation tracking in the captain registry: child session id, name,
  delivery, stop state, updated time, and a clipped closing summary. Terminal
  activation settlement also records a captain report.
- RPC projection through Typert Gateway, reachable from the Go host:
  - `captain/create` — args `{name, hostSessionId?}`.
  - `captain/list` — args `{}`.
  - `captain/reports` — args `{}`.

Explicitly out of scope: wake batching, hibernation, atomic rollback, durable
captain storage, task board, crew messaging, worktree provisioning, and any
change outside `plugins/dsh-captain` / `desktop/cmd/hostprobe` /
`desktop/internal/dshrpc`.

## Build

```sh
npm run build   # tsc -p tsconfig.json → lib/index.js + lib/index.d.ts
```

TypeScript and `@types/node` resolve from the repository-root `node_modules`;
the vendored Harness type entries resolve through tsconfig `paths` into
`C:/AI/Deepseek-Harness-Desktop/vendor/deepseek-harness` (read-only reference).
Nothing is copied out of the vendored tree.

The package is a **service plugin**: it default-exports `CaptainService`
(Cordis service key `captain`, which is also the Typert wire namespace) and has
no named `apply`/`Config` exports — the two plugin forms must not mix.

## Mounting into a host

1. Build (`npm run build`) — `lib/index.js` must exist.
2. Junction the package into the target profile before boot:
   `<DSH_HOME>/profiles/web/node_modules/dsh-captain` → this directory.
3. Apply `overlay/captain.patch.yml` through the boot `--patch` flag.

The Go `hostprobe` harness automates both steps:

```sh
hostprobe \
  -link-plugin C:/AI/agy-captain/plugins/dsh-captain \
  -patch C:/AI/agy-captain/plugins/dsh-captain/overlay/captain.patch.yml \
  -captain-probe
```

## Local model probe

Copy `overlay/magpie.patch.example.yml` to `overlay/magpie.patch.yml` (git-ignored)
and replace `example-provider/your-model-id` with your local gateway model route;
the file stores no credential value. For a local proof, hostprobe can copy the
single `MAGPIE_GATEWAY_KEY` reference from the Desktop Harness credential store
into its owned temporary `DSH_HOME`; the copied secret is never printed and is
removed with that home:

```sh
hostprobe \
  -link-plugin C:/AI/agy-captain/plugins/dsh-captain \
  -patch C:/AI/agy-captain/plugins/dsh-captain/overlay/captain.patch.yml \
  -patch C:/AI/agy-captain/plugins/dsh-captain/overlay/magpie.patch.yml \
  -inherit-credential MAGPIE_GATEWAY_KEY \
  -model-probe
```

Verified result:

```text
hostprobe: rpc session/modelCatalog ok default=magpie/<provider>/<model-id> routable=1 magpie_models=1 failures=0
hostprobe: rpc session/prompt accepted model_probe=true
hostprobe: model probe ok session_id=session-b3e46ead-... wait_reason=idle assistant_text="ok"
hostprobe: cleanup dsh_home=removed
hostprobe: ok
```

## Verified captain/crew loop (2026-12-01)

Command: same overlay/link/credential setup as above, with `-crew-probe`.
This used a few deliberately tiny real model calls. Final evidence:

```text
hostprobe: rpc captain/create ok captain_id=0b15e7ec-... host_session_id=session-fef1f32b-... crew=0 reports=0
hostprobe: rpc session/prompt accepted crew_probe=true captain_id=0b15e7ec-...
hostprobe: crew dispatch ok tool_result="Crew probe-crew started (session b65cd181-..., delivery parent)." child_session=b65cd181-... child_output="crew-ok"
hostprobe: crew child session ok parent=session-fef1f32b-... origin=subagent running=false
hostprobe: crew completion ok settlement_seq=28 captain_followup_seq=29 followup_text="The probe-crew member finished and returned exactly `crew-ok`, as the brief required."
hostprobe: crew registry ok state=completed completion_reports=1
hostprobe: cleanup dsh_home=removed
hostprobe: ok
```

This proves the core loop end to end:

1. the captain model invoked `crew_dispatch`;
2. the plugin called the native `subagents.startActivation` seam with the exact
   live parent `Agent` and `provider: "spawn"`;
3. the child ran in-process as a real subagent session and made a real model
   call, answering the controlled marker `crew-ok`;
4. upstream `delivery: "parent"` wrote a durable `subagent-settled` user notice
   into the captain log;
5. the captain produced a follow-up assistant message after that notice;
6. the plugin registry reached `state=completed` and recorded one final
   completion report.

The loop deliberately uses parent delivery first because it is upstream's
native wake path. Caller delivery remains useful only for the later agy wake
buffer, which will own aggregation timing and must explicitly re-inject batched
results into the captain.
