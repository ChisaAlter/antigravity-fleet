import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  RESOURCE_MIME_TYPE,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { formatErrorPayload } from '../shared/protocol.js';
import { CaptainRuntime } from '../core/runtime.js';
import { WsServer } from './ws.js';

const APP_URI = 'ui://captain/app.html';
const SERVER_VERSION = '0.1.0';
const LOCK_FILE_NAME = 'captain.lock';

interface LockPayload {
  pid: number;
  startedAt: string;
  host: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

async function acquireInstanceLock(lockPath: string): Promise<() => Promise<void>> {
  const payload: LockPayload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host: os.hostname(),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fh = await fs.open(lockPath, 'wx');
      try {
        await fh.writeFile(serialized, 'utf8');
      } finally {
        await fh.close();
      }

      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        try {
          const raw = await fs.readFile(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as Partial<LockPayload>;
          if (parsed.pid !== process.pid) return;
        } catch {
          // If unreadable/missing, avoid deleting blindly unless missing
        }
        try {
          await fs.unlink(lockPath);
        } catch {
          // ignore if already removed
        }
      };

      process.once('exit', () => {
        if (released) return;
        try {
          const raw = fsSync.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as Partial<LockPayload>;
          if (parsed.pid === process.pid) {
            fsSync.unlinkSync(lockPath);
          }
        } catch {
          // ignore
        }
      });

      return release;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }

      let existingPid: number | undefined;
      try {
        const raw = await fs.readFile(lockPath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<LockPayload>;
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
          existingPid = parsed.pid;
        }
      } catch {
        // Brief wait in case another process just created the file and is writing
        await new Promise((r) => setTimeout(r, 120));
        try {
          const raw = await fs.readFile(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as Partial<LockPayload>;
          if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
            existingPid = parsed.pid;
          }
        } catch {
          existingPid = undefined;
        }
      }

      if (existingPid !== undefined && isPidAlive(existingPid)) {
        throw new Error(
          `Captain dataDir is already locked by an active instance (PID=${existingPid}, lock=${lockPath}). Stop the existing instance before starting another.`,
        );
      }

      logErr(
        `Removing stale lock file ${lockPath} (${existingPid !== undefined ? `dead PID=${existingPid}` : 'corrupt lock'})`,
      );
      await fs.rm(lockPath, { force: true });
    }
  }

  throw new Error(`Failed to acquire exclusive Captain lock at ${lockPath}`);
}

function logErr(msg: string): void {
  process.stderr.write(`[captain-mcp] ${msg}\n`);
}

