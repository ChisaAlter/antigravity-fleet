import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';
import { WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const serverEntry = path.join(rootDir, 'dist', 'server', 'index.mjs');
const uiBundle = path.join(rootDir, 'dist', 'ui', 'index.html');

const FORBIDDEN_THIRD_PARTY_TERMS = ['gpt-4o', 'gpt-4.1', 'openai', 'ollama', 'codex', 'claude-cli', 'anthropic'];

function log(msg) {
  console.log(`[verify-e2e] ${msg}`);
}

function runCmd(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${cmd} ${args.join(' ')} failed (${err.message}): ${stderr || stdout}`));
        return;
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

function killPidTree(pid) {
  if (!pid || pid <= 0) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
    });
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
  return Promise.resolve();
}

async function rmDirWithRetry(targetDir, attempts = 8) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      if (fs.existsSync(targetDir)) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      return;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 150 * (i + 1)));
    }
  }
}

class McpStdioClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderrLogs = [];

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let nl;
      while ((nl = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, nl).replace(/\r$/, '').trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (err) {
          throw new Error(`Invalid JSON on MCP stdout: ${line} (${err.message})`);
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(timer);
          if (msg.error) {
            reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            resolve(msg.result);
          }
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderrLogs.push(chunk);
    });
  }

  request(method, params, timeoutMs = 25_000) {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout (${method})`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload);
    });
  }

  notify(method, params) {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.child.stdin.write(payload);
  }
}

class WsClient {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.frames = [];
    this.waiters = [];
    this.rpcPending = new Map();
    this.rpcSeq = 1;
    this.closeInfo = null;

    this.openPromise = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', (err) => reject(err));
    });

    this.closePromise = new Promise((resolve) => {
      this.ws.once('close', (code, reason) => {
        this.closeInfo = { code, reason: reason.toString('utf8') };
        resolve(this.closeInfo);
      });
    });

    this.ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString('utf8'));
      if (frame.type === 'rpc_result' && this.rpcPending.has(frame.id)) {
        const { resolve, reject, timer } = this.rpcPending.get(frame.id);
        this.rpcPending.delete(frame.id);
        clearTimeout(timer);
        if (frame.error) {
          reject(new Error(`WS RPC error [${frame.error.code}]: ${frame.error.message}`));
        } else {
          resolve(frame.result);
        }
        return;
      }

      this.frames.push(frame);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const w = this.waiters[i];
        if (w.predicate(frame)) {
          this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(frame);
        }
      }
    });
  }

  async open() {
    await this.openPromise;
  }

  send(frame) {
    this.ws.send(JSON.stringify(frame));
  }

  waitForFrame(predicate, timeoutMs = 10_000, label = 'frame') {
    const existingIdx = this.frames.findIndex(predicate);
    if (existingIdx >= 0) {
      return Promise.resolve(this.frames.splice(existingIdx, 1)[0]);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error(`Timed out waiting for WS ${label}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  rpc(method, params = {}, timeoutMs = 30_000) {
    const id = `rpc_${this.rpcSeq++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rpcPending.delete(id);
        reject(new Error(`WS RPC timeout: ${method}`));
      }, timeoutMs);
      this.rpcPending.set(id, { resolve, reject, timer });
      this.send({ type: 'rpc', id, method, params });
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function assertPureAntigravityCatalog(models, label) {
  assert.ok(Array.isArray(models) && models.length >= 27, `${label} must include full ANTIGRAVITY_MODELS catalog`);
  const ids = new Set(models.map((m) => m.id));
  for (const requiredId of [
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator-argon',
    'gemini-pro-orchestrator',
    'gemini-4-neon-xhigh',
    'gemini-4-hydrogen-high',
    'gemini-4-argon-medium',
    'gemini-4-carbon-low',
    'gemini-3.8-flash-high',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-medium',
    'gpt-oss-120b-medium',
  ]) {
    assert.ok(ids.has(requiredId), `${label} missing Antigravity model: ${requiredId}`);
  }
  const serialized = JSON.stringify(models).toLowerCase();
  for (const forbidden of FORBIDDEN_THIRD_PARTY_TERMS) {
    assert.equal(serialized.includes(forbidden), false, `${label} must NOT contain "${forbidden}"`);
  }
}

function createMockAgyCli(mockBinDir) {
  fs.mkdirSync(mockBinDir, { recursive: true });
  const jsPath = path.join(mockBinDir, 'mock-agy.mjs');
  const argsOutPath = path.join(mockBinDir, 'last-args.json');
  const script = `
import fs from 'node:fs';
import process from 'node:process';
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argsOutPath)}, JSON.stringify(args), 'utf8');
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'unknown';
const out = [
  { event: 'init', conversation_id: 'agy_sess_e2e_1', init: { cwd: process.cwd(), tools: ['run_command'] } },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_e2e_1', step_index: 0, state: 'DONE', step_type: 'user_input' } },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_e2e_1', step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo mock' } } } },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_e2e_1', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', duration_seconds: 0.42, tool_info: { name: 'run_command', parameters: { CommandLine: 'echo mock' }, output: 'mock' } } },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_e2e_1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', thinking_delta: 'Checking workspace via agy CLI...' } },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_e2e_1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'AGY_CLI_MOCK_OK:' + model } },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_e2e_1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '\\n', usage: { input_tokens: 80, output_tokens: 24, cache_read_tokens: 0 } } },
  { event: 'result', result: { conversation_id: 'agy_sess_e2e_1', status: 'SUCCESS', response: 'AGY_CLI_MOCK_OK:' + model + '\\n', usage: { input_tokens: 80, output_tokens: 24, cache_read_tokens: 0 } } }
];
for (const item of out) {
  process.stdout.write(JSON.stringify(item) + '\\n');
}
`;
  fs.writeFileSync(jsPath, script.trimStart(), 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(mockBinDir, 'agy.cmd');
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return { binPath: cmdPath, argsOutPath };
  }
  const shPath = path.join(mockBinDir, 'agy');
  fs.writeFileSync(shPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return { binPath: shPath, argsOutPath };
}

function createMockAgyScriptCmd(mockBinDir, name, scriptBody) {
  fs.mkdirSync(mockBinDir, { recursive: true });
  const jsPath = path.join(mockBinDir, `${name}.mjs`);
  fs.writeFileSync(jsPath, scriptBody.trimStart(), 'utf8');

  if (process.platform === 'win32') {
    const cmdPath = path.join(mockBinDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const shPath = path.join(mockBinDir, name);
  fs.writeFileSync(shPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

function createMockAgyThinkingFailCli(mockBinDir) {
  return createMockAgyScriptCmd(
    mockBinDir,
    'agy-thinking-fail',
    `
import process from 'node:process';
const events = [
  { event: 'init', conversation_id: 'agy_sess_think_fail' },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_think_fail', step_index: 0, state: 'ACTIVE', step_type: 'thinking', thinking_delta: 'Analyzing before failing...' } },
];
for (const ev of events) {
  process.stdout.write(JSON.stringify(ev) + '\\n');
}
process.exit(1);
`,
  );
}

function createMockAgyAskThenCompleteCli(mockBinDir) {
  return createMockAgyScriptCmd(
    mockBinDir,
    'agy-ask-complete',
    `
import { execFileSync } from 'node:child_process';
import process from 'node:process';
const ctlPath = process.env.CAPTAIN_CTL;
if (!ctlPath) {
  process.stderr.write('Missing CAPTAIN_CTL\\n');
  process.exit(2);
}
execFileSync(
  process.execPath,
  [ctlPath, 'ask', '--title', 'E2E Ask Waiting', '--prompt', 'Mock CLI needs user input', '--options', 'Continue,Stop'],
  { stdio: 'inherit', env: process.env },
);
const events = [
  { event: 'init', conversation_id: 'agy_sess_ask_wait' },
  { event: 'step_update', step_update: { conversation_id: 'agy_sess_ask_wait', step_index: 0, state: 'DONE', step_type: 'agent_response', text_delta: 'Waiting for user confirmation.' } },
  { event: 'result', result: { conversation_id: 'agy_sess_ask_wait', status: 'SUCCESS', response: 'Waiting for user confirmation.' } },
];
for (const ev of events) {
  process.stdout.write(JSON.stringify(ev) + '\\n');
}
`,
  );
}

function createMockAgyRemotePrintUnsupportedCli(mockBinDir) {
  return createMockAgyScriptCmd(
    mockBinDir,
    'agy-remote-no-print',
    `
import process from 'node:process';
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Usage: agy [options]\\n  --remote-agent  Run using remote agents\\n  --project <name>  Project ID or name\\n  --model <id>  Model ID\\n  -p, --print  Run non-interactively\\n');
  process.exit(0);
}
if (args.includes('--remote-agent') && (args.includes('-p') || args.includes('--print'))) {
  process.stderr.write('Error: --remote-agent does not support --print\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK' } }) + '\\n');
`,
  );
}

async function spawnServer(dataDir, trackedChildren) {
  const child = spawn(process.execPath, [serverEntry, `--data-dir=${dataDir}`], {
    cwd: rootDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      CAPTAIN_SKIP_DISK_CHECK: '1',
      CAPTAIN_NO_INTERACTIVE_LAUNCH: '1',
    },
  });
  trackedChildren.add(child);
  const mcp = new McpStdioClient(child);

  const initRes = await mcp.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'verify-e2e', version: '0.1.0' },
  });
  assert.equal(initRes.serverInfo?.name, 'captain', 'MCP serverInfo.name must be captain');
  assert.ok(initRes.capabilities?.tools, 'MCP capabilities.tools missing');
  assert.ok(initRes.capabilities?.resources, 'MCP capabilities.resources missing');
  mcp.notify('notifications/initialized', {});

  return { child, mcp, initRes };
}

async function stopServer(child, trackedChildren) {
  if (!child) return;
  trackedChildren.delete(child);
  const exitWait = new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once('close', () => resolve());
    setTimeout(resolve, 3000);
  });
  await killPidTree(child.pid);
  await exitWait;
}

async function runCoreRegressions(tmpRoot, tmpData, crewJamId, captainVolId) {
  process.env.CAPTAIN_SKIP_DISK_CHECK = '1';
  const runtimeBundle = path.join(tmpRoot, 'runtime-check.mjs');
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'core', 'runtime.ts')],
    outfile: runtimeBundle,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['node:sqlite'],
    logLevel: 'silent',
  });

  const { CaptainRuntime } = await import(`file://${runtimeBundle.replace(/\\/g, '/')}`);
  const rt = new CaptainRuntime({ dataDir: tmpData, appRoot: rootDir });
  await rt.init();
  try {
    const crewJam = rt.store.jam(crewJamId);
    assert.ok(crewJam, 'Crew jam must exist in Store');

    // 1. Crew write to drive/captain/ denied
    const driveWrite = await rt.executeTool(
      crewJam,
      'write',
      { path: 'drive/captain/NOTES.md', content: 'HACKED_BY_CREW' },
      new AbortController().signal,
    );
    assert.equal(driveWrite.isError, true, 'Crew write to drive/captain/ must be denied');
    assert.match(JSON.stringify(driveWrite.output), /read-only|permission denied/i);

    const notes = rt.drive.read(captainVolId, 'NOTES.md');
    assert.equal(notes?.content.includes('HACKED_BY_CREW'), false, 'Captain NOTES.md must remain intact');

    // 2. .. path traversal denied
    const traversal = await rt.executeTool(
      crewJam,
      'write',
      { path: '../outside-escape.txt', content: 'ESCAPED' },
      new AbortController().signal,
    );
    assert.equal(traversal.isError, true, 'Write with .. traversal must be denied');
    assert.match(JSON.stringify(traversal.output), /escapes workspace|access denied/i);

    // 3. message_user structured persistence in event stream & JSONL
    const msgRes = await rt.executeTool(
      crewJam,
      'message_user',
      {
        state: 'working',
        text: 'E2E结构化进度正文',
        files: [{ path: 'src-e2e/hello.txt', title: 'E2E 产出文件' }],
      },
      new AbortController().signal,
    );
    assert.equal(msgRes.isError, false);
    const jsonlRaw = fs.readFileSync(path.join(tmpData, 'events', `${crewJamId}.jsonl`), 'utf8');
    assert.ok(jsonlRaw.includes('E2E结构化进度正文'), 'JSONL must persist message_user structured payload');

    // 4. ask_user persists live PendingAsk in SQLite & parks thread
    const askRes = await rt.executeTool(
      crewJam,
      'ask_user',
      {
        question: 'E2E确认：是否继续合并？',
        options: ['继续', '取消'],
      },
      new AbortController().signal,
    );
    assert.equal(askRes.isError, false);
    assert.equal(askRes.shouldEnd, true);
    assert.equal(askRes.parkedStatus, 'waiting');
    const askId = askRes.output.askId;
    assert.ok(askId, 'ask_user must return persisted askId');
    return askId;
  } finally {
    await rt.dispose();
  }
}