function redirectConsoleToStderr(): void {
  const toStderr = (...args: unknown[]) => {
    const line = args
      .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
      .join(' ');
    process.stderr.write(`${line}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.warn = toStderr;
  console.debug = toStderr;
}

interface CliArgs {
  dataDir: string;
  skillsDir: string;
  appRoot: string;
  moduleDir: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  const modulePath = fileURLToPath(import.meta.url);
  const moduleDir = path.dirname(modulePath);
  const appRoot = path.resolve(moduleDir, '../..');

  let rawDataDir = '';
  let rawSkillsDir = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--data-dir=') || arg.startsWith('--data_dir=')) {
      rawDataDir = arg.slice(arg.indexOf('=') + 1).trim();
    } else if (arg === '--data-dir' || arg === '--data_dir') {
      rawDataDir = (argv[i + 1] ?? '').trim();
      i += 1;
    } else if (arg.startsWith('--skills-dir=') || arg.startsWith('--skills_dir=')) {
      rawSkillsDir = arg.slice(arg.indexOf('=') + 1).trim();
    } else if (arg === '--skills-dir' || arg === '--skills_dir') {
      rawSkillsDir = (argv[i + 1] ?? '').trim();
      i += 1;
    }
  }

  const envPluginData = (process.env.PLUGIN_DATA ?? '').trim();
  const dataDir = path.resolve(
    rawDataDir || envPluginData || path.join(os.homedir(), '.agy-captain'),
  );

  const defaultSkillsDir = path.resolve(appRoot, 'skills');
  const skillsDir = path.resolve(rawSkillsDir || defaultSkillsDir);

  return { dataDir, skillsDir, appRoot, moduleDir };
}

async function resolveAppHtml(moduleDir: string, appRoot: string): Promise<string> {
  const envHtmlPath = (process.env.CAPTAIN_APP_HTML ?? '').trim();
  const candidates = envHtmlPath
    ? [path.resolve(envHtmlPath)]
    : [
        path.resolve(moduleDir, '../ui/index.html'),
        path.resolve(appRoot, 'dist/ui/index.html'),
      ];

  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) {
      return await fs.readFile(candidate, 'utf8');
    }
  }

  throw new Error(
    `Captain UI bundle not found. Checked: ${candidates.join(', ')}`,
  );
}

async function main(): Promise<void> {
  redirectConsoleToStderr();

  const { dataDir, skillsDir, appRoot, moduleDir } = parseCliArgs(process.argv.slice(2));
  await fs.mkdir(dataDir, { recursive: true });

  const lockPath = path.join(dataDir, LOCK_FILE_NAME);
  const releaseLock = await acquireInstanceLock(lockPath);

  let runtime: CaptainRuntime | null = null;
  let wsServer: WsServer | null = null;

  try {
    // 1. Initialize core runtime & local WS server BEFORE connecting MCP stdio.
    runtime = new CaptainRuntime({
      dataDir,
      skillsDir,
      appRoot,
    });
    await runtime.init();

    wsServer = new WsServer({
      runtime,
      serverVersion: SERVER_VERSION,
    });
    const { port, token } = await wsServer.start();

    const ctlPath = path.resolve(moduleDir, 'captain-ctl.mjs');
    runtime.setBridgeConfig({
      url: `http://127.0.0.1:${port}`,
      token,
      ctlPath,
    });

    const uiResourceMeta = {
      prefersBorder: false,
      csp: {
        connectDomains: [
          `http://127.0.0.1:${port}`,
          `ws://127.0.0.1:${port}`,
        ],
      },
    };

    // 2. Create MCP server after deterministic port & token are ready.
    const server = new McpServer(
      {
        name: 'captain',
        version: SERVER_VERSION,
      },
      {
        capabilities: {
          resources: {},
          tools: {},
        },
      },
    );

    server.registerResource(
      'Captain App',
      APP_URI,
      {
        title: 'Captain',
        description: 'Captain 多 Agent 协同工作台 UI',
        mimeType: RESOURCE_MIME_TYPE,
        _meta: {
          ui: uiResourceMeta,
        },
      },
      async () => {
        const html = await resolveAppHtml(moduleDir, appRoot);
        return {
          contents: [
            {
              uri: APP_URI,
              mimeType: RESOURCE_MIME_TYPE,
              text: html,
              _meta: {
                ui: uiResourceMeta,
              },
            },
          ],
        };
      },
    );

    registerAppTool(
      server,
      'open_captain',
      {
        title: 'Captain',
        description: '打开 Captain 多 Agent 协同工作台（支持侧边栏全局视图与副窗格）',
        inputSchema: z.object({}),
        _meta: {
          ui: {
            resourceUri: APP_URI,
          },
          'com.google.antigravity/ui': {
            entrypoints: [
              { type: 'global', title: 'Captain' },
              { type: 'aux_pane', title: 'Captain' },
            ],
          },
        },
      },
      async () => {
        return {
          content: [
            {
              type: 'text',
              text: `Captain 工作台已就绪（本地地址 127.0.0.1:${port}，数据目录 ${dataDir}，版本 ${SERVER_VERSION}）。`,
            },
          ],
          structuredContent: {
            port,
            token,
            dataDir,
            version: SERVER_VERSION,
          },
        };
      },
    );

    registerAppTool(
      server,
      'captain_rpc',
      {
        title: 'Captain RPC',
        description: 'Internal MCP App RPC bridge for Captain UI',
        inputSchema: z.object({
          method: z.string().min(1),
          params: z.unknown().optional(),
        }),
        _meta: {
          ui: {
            visibility: ['app'],
          },
        },
      },
      async (rawArgs: unknown) => {
        const { method, params } = rawArgs as { method: string; params?: unknown };
        try {
          const result = await runtime!.handleRpc(method, params);
          const structuredContent =
            result !== null && typeof result === 'object' && !Array.isArray(result)
              ? (result as Record<string, unknown>)
              : { value: result };
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(result),
              },
            ],
            structuredContent,
          };
        } catch (err) {
          const errPayload = formatErrorPayload(err);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: errPayload }),
              },
            ],
            isError: true,
          };
        }
      },
    );

    let shuttingDown = false;
    const shutdown = async (reason: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      logErr(`Shutting down (${reason})...`);
      try {
        await server.close();
      } catch {
        // ignore close errors during shutdown
      }
      try {
        await wsServer?.close();
      } catch (err) {
        logErr(`WsServer close error: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        await runtime?.dispose();
      } catch (err) {
        logErr(`Runtime dispose error: ${err instanceof Error ? err.message : String(err)}`);
      }
      await releaseLock();
      process.exit(0);
    };

    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.stdin.once('end', () => void shutdown('stdin_end'));
    process.stdin.once('close', () => void shutdown('stdin_close'));
    server.server.onclose = () => {
      void shutdown('mcp_close');
    };

    const transport = new StdioServerTransport();
    await server.connect(transport);
    logErr(`MCP server connected on stdio (dataDir=${dataDir}, skillsDir=${skillsDir}, wsPort=${port})`);
  } catch (err) {
    try {
      await wsServer?.close();
    } catch {
      // ignore cleanup error
    }
    try {
      await runtime?.dispose();
    } catch {
      // ignore cleanup error
    }
    await releaseLock();
    throw err;
  }
}

main().catch((err) => {
  logErr(`Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