function seedLegacyRecordsForMigrationTest(tmpData) {
  const db = new DatabaseSync(path.join(tmpData, 'captain.db'));
  try {
    const legacySettings = {
      providers: [
        { id: 'openai', kind: 'openai', name: 'OpenAI', enabled: true, defaultModel: 'gpt-4o', apiKey: 'sk-old' },
      ],
      defaultCaptainDriver: 'native',
      defaultCrewDriver: 'codex',
      defaultProviderId: 'openai',
      defaultModel: 'gpt-4o',
      defaultReasoning: 'medium',
      autoCompactAt: 400000,
    };
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('app_settings', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(JSON.stringify(legacySettings), new Date().toISOString());

    const legacyJam = {
      id: 'jam_legacy_migration_test',
      code: 'LEG-99',
      title: 'Legacy Migration Thread',
      rootJamId: 'jam_legacy_migration_test',
      parentJamId: null,
      isCaptain: false,
      captainId: null,
      driver: 'codex',
      providerId: 'openai',
      model: 'gpt-4.1',
      reasoning: 'medium',
      workspacePath: tmpData,
      worktreeId: null,
      status: 'idle',
      finalState: null,
      settledAt: null,
      unread: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      costUsd: 0,
      activeRunStartedAt: null,
    };
    db.prepare(
      `INSERT INTO jams (id, root_jam_id, parent_jam_id, captain_id, is_captain, status, settled_at, updated_at, data)
       VALUES (?, ?, NULL, NULL, 0, 'idle', NULL, ?, ?)`,
    ).run(legacyJam.id, legacyJam.rootJamId, legacyJam.updatedAt, JSON.stringify(legacyJam));
  } finally {
    db.close();
  }
}

async function main() {
  assert.ok(fs.existsSync(serverEntry), `Missing server bundle: ${serverEntry}`);
  if (fs.existsSync(uiBundle)) {
    const uiStat = fs.statSync(uiBundle);
    assert.ok(uiStat.size < 5 * 1024 * 1024, `UI bundle exceeds 5 MiB: ${uiStat.size}`);
    const uiHtml = fs.readFileSync(uiBundle, 'utf8');
    assert.equal(/<script[^>]+src=['"]https?:/i.test(uiHtml), false, 'UI HTML must not reference external http scripts');
    assert.equal(/<link[^>]+href=['"]https?:/i.test(uiHtml), false, 'UI HTML must not reference external http links');
    log(`Build artifacts verified (UI ${(uiStat.size / 1024).toFixed(1)} KiB, Server ${(fs.statSync(serverEntry).size / 1024).toFixed(1)} KiB)`);
  } else {
    log(`Server bundle verified (Server ${(fs.statSync(serverEntry).size / 1024).toFixed(1)} KiB; UI bundle not built yet)`);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cap-e2e-'));
  const tmpData = path.join(tmpRoot, 'data');
  const tmpRepo = path.join(tmpRoot, 'repo');
  const mockBin = path.join(tmpRoot, 'mock-bin');
  const trackedChildren = new Set();
  const openSockets = new Set();

  try {
    fs.mkdirSync(tmpData, { recursive: true });
    fs.mkdirSync(tmpRepo, { recursive: true });

    await runCmd('git', ['init'], tmpRepo);
    await runCmd('git', ['config', 'user.name', 'E2E Verifier'], tmpRepo);
    await runCmd('git', ['config', 'user.email', 'e2e@example.com'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# E2E Repo\nLine 1\n', 'utf8');
    await runCmd('git', ['add', 'README.md'], tmpRepo);
    await runCmd('git', ['commit', '-m', 'initial commit'], tmpRepo);
    log(`Initialized temporary git repo at ${tmpRepo}`);

    // ---------------- Phase A: MCP Protocol Verification ----------------
    const srv1 = await spawnServer(tmpData, trackedChildren);

    const resList = await srv1.mcp.request('resources/list', {});
    const appResEntry = resList.resources?.find((r) => r.uri === 'ui://captain/app.html');
    assert.ok(appResEntry, 'resources/list must include ui://captain/app.html');
    assert.equal(appResEntry.mimeType, 'text/html;profile=mcp-app');

    const toolsList = await srv1.mcp.request('tools/list', {});
    const openTool = toolsList.tools?.find((t) => t.name === 'open_captain');
    const rpcTool = toolsList.tools?.find((t) => t.name === 'captain_rpc');
    assert.ok(openTool, 'tools/list must include open_captain');
    assert.ok(rpcTool, 'tools/list must include captain_rpc');
    const entryTypes = (openTool._meta?.['com.google.antigravity/ui']?.entrypoints ?? []).map((e) => e.type);
    assert.ok(entryTypes.includes('global'), 'open_captain must include global entrypoint');
    assert.ok(entryTypes.includes('aux_pane'), 'open_captain must include aux_pane entrypoint');
    assert.ok(
      Array.isArray(rpcTool._meta?.ui?.visibility) && rpcTool._meta.ui.visibility.includes('app'),
      'captain_rpc must declare visibility: ["app"]',
    );

    const openCall = await srv1.mcp.request('tools/call', { name: 'open_captain', arguments: {} });
    const { port, token } = openCall.structuredContent ?? {};
    assert.equal(typeof port, 'number', 'open_captain must return numeric port');
    assert.ok(port > 0, 'open_captain port must be > 0');
    assert.equal(typeof token, 'string', 'open_captain token missing');

    if (fs.existsSync(uiBundle)) {
      const resRead = await srv1.mcp.request('resources/read', { uri: 'ui://captain/app.html' });
      const contentItem = resRead.contents?.[0];
      assert.equal(contentItem?.mimeType, 'text/html;profile=mcp-app');
      const connectDomains = contentItem?._meta?.ui?.csp?.connectDomains ?? [];
      assert.ok(connectDomains.includes(`http://127.0.0.1:${port}`), 'CSP connectDomains must allow http');
      assert.ok(connectDomains.includes(`ws://127.0.0.1:${port}`), 'CSP connectDomains must allow ws');
    }

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    const mcpRpcSettings = await srv1.mcp.request('tools/call', {
      name: 'captain_rpc',
      arguments: { method: 'settings.get' },
    });
    assert.equal(mcpRpcSettings.structuredContent?.runtimeMode, 'agy-cli');
    assert.equal(mcpRpcSettings.structuredContent?.defaultCaptainModel, 'gemini-pro-orchestrator-neon');
    assert.equal(mcpRpcSettings.structuredContent?.defaultCrewModel, 'gemini-4-hydrogen-high');
    assert.equal(mcpRpcSettings.structuredContent?.providers, undefined, 'Legacy providers array must not exist');
    log(`MCP protocol checks passed (port=${port}, entrypoints=${entryTypes.join(',')})`);

    // ---------------- Phase B: WS Auth + Pure Antigravity Catalog + Drivers + Worktree ----------------
    const badWs = new WsClient(`ws://127.0.0.1:${port}`);
    openSockets.add(badWs);
    await badWs.open();
    badWs.send({ type: 'auth', token: 'wrong-token-000' });
    const authErr = await badWs.waitForFrame((f) => f.type === 'auth_error', 5000, 'auth_error');
    assert.equal(authErr.error?.code, 'UNAUTHORIZED');
    const closeInfo = await badWs.closePromise;
    assert.equal(closeInfo.code, 4001);
    log('WS invalid-token rejection (4001) passed');

    const ws1 = new WsClient(`ws://127.0.0.1:${port}`);
    openSockets.add(ws1);
    await ws1.open();
    ws1.send({ type: 'auth', token });
    await ws1.waitForFrame((f) => f.type === 'auth_ok', 5000, 'auth_ok');
    ws1.send({ type: 'subscribe', sinceSeq: 0 });
    const snapFrame = await ws1.waitForFrame((f) => f.type === 'snapshot', 5000, 'snapshot');

    assertPureAntigravityCatalog(snapFrame.snapshot?.models, 'snapshot.models');
    assert.equal(typeof snapFrame.snapshot?.runtimeStatus?.agyCliInstalled, 'boolean');
    assert.equal(typeof snapFrame.snapshot?.runtimeStatus?.uvInstalled, 'boolean');
    assert.equal(typeof snapFrame.snapshot?.runtimeStatus?.agySdkInstalled, 'boolean');
    assert.equal(typeof snapFrame.snapshot?.runtimeStatus?.hasGeminiApiKey, 'boolean');

    const listedModels = await ws1.rpc('providers.listModels', { refresh: true });
    assertPureAntigravityCatalog(listedModels.models, 'providers.listModels.models');
    assert.equal(typeof listedModels.runtimeStatus?.agyCliInstalled, 'boolean');
    log(`Pure Antigravity catalog verified (${listedModels.models.length} models, zero third-party models)`);

    // Verify clear Chinese guidance when agy CLI is missing using an explicit invalid path
    const invalidCliPath = path.join(tmpRoot, 'nonexistent-bin', 'agy-missing.exe');
    await ws1.rpc('settings.update', {
      settings: {
        runtimeMode: 'agy-cli',
        agyCliPath: invalidCliPath,
      },
    });
    const missingCliStatus = await ws1.rpc('providers.listModels', { refresh: true });
    assert.equal(
      missingCliStatus.runtimeStatus.agyCliInstalled,
      false,
      'Explicit invalid agyCliPath must report agyCliInstalled=false',
    );
    const missingCliThread = await ws1.rpc('thread.create', {
      title: 'Missing CLI Check',
      workspacePath: tmpRepo,
      driver: 'agy-cli',
      model: 'gemini-4-hydrogen-high',
    });
    await ws1.rpc('thread.send', {
      jamId: missingCliThread.jam.id,
      text: 'hello',
    });
    const cliErrDeadline = Date.now() + 8000;
    let cliErrText = '';
    while (Date.now() < cliErrDeadline) {
      const s = await ws1.rpc('state.snapshot', {});
      const evts = s.eventsByJam[missingCliThread.jam.id] ?? [];
      const errEvt = evts.find((e) => e.type === 'error');
      const j = s.jams.find((item) => item.id === missingCliThread.jam.id);
      if (errEvt && j && j.status !== 'running') {
        cliErrText = errEvt.payload.message;
        assert.equal(j.status, 'failed', 'Missing CLI thread must transition to failed');
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(cliErrText.includes('irm https://antigravity.google/cli/install.ps1'), 'Missing agy CLI must emit install guidance');
    await ws1.rpc('settings.update', { settings: { agyCliPath: '' } });
    log('Missing agy CLI explicit invalid-path Chinese guidance check passed');

    if (!listedModels.runtimeStatus.agySdkInstalled) {
      const missingSdkThread = await ws1.rpc('thread.create', {
        title: 'Missing SDK Check',
        workspacePath: tmpRepo,
        driver: 'agy-sdk',
        model: 'gemini-4-hydrogen-high',
      });
      await ws1.rpc('thread.send', {
        jamId: missingSdkThread.jam.id,
        text: 'hello sdk',
      });
      const errDeadline = Date.now() + 8000;
      let sdkErrText = '';
      let errEventsCount = 0;
      let assistantEventsCount = 0;
      while (Date.now() < errDeadline) {
        const s = await ws1.rpc('state.snapshot', {});
        const evts = s.eventsByJam[missingSdkThread.jam.id] ?? [];
        const errEvts = evts.filter((e) => e.type === 'error');
        if (errEvts.length > 0) {
          errEventsCount = errEvts.length;
          assistantEventsCount = evts.filter((e) => e.type === 'assistant').length;
          sdkErrText = errEvts[0].payload.message;
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.ok(sdkErrText.includes('google-antigravity'), 'Missing agy SDK must emit uv pip install guidance');
      assert.equal(errEventsCount, 1, 'Error event must not be emitted twice');
      assert.equal(assistantEventsCount, 0, 'Missing SDK error must not duplicate as assistant text');
      log('Missing agy SDK Chinese guidance check passed');
    }

    if (fs.existsSync('C:\\AI\\antigravity-cli\\antigravity.exe')) {
      assert.equal(listedModels.runtimeStatus.agyCliInstalled, true, 'Must auto-detect C:\\AI\\antigravity-cli\\antigravity.exe');
      assert.equal(
        path.resolve(listedModels.runtimeStatus.agyCliPath).toLowerCase(),
        path.resolve('C:\\AI\\antigravity-cli\\antigravity.exe').toLowerCase(),
      );
      log(`Auto-detected local Antigravity CLI: ${listedModels.runtimeStatus.agyCliPath}`);
    }

    // Point agyCliPath to mock agy CLI shim and verify end-to-end streaming execution
    const { binPath: mockAgyPath, argsOutPath } = createMockAgyCli(mockBin);
    await ws1.rpc('settings.update', {
      settings: {
        runtimeMode: 'agy-cli',
        agyCliPath: mockAgyPath,
      },
    });
    const refreshedStatus = await ws1.rpc('providers.listModels', { refresh: true });
    assert.equal(refreshedStatus.runtimeStatus.agyCliInstalled, true);
    assert.equal(path.resolve(refreshedStatus.runtimeStatus.agyCliPath), path.resolve(mockAgyPath));

    // V3 Bot Home check: bot.create MUST place Captain in bots/<folder> without binding repo or worktree
    const createdBotRes = await ws1.rpc('bot.create', {
      alias: 'CrossProjectCap',
      templateId: 'leader',
      workspacePath: tmpRepo,
      useWorktree: true,
    });
    const expectedBotDirPrefix = path.resolve(tmpData, 'bots').toLowerCase() + path.sep;
    assert.ok(
      path.resolve(createdBotRes.jam.workspacePath).toLowerCase().startsWith(expectedBotDirPrefix),
      `bot.create must force Captain workspacePath into ${expectedBotDirPrefix}, got ${createdBotRes.jam.workspacePath}`,
    );
    assert.equal(createdBotRes.jam.worktreeId, null, 'bot.create must NOT attach worktree to Captain itself');
    assert.ok(
      fs.existsSync(path.join(createdBotRes.jam.workspacePath, 'AGENTS.md')),
      'bot.create must initialize AGENTS.md in Bot Home',
    );
    assert.ok(
      fs.existsSync(path.join(createdBotRes.jam.workspacePath, 'SOUL.md')),
      'bot.create must initialize SOUL.md in Bot Home',
    );

    const capThread = await ws1.rpc('thread.create', {
      title: 'E2E Captain Thread',
      workspacePath: tmpRepo,
      driver: 'agy-cli',
      model: 'gemini-pro-orchestrator-neon',
    });
    const promoted = await ws1.rpc('captain.promote', {
      jamId: capThread.jam.id,
      alias: 'E2ECaptain',
      description: 'E2E Verification Captain',
    });
    assert.equal(promoted.jam.isCaptain, true);
    assert.equal(promoted.jam.status, 'idle', 'Captain promote without greet must stay idle');
    const volId = promoted.captain.driveVolume;
    const driveEntries = await ws1.rpc('drive.list', { volumeId: volId });
    const driveNames = driveEntries.entries.map((e) => e.path);
    assert.ok(driveNames.includes('CREW.md'), 'Captain promote must seed CREW.md');
    assert.ok(driveNames.includes('NOTES.md'), 'Captain promote must seed NOTES.md');

    // thread.setWorkspace: in-place switch on Captain without creating a new thread
    const altWorkspaceDir = path.join(tmpRoot, 'alt-repo');
    fs.mkdirSync(altWorkspaceDir, { recursive: true });
    const beforeSetWsCount = (await ws1.rpc('state.snapshot', {})).jams.length;
    const swRes = await ws1.rpc('thread.setWorkspace', {
      jamId: promoted.jam.id,
      workspacePath: altWorkspaceDir,
    });
    assert.equal(path.resolve(swRes.jam.workspacePath), path.resolve(altWorkspaceDir));
    const afterSetWsSnap = await ws1.rpc('state.snapshot', {});
    assert.equal(afterSetWsSnap.jams.length, beforeSetWsCount, 'thread.setWorkspace must NOT create a new thread');
    // Switch Captain back to tmpRepo
    await ws1.rpc('thread.setWorkspace', {
      jamId: promoted.jam.id,
      workspacePath: tmpRepo,
    });
    log(`Captain promote & Drive seeding + thread.setWorkspace passed (volume=${volId})`);

    const crewCreate = await ws1.rpc('thread.create', {
      title: 'E2E Crew Worker',
      workspacePath: tmpRepo,
      driver: 'agy-cli',
      model: 'gemini-4-hydrogen-high',
      useWorktree: true,
    });
    assert.ok(crewCreate.worktree, 'thread.create with useWorktree=true must return worktree');
    const wt = crewCreate.worktree;
    const expectedWtBase = path.resolve(tmpData, 'wt').toLowerCase();
    assert.ok(
      path.resolve(wt.wtPath).toLowerCase().startsWith(expectedWtBase + path.sep),
      `Worktree path ${wt.wtPath} must live inside ${expectedWtBase}`,
    );
    assert.ok(fs.existsSync(wt.wtPath), 'Worktree directory must exist on disk');

    const addedCrew = await ws1.rpc('captain.crewAdd', {
      captainId: promoted.jam.id,
      jamId: crewCreate.jam.id,
      confirm: true,
    });
    assert.equal(addedCrew.jam.captainId, promoted.jam.id);
    const wtListOut = await runCmd('git', ['worktree', 'list', '--porcelain'], tmpRepo);
    assert.ok(
      wtListOut.stdout.toLowerCase().includes(path.basename(wt.wtPath).toLowerCase()),
      'git worktree list must include created worktree',
    );
    log(`Crew worktree isolation passed (wtPath=${wt.wtPath}, branch=${wt.branch})`);

    // Send a message through AntigravityCliDriver using mock agy CLI
    await ws1.rpc('thread.send', {
      jamId: crewCreate.jam.id,
      text: 'Run mock agy CLI turn',
    });
    const cliDeadline = Date.now() + 10_000;
    let mockCliCompleted = false;
    while (Date.now() < cliDeadline) {
      const s = await ws1.rpc('state.snapshot', {});
      const evts = s.eventsByJam[crewCreate.jam.id] ?? [];
      const assistantEvt = evts.find(
        (e) => e.type === 'assistant' && JSON.stringify(e.payload).includes('AGY_CLI_MOCK_OK:gemini-4-hydrogen-high'),
      );
      const crewJam = s.jams.find((j) => j.id === crewCreate.jam.id);
      if (assistantEvt && crewJam?.status === 'idle') {
        mockCliCompleted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(mockCliCompleted, 'AntigravityCliDriver must execute mock agy CLI and persist assistant response');
    const capturedArgs = JSON.parse(fs.readFileSync(argsOutPath, 'utf8'));
    assert.ok(capturedArgs.includes('--disable-slash-commands'), 'Normal prompt must pass --disable-slash-commands');
    assert.ok(capturedArgs.includes('--dangerously-skip-permissions'), 'Auto policy must pass --dangerously-skip-permissions');
    assert.equal(
      capturedArgs.some((a, i) => a === '--mode' && capturedArgs[i + 1] === 'auto'),
      false,
      'Must NOT pass invalid --mode auto flag',
    );
    log('AntigravityCliDriver NDJSON streaming, tool step parsing & CLI flags passed');

    // Regression: thinking-only + non-zero exit must report error (never swallowed as completed)
    const thinkingFailCliPath = createMockAgyThinkingFailCli(mockBin);
    await ws1.rpc('settings.update', { settings: { agyCliPath: thinkingFailCliPath } });
    const thinkFailThread = await ws1.rpc('thread.create', {
      title: 'Thinking NonZero Exit Check',
      workspacePath: tmpRepo,
      driver: 'agy-cli',
      model: 'gemini-4-hydrogen-high',
    });
    await ws1.rpc('thread.send', {
      jamId: thinkFailThread.jam.id,
      text: 'Trigger thinking then exit 1',
    });
    const thinkFailDeadline = Date.now() + 10_000;
    let thinkFailChecked = false;
    while (Date.now() < thinkFailDeadline) {
      const s = await ws1.rpc('state.snapshot', {});
      const evts = s.eventsByJam[thinkFailThread.jam.id] ?? [];
      const j = s.jams.find((item) => item.id === thinkFailThread.jam.id);
      if (j && j.status !== 'running' && evts.some((e) => e.type === 'error')) {
        assert.equal(j.status, 'failed', 'Thinking + non-zero exit must set jam.status to failed');
        assert.equal(
          evts.some((e) => e.type === 'assistant'),
          false,
          'Thinking + non-zero exit must NOT emit assistant completion event',
        );
        thinkFailChecked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(thinkFailChecked, 'Thinking + non-zero exit regression check timed out');
    log('Regression passed: thinking + non-zero exit emits error and marks thread failed');

    // Regression: ask/waiting triggered during turn must NOT be overwritten by completed
    const askCompleteCliPath = createMockAgyAskThenCompleteCli(mockBin);
    await ws1.rpc('settings.update', { settings: { agyCliPath: askCompleteCliPath } });
    const askWaitThread = await ws1.rpc('thread.create', {
      title: 'Ask Waiting Preservation Check',
      workspacePath: tmpRepo,
      driver: 'agy-cli',
      model: 'gemini-4-hydrogen-high',
    });
    await ws1.rpc('thread.send', {
      jamId: askWaitThread.jam.id,
      text: 'Trigger ask then exit 0',
    });
    const askWaitDeadline = Date.now() + 10_000;
    let askWaitChecked = false;
    while (Date.now() < askWaitDeadline) {
      const s = await ws1.rpc('state.snapshot', {});
      const j = s.jams.find((item) => item.id === askWaitThread.jam.id);
      const evts = s.eventsByJam[askWaitThread.jam.id] ?? [];
      const liveAsk = s.asks.find((a) => a.jamId === askWaitThread.jam.id && a.status === 'live');
      if (j && j.status !== 'running' && liveAsk && evts.some((e) => e.type === 'assistant')) {
        assert.equal(
          j.status,
          'waiting',
          `ask/waiting must NOT be overwritten by completed (got ${j.status})`,
        );
        askWaitChecked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(askWaitChecked, 'ask/waiting preservation check timed out');
    await ws1.rpc('settings.update', { settings: { agyCliPath: mockAgyPath } });
    log('Regression passed: ask/waiting preserved when driver turn completes');

    // drive.write .. path traversal check
    await assert.rejects(
      () =>
        ws1.rpc('drive.write', {
          volumeId: volId,
          path: '../traversal.txt',
          content: 'bad',
        }),
      /traversal/i,
      'drive.write must reject .. path traversal',
    );

    // Stop srv1, run core regressions + seed legacy DB rows, then restart srv2
    ws1.close();
    await stopServer(srv1.child, trackedChildren);

    const liveAskId = await runCoreRegressions(tmpRoot, tmpData, crewCreate.jam.id, volId);
    seedLegacyRecordsForMigrationTest(tmpData);
    log('Core regressions executed & legacy SQLite records seeded for migration check');

    const srv2 = await spawnServer(tmpData, trackedChildren);
    const openCall2 = await srv2.mcp.request('tools/call', { name: 'open_captain', arguments: {} });
    const port2 = openCall2.structuredContent.port;
    const token2 = openCall2.structuredContent.token;

    const ws2 = new WsClient(`ws://127.0.0.1:${port2}`);
    openSockets.add(ws2);
    await ws2.open();
    ws2.send({ type: 'auth', token: token2 });
    await ws2.waitForFrame((f) => f.type === 'auth_ok', 5000, 'auth_ok after restart');
    ws2.send({ type: 'subscribe', sinceSeq: 0 });
    const snapAfterRestart = await ws2.waitForFrame((f) => f.type === 'snapshot', 5000, 'snapshot after restart');

    // Verify pendingAsk survived restart
    const persistedAsk = snapAfterRestart.snapshot.asks.find(
      (a) => a.id === liveAskId && a.status === 'live',
    );
    assert.ok(persistedAsk, 'Live PendingAsk must survive process kill/restart via SQLite');
    assert.equal(persistedAsk.prompt, 'E2E确认：是否继续合并？');

    // Verify legacy settings & legacy jam migrated cleanly with ZERO third-party residue
    const migratedSettings = snapAfterRestart.snapshot.settings;
    assert.equal(migratedSettings.runtimeMode, 'agy-cli');
    assert.equal(migratedSettings.defaultCaptainModel, 'gemini-pro-orchestrator-neon');
    assert.equal(migratedSettings.defaultCrewModel, 'gemini-4-hydrogen-high');
    assert.equal(migratedSettings.providers, undefined);

    const migratedJam = snapAfterRestart.snapshot.jams.find((j) => j.id === 'jam_legacy_migration_test');
    assert.ok(migratedJam, 'Migrated legacy jam must be present');
    assert.equal(migratedJam.driver, 'agy-cli');
    assert.equal(migratedJam.model, 'gemini-4-neon-high');
    assert.equal(migratedJam.providerId, undefined);

    const snapSerialized = JSON.stringify({
      settings: snapAfterRestart.snapshot.settings,
      jams: snapAfterRestart.snapshot.jams,
      cards: snapAfterRestart.snapshot.cards,
      models: snapAfterRestart.snapshot.models,
    }).toLowerCase();
    for (const forbidden of FORBIDDEN_THIRD_PARTY_TERMS) {
      assert.equal(snapSerialized.includes(forbidden), false, `Migrated snapshot must NOT contain "${forbidden}"`);
    }
    log('SQLite pendingAsks persistence & legacy migration verified cleanly');

    // 5. Modify/create files in Crew worktree -> worktree.diff -> worktree.merge -> verify merge & cleanup
    fs.writeFileSync(path.join(wt.wtPath, 'README.md'), '# E2E Repo\nLine 1\nCrew Updated Line 2\n', 'utf8');
    fs.mkdirSync(path.join(wt.wtPath, 'src-e2e'), { recursive: true });
    fs.writeFileSync(path.join(wt.wtPath, 'src-e2e', 'hello.txt'), 'hello from crew worktree\n', 'utf8');

    const diffRes = await ws2.rpc('worktree.diff', { worktreeId: wt.id });
    const diffPaths = diffRes.files.map((f) => f.path);
    assert.ok(diffPaths.includes('README.md'), 'worktree.diff must capture modified README.md');
    assert.ok(diffPaths.includes('src-e2e/hello.txt'), 'worktree.diff must capture untracked src-e2e/hello.txt');
    assert.ok(diffRes.totalAdditions >= 2, 'worktree.diff totalAdditions must reflect added lines');

    const mergeRes = await ws2.rpc('worktree.merge', {
      worktreeId: wt.id,
      settleThread: true,
    });
    assert.equal(mergeRes.merged, true, 'worktree.merge must succeed');
    assert.ok(mergeRes.settledAt, 'worktree.merge must set settledAt');
    assert.equal(mergeRes.worktree.status, 'merged');

    const mergedHello = path.join(tmpRepo, 'src-e2e', 'hello.txt');
    assert.ok(fs.existsSync(mergedHello), 'Main repo must contain merged file src-e2e/hello.txt');
    assert.equal(
      fs.readFileSync(mergedHello, 'utf8').replace(/\r\n/g, '\n'),
      'hello from crew worktree\n',
    );
    assert.equal(fs.existsSync(wt.wtPath), false, 'Temporary worktree directory must be removed after merge');

    const wtListAfter = await runCmd('git', ['worktree', 'list', '--porcelain'], tmpRepo);
    const worktreeCount = wtListAfter.stdout.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
    assert.equal(worktreeCount, 1, `git worktree list must have only main repo remaining, got:\n${wtListAfter.stdout}`);

    const finalSnap = await ws2.rpc('state.snapshot', {});
    const settledCrew = finalSnap.jams.find((j) => j.id === crewCreate.jam.id);
    assert.ok(settledCrew?.settledAt, 'Crew thread settledAt must be persisted');
    assert.equal(settledCrew?.status, 'archived');
    log('worktree.diff & worktree.merge & cleanup verification passed');

    // ---------------- Phase C: /api/captain/* + captain-ctl.mjs Orchestration Loop & thread.delete ----------------
    const ctlPath = path.join(rootDir, 'dist', 'server', 'captain-ctl.mjs');
    assert.ok(fs.existsSync(ctlPath), `Missing captain-ctl bundle: ${ctlPath}`);
    const runCtl = async (jamId, args) => {
      return new Promise((resolve, reject) => {
        const p = spawn(process.execPath, [ctlPath, ...args], {
          cwd: rootDir,
          windowsHide: true,
          env: {
            ...process.env,
            CAPTAIN_BRIDGE_URL: `http://127.0.0.1:${port2}`,
            CAPTAIN_BRIDGE_TOKEN: token2,
            CAPTAIN_JAM_ID: jamId,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '', err = '';
        p.stdout.on('data', (d) => { out += d.toString('utf8'); });
        p.stderr.on('data', (d) => { err += d.toString('utf8'); });
        p.on('close', (code) => resolve({ code: code ?? 0, stdout: out, stderr: err }));
        p.on('error', reject);
      });
    };

    // Captain running in Bot Home must require --workspace when spawning Crew
    const missingWsSpawn = await runCtl(promoted.jam.id, [
      'spawn',
      '--title',
      'MissingWsCrew',
      '--task',
      'Should fail without workspace',
    ]);
    assert.notEqual(missingWsSpawn.code, 0, 'captain-ctl spawn from Bot Home without --workspace must fail');
    assert.match(missingWsSpawn.stderr, /--workspace/);

    // Captain spawns a new crew via captain-ctl with explicit --workspace
    const spawnRes = await runCtl(promoted.jam.id, [
      'spawn',
      '--workspace',
      tmpRepo,
      '--title',
      'CtlBridgeCrew',
      '--task',
      'Verify ctl bridge',
    ]);
    assert.equal(spawnRes.code, 0, `captain-ctl spawn failed: ${spawnRes.stderr}`);
    const spawnedData = JSON.parse(spawnRes.stdout);
    const bridgeCrewId = spawnedData.jam?.id;
    assert.ok(bridgeCrewId, 'captain-ctl spawn must return new crew jam.id');
    assert.ok(spawnedData.worktree?.wtPath, 'captain-ctl spawn must allocate worktree by default');

    // Active worktree thread must reject in-place thread.setWorkspace
    await assert.rejects(
      () =>
        ws2.rpc('thread.setWorkspace', {
          jamId: bridgeCrewId,
          workspacePath: altWorkspaceDir,
        }),
      /隔离工作树|worktree/i,
      'thread.setWorkspace must reject threads bound to an active worktree',
    );

    // Crew write to drive must be rejected (403)
    const crewDriveWrite = await runCtl(bridgeCrewId, [
      'drive-write',
      '--path',
      'NOTES.md',
      '--content',
      'illegal crew edit',
    ]);
    assert.notEqual(crewDriveWrite.code, 0, 'Crew drive-write must fail with 403');
    assert.match(crewDriveWrite.stderr, /403|FORBIDDEN|read-only/i);

    // Crew asks user via captain-ctl -> persisted in SQLite
    const askCtlRes = await runCtl(bridgeCrewId, [
      'ask',
      '--title',
      'Ctl Bridge Ask',
      '--prompt',
      'Confirm ctl bridge ask?',
      '--options',
      'Yes,No',
    ]);
    assert.equal(askCtlRes.code, 0, `captain-ctl ask failed: ${askCtlRes.stderr}`);
    const askCtlJson = JSON.parse(askCtlRes.stdout);
    assert.ok(askCtlJson.ask?.id, 'captain-ctl ask must persist PendingAsk');

    // Crew reports final completion via captain-ctl -> synthesizes thread_completion on Captain
    const reportCtlRes = await runCtl(bridgeCrewId, [
      'report',
      '--state',
      'final',
      '--summary',
      'CTL_BRIDGE_REPORT_DONE',
    ]);
    assert.equal(reportCtlRes.code, 0, `captain-ctl report failed: ${reportCtlRes.stderr}`);
    const reportJson = JSON.parse(reportCtlRes.stdout);
    assert.equal(reportJson.threadCompletion, true, 'captain-ctl final report must synthesize thread_completion');

    const afterBridgeSnap = await ws2.rpc('state.snapshot', {});
    const capEvts = afterBridgeSnap.eventsByJam[promoted.jam.id] ?? [];
    assert.ok(
      capEvts.some((e) => e.type === 'thread_completion' && JSON.stringify(e.payload).includes('CTL_BRIDGE_REPORT_DONE')),
      'Captain event stream must contain synthesized thread_completion',
    );
    assert.ok(
      afterBridgeSnap.asks.some((a) => a.id === askCtlJson.ask.id && a.status === 'live'),
      'Snapshot must contain PendingAsk created via captain-ctl ask',
    );

    // Regression: WS reconnect (sinceSeq > 0) replays missed events AND delivers aligned snapshot,
    // plus broadcast filtering by rootJamId.
    const reconnectBaseSeq = afterBridgeSnap.latestSeq;
    const itemBeforeReconn = await ws2.rpc('item.create', {
      botId: promoted.jam.id,
      title: 'Reconnect Sync Item',
      status: 'working',
    });
    const reportWhileOffRes = await runCtl(bridgeCrewId, [
      'report',
      '--state',
      'working',
      '--summary',
      'WS_RECONNECT_MISSED_EVENT',
    ]);
    assert.equal(reportWhileOffRes.code, 0, `captain-ctl report failed: ${reportWhileOffRes.stderr}`);

    const wsReconn = new WsClient(`ws://127.0.0.1:${port2}`);
    openSockets.add(wsReconn);
    await wsReconn.open();
    wsReconn.send({ type: 'auth', token: token2 });
    await wsReconn.waitForFrame((f) => f.type === 'auth_ok', 5000, 'reconnect auth_ok');
    wsReconn.send({ type: 'subscribe', sinceSeq: reconnectBaseSeq });
    const missedEvFrame = await wsReconn.waitForFrame(
      (f) => f.type === 'event' && JSON.stringify(f.payload).includes('WS_RECONNECT_MISSED_EVENT'),
      5000,
      'reconnect missed event',
    );
    assert.ok(missedEvFrame.seq > reconnectBaseSeq, 'Replayed event seq must exceed reconnectBaseSeq');
    const reconnSnapFrame = await wsReconn.waitForFrame(
      (f) => f.type === 'snapshot',
      5000,
      'reconnect aligned snapshot',
    );
    assert.ok(
      reconnSnapFrame.snapshot.items?.some((it) => it.id === itemBeforeReconn.item.id),
      'Reconnect snapshot must include item created while disconnected',
    );
    assert.ok(
      reconnSnapFrame.snapshot.latestSeq >= missedEvFrame.seq,
      'Reconnect snapshot latestSeq must be aligned with latest event',
    );
    wsReconn.close();

    // rootJamId scoped broadcast filtering
    const wsScoped = new WsClient(`ws://127.0.0.1:${port2}`);
    openSockets.add(wsScoped);
    await wsScoped.open();
    wsScoped.send({ type: 'auth', token: token2 });
    await wsScoped.waitForFrame((f) => f.type === 'auth_ok', 5000, 'scoped auth_ok');
    wsScoped.send({ type: 'subscribe', sinceSeq: 0, rootJamId: promoted.jam.id });
    await wsScoped.waitForFrame((f) => f.type === 'snapshot', 5000, 'scoped snapshot');
    await ws2.rpc('thread.rename', {
      jamId: createdBotRes.jam.id,
      title: 'Unrelated Bot Renamed',
    });
    await ws2.rpc('thread.rename', {
      jamId: promoted.jam.id,
      title: 'Scoped Captain Renamed',
    });
    const scopedPatch = await wsScoped.waitForFrame(
      (f) =>
        f.type === 'state_patch' &&
        Array.isArray(f.patch?.jams) &&
        f.patch.jams.some((j) => j.id === promoted.jam.id && j.title === 'Scoped Captain Renamed'),
      5000,
      'scoped rootJamId patch',
    );
    assert.equal(
      wsScoped.frames.some((f) => JSON.stringify(f).includes(createdBotRes.jam.id)),
      false,
      'Scoped WS client must NOT receive broadcasts from unrelated rootJamId',
    );
    assert.ok(scopedPatch, 'Scoped WS client must receive broadcasts for its own rootJamId');
    wsScoped.close();
    log('WS reconnect state reconciliation & rootJamId broadcast filtering passed');

    // Delete spawned crew thread via thread.delete RPC (cleans worktree & DB)
    const delRes = await ws2.rpc('thread.delete', { jamId: bridgeCrewId });
    assert.equal(delRes.deleted, true);
    assert.equal(fs.existsSync(spawnedData.worktree.wtPath), false, 'thread.delete must remove crew worktree');
    const afterDelSnap = await ws2.rpc('state.snapshot', {});
    assert.equal(
      afterDelSnap.jams.some((j) => j.id === bridgeCrewId),
      false,
      'Deleted thread must not appear in snapshot',
    );
    log('/api/captain/* + captain-ctl.mjs orchestration & thread.delete verification passed');

    // ---------------- Phase D: Cloud Crew, Interactive Launch & Generative UI artifact.readHtml ----------------
    const remoteMockCliPath = createMockAgyRemotePrintUnsupportedCli(mockBin);
    await ws2.rpc('settings.update', {
      settings: {
        runtimeMode: 'agy-cli',
        agyCliPath: remoteMockCliPath,
        cloudExecutionChannel: 'cli-remote-agent',
      },
    });
    const cloudModelsStatus = await ws2.rpc('providers.listModels', { refresh: true });
    assert.equal(
      cloudModelsStatus.runtimeStatus?.cloudSupport?.cliRemoteAgentFlag,
      true,
      'probeCliCloudSupport must detect --remote-agent flag from mock CLI --help',
    );
    assert.equal(
      cloudModelsStatus.runtimeStatus?.cloudSupport?.cliRemotePrintSupported,
      false,
      'probeCliCloudSupport must report cliRemotePrintSupported=false',
    );

    const cloudThread = await ws2.rpc('thread.create', {
      title: 'E2E Cloud Thread',
      executionTarget: 'cloud',
      remoteProject: 'demo-cloud',
      driver: 'agy-cli',
      model: 'gemini-4-hydrogen-high',
    });
    assert.equal(cloudThread.jam.executionTarget, 'cloud');
    assert.equal(cloudThread.jam.remoteProject, 'demo-cloud');
    assert.equal(cloudThread.jam.worktreeId, null, 'Cloud thread must NOT create a worktree');
    assert.equal(Boolean(cloudThread.worktree), false, 'Cloud thread must NOT return worktree');

    await ws2.rpc('thread.send', {
      jamId: cloudThread.jam.id,
      text: 'Verify remote-agent fallback UI card',
    });
    const cloudTurnDeadline = Date.now() + 10_000;
    let cloudTurnChecked = false;
    while (Date.now() < cloudTurnDeadline) {
      const s = await ws2.rpc('state.snapshot', {});
      const j = s.jams.find((item) => item.id === cloudThread.jam.id);
      const evts = s.eventsByJam[cloudThread.jam.id] ?? [];
      const assistantEvt = evts.find(
        (e) => e.type === 'assistant' && JSON.stringify(e.payload).includes('```ui'),
      );
      if (j && j.status === 'idle' && assistantEvt) {
        assert.ok(
          JSON.stringify(assistantEvt.payload).includes('--remote-agent'),
          'Cloud fallback card must mention --remote-agent',
        );
        cloudTurnChecked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(cloudTurnChecked, 'Cloud CLI --remote-agent does not support --print fallback check timed out');

    // captain-ctl.mjs spawn --cloud --remote-project demo-cloud (without --workspace)
    const cloudCtlRes = await runCtl(promoted.jam.id, [
      'spawn',
      '--cloud',
      '--remote-project',
      'demo-cloud',
      '--title',
      'CloudCtlCrew',
      '--task',
      'Verify cloud ctl crew',
    ]);
    assert.equal(cloudCtlRes.code, 0, `captain-ctl spawn --cloud failed: ${cloudCtlRes.stderr}`);
    const cloudCtlData = JSON.parse(cloudCtlRes.stdout);
    assert.equal(cloudCtlData.jam?.executionTarget, 'cloud');
    assert.equal(cloudCtlData.jam?.remoteProject, 'demo-cloud');
    assert.equal(cloudCtlData.jam?.worktreeId, null);
    assert.equal(Boolean(cloudCtlData.worktree), false);

    // cloud.launchInteractive under CAPTAIN_NO_INTERACTIVE_LAUNCH=1
    const launchRes = await ws2.rpc('cloud.launchInteractive', {
      jamId: cloudCtlData.jam.id,
      prompt: 'Inspect remote repo',
    });
    assert.equal(launchRes.launched, false);
    assert.equal(launchRes.mode, 'dry_run');
    assert.ok(
      launchRes.command.includes('--remote-agent --project demo-cloud'),
      `Expected command to include "--remote-agent --project demo-cloud", got: ${launchRes.command}`,
    );

    // artifact.readHtml valid file + security rejections
    const artifactDir = path.join(tmpData, 'artifacts');
    fs.mkdirSync(artifactDir, { recursive: true });
    const validHtmlPath = path.join(artifactDir, 'e2e-widget.html');
    fs.writeFileSync(validHtmlPath, '<!doctype html><html><body><div>e2e-genui-widget</div></body></html>', 'utf8');
    const htmlReadRes = await ws2.rpc('artifact.readHtml', {
      uri: pathToFileURL(validHtmlPath).href,
    });
    assert.ok(htmlReadRes.html.includes('e2e-genui-widget'), 'artifact.readHtml must return HTML content');
    assert.ok(htmlReadRes.bytes > 0, 'artifact.readHtml must return positive byte count');

    const nonHtmlPath = path.join(artifactDir, 'not-html.txt');
    fs.writeFileSync(nonHtmlPath, 'plain text', 'utf8');
    await assert.rejects(
      () => ws2.rpc('artifact.readHtml', { uri: pathToFileURL(nonHtmlPath).href }),
      /html|extension|invalid/i,
      'artifact.readHtml must reject non-.html files',
    );
    await assert.rejects(
      () =>
        ws2.rpc('artifact.readHtml', {
          uri: `file:///${tmpData.replace(/\\/g, '/')}/../outside.html`,
        }),
      /traversal|allowed|denied|outside|access/i,
      'artifact.readHtml must reject directory traversal',
    );
    log('Cloud crew, interactive launch dry_run & artifact.readHtml checks passed');

    ws2.close();
    await stopServer(srv2.child, trackedChildren);
    log('ALL E2E CHECKS PASSED');
  } finally {
    for (const s of openSockets) {
      try {
        s.close();
      } catch {
        // ignore
      }
    }
    for (const child of [...trackedChildren]) {
      await stopServer(child, trackedChildren);
    }
    await rmDirWithRetry(tmpRoot);
    log(`Cleaned up temporary root ${tmpRoot}`);
  }
}

main().catch((err) => {
  console.error('[verify-e2e] FAILED:', err);
  process.exit(1);
});
