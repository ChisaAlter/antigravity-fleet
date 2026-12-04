import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const DEFAULT_EXE_PATH = path.join(ROOT_DIR, 'dist', 'captain-desktop.exe');
const DEFAULT_BUNDLE_PATH = path.join(ROOT_DIR, 'dist', 'ui');
const DEFAULT_SCREENSHOT_DIR = path.join(os.tmpdir(), 'agy-captain-ui-screenshots');
const MAX_SINGLEFILE_BYTES = 5 * 1024 * 1024; // 5 MiB (5,242,880 bytes)
const MAX_INITIAL_ENTRY_BYTES = Math.round(2.5 * 1024 * 1024); // 2.5 MiB (2,621,440 bytes)
const TEMP_ROOT_PREFIX = 'captain-ui-verify-';

function log(msg) {
  console.log(`[verify-ui] ${msg}`);
}

function printHelp() {
  console.log(`Usage: node scripts/verify-ui.mjs [options]

Options:
  --suite <smoke|full>       Verification suite to run (default: smoke)
  --screenshot-dir <dir>     Directory to write PNG screenshots (default: <os.tmpdir>/agy-captain-ui-screenshots)
  --url <existingUrl>        Connect to an already-running server URL instead of spawning captain-desktop.exe
  --exe <path>               Path to captain-desktop.exe (default: dist/captain-desktop.exe)
  --bundle <path>            Path to built UI directory or singlefile HTML (default: dist/ui)
  --browser <path>           Explicit Chrome/Edge executable path override
  --scenario <id1,id2>       Run only matching scenario IDs (comma-separated)
  --skip-bundle-check        Skip dist/ui static bundle size, entry refs & external link check
  --strict-full              Fail in --suite full if any reserved scenario is not yet implemented
  --dry-run                  Validate CLI args, browser driver, bundle gate, and exe/url without launching
  --timeout <ms>             Operation timeout in milliseconds (default: 20000)
  -h, --help                 Show this help message
`);
}

export function parseCliArgs(argv) {
  const opts = {
    suite: 'smoke',
    screenshotDir: DEFAULT_SCREENSHOT_DIR,
    url: null,
    exe: DEFAULT_EXE_PATH,
    bundle: DEFAULT_BUNDLE_PATH,
    browser: null,
    scenarios: null,
    skipBundleCheck: false,
    strictFull: false,
    dryRun: false,
    timeoutMs: 20_000,
    help: false,
  };

  const readValue = (args, index, flag) => {
    const cur = args[index];
    const eqIdx = cur.indexOf('=');
    if (eqIdx >= 0) {
      return { value: cur.slice(eqIdx + 1), nextIndex: index };
    }
    const next = args[index + 1];
    if (next === undefined || next.startsWith('-')) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: next, nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;

    switch (flag) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--suite': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        if (res.value !== 'smoke' && res.value !== 'full') {
          throw new Error(`Invalid --suite "${res.value}": expected "smoke" or "full"`);
        }
        opts.suite = res.value;
        break;
      }
      case '--screenshot-dir': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.screenshotDir = path.resolve(res.value);
        break;
      }
      case '--url': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        let parsed;
        try {
          parsed = new URL(res.value);
        } catch {
          throw new Error(`Invalid --url "${res.value}"`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`Invalid --url protocol "${parsed.protocol}": expected http: or https:`);
        }
        opts.url = parsed.toString();
        break;
      }
      case '--exe': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.exe = path.resolve(res.value);
        break;
      }
      case '--bundle': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.bundle = path.resolve(res.value);
        break;
      }
      case '--browser': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        opts.browser = path.resolve(res.value);
        break;
      }
      case '--scenario': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        const ids = res.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (ids.length === 0) {
          throw new Error('--scenario requires at least one scenario ID');
        }
        opts.scenarios = new Set(ids);
        break;
      }
      case '--skip-bundle-check':
        opts.skipBundleCheck = true;
        break;
      case '--strict-full':
        opts.strictFull = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--timeout': {
        const res = readValue(argv, i, flag);
        i = res.nextIndex;
        const ms = Number(res.value);
        if (!Number.isFinite(ms) || ms < 1000) {
          throw new Error(`Invalid --timeout "${res.value}": must be >= 1000`);
        }
        opts.timeoutMs = ms;
        break;
      }
      default:
        throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  return opts;
}

function toMiB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(3));
}

function walkFilesRecursive(dirPath, rootBase = dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    const absPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFilesRecursive(absPath, rootBase, out);
    } else if (entry.isFile()) {
      const stat = fs.statSync(absPath);
      out.push({
        absPath,
        relPath: path.relative(rootBase, absPath).replace(/\\/g, '/'),
        size: stat.size,
      });
    }
  }
  return out;
}

function assertZeroExternalTagRefs(text, sourceLabel, { isCss = false } = {}) {
  const externalScripts =
    text.match(/<script\b[^>]*\bsrc\s*=\s*(?:["']\s*)?(?:https?:)?\/\/[^"'\s>]+/gi) ?? [];
  const externalLinks =
    text.match(/<link\b[^>]*\bhref\s*=\s*(?:["']\s*)?(?:https?:)?\/\/[^"'\s>]+/gi) ?? [];

  assert.equal(
    externalScripts.length,
    0,
    `${sourceLabel} contains external <script src=...>: ${externalScripts.slice(0, 3).join(', ')}`,
  );
  assert.equal(
    externalLinks.length,
    0,
    `${sourceLabel} contains external <link href=...>: ${externalLinks.slice(0, 3).join(', ')}`,
  );

  if (isCss) {
    const cssWithoutComments = text.replace(/\/\*[\s\S]*?\*\//g, '');
    const externalCssImports =
      cssWithoutComments.match(/@import\s+(?:url\s*\()?\s*["']?\s*(?:https?:)?\/\/[^"'\s)]+/gi) ??
      [];
    assert.equal(
      externalCssImports.length,
      0,
      `${sourceLabel} contains external CSS @import: ${externalCssImports.slice(0, 3).join(', ')}`,
    );
  }
}

function extractLocalHtmlAssetRefs(htmlTagsView) {
  const refs = [];
  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  const linkRe = /<link\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

  for (const [tag, regex] of [
    ['script', scriptRe],
    ['link', linkRe],
  ]) {
    let match;
    while ((match = regex.exec(htmlTagsView)) !== null) {
      const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!raw || /^(?:data:|blob:|javascript:|mailto:|#)/i.test(raw)) continue;
      assert.equal(
        /^(?:https?:)?\/\//i.test(raw),
        false,
        `index.html <${tag}> references forbidden external URL: ${raw}`,
      );
      const cleanRef = raw.split(/[?#]/)[0];
      if (cleanRef) refs.push({ tag, raw, cleanRef });
    }
  }
  return refs;
}

/**
 * Validate built UI artifacts (either multi-chunk dist/ui/ directory or legacy single-file HTML).
 * - Checks zero external http(s) <script src>/<link href> across index.html & assets/*.{js,css}
 * - Verifies all local entry assets referenced by index.html exist
 * - Enforces initial entry size < 2.5 MiB (multi-file) or < 5 MiB (single-file)
 */
export function verifyUiBundle(targetPath) {
  assert.ok(fs.existsSync(targetPath), `UI bundle/dist target not found: ${targetPath}`);
  const targetStat = fs.statSync(targetPath);
  const isDirInput = targetStat.isDirectory();
  assert.ok(
    isDirInput || targetStat.isFile(),
    `UI bundle target must be a directory or file: ${targetPath}`,
  );

  const indexPath = isDirInput ? path.join(targetPath, 'index.html') : targetPath;
  const distDir = isDirInput ? targetPath : path.dirname(targetPath);

  assert.ok(fs.existsSync(indexPath), `UI index.html not found: ${indexPath}`);
  const indexStat = fs.statSync(indexPath);
  assert.ok(indexStat.isFile(), `UI index.html is not a regular file: ${indexPath}`);
  assert.ok(indexStat.size > 0, `UI index.html is empty: ${indexPath}`);

  const html = fs.readFileSync(indexPath, 'utf8');
  // Strip inline <script> bodies (opening tags without src=) so embedded JS strings do not false-trigger.
  const htmlTagsView = html.replace(/<script\b([^>]*)>[\s\S]*?<\/script>/gi, (match, attrs) =>
    /\bsrc\s*=/i.test(attrs) ? match : '<script></script>',
  );
  assertZeroExternalTagRefs(htmlTagsView, path.basename(indexPath));

  const localRefs = extractLocalHtmlAssetRefs(htmlTagsView);
  const resolvedEntryFiles = new Map();
  for (const ref of localRefs) {
    const rel = ref.cleanRef.replace(/^\/+/, '');
    const absPath = path.resolve(distDir, rel);
    const relFromDist = path.relative(distDir, absPath);
    assert.ok(
      relFromDist && !relFromDist.startsWith('..') && !path.isAbsolute(relFromDist),
      `index.html <${ref.tag}> asset escapes dist directory: ${ref.raw}`,
    );
    assert.ok(
      fs.existsSync(absPath) && fs.statSync(absPath).isFile(),
      `index.html <${ref.tag}> referenced asset missing on disk: ${ref.raw} -> ${absPath}`,
    );
    if (!resolvedEntryFiles.has(absPath)) {
      resolvedEntryFiles.set(absPath, {
        absPath,
        relPath: relFromDist.replace(/\\/g, '/'),
        size: fs.statSync(absPath).size,
      });
    }
  }

  const assetsDir = path.join(distDir, 'assets');
  const hasAssetsDir = fs.existsSync(assetsDir) && fs.statSync(assetsDir).isDirectory();
  const isMultiFile = hasAssetsDir || resolvedEntryFiles.size > 0;

  if (!isMultiFile) {
    assert.ok(
      indexStat.size < MAX_SINGLEFILE_BYTES,
      `Single-file UI bundle exceeds 5 MiB limit: ${indexStat.size} bytes >= ${MAX_SINGLEFILE_BYTES} bytes (${indexPath})`,
    );
    return {
      mode: 'single-file',
      targetPath,
      indexPath,
      bytes: indexStat.size,
      mib: toMiB(indexStat.size),
      initialEntryBytes: indexStat.size,
      initialEntryMib: toMiB(indexStat.size),
      totalBytes: indexStat.size,
      totalMib: toMiB(indexStat.size),
      jsChunks: 0,
      cssAssets: 0,
      totalFiles: 1,
    };
  }

  const allFiles = walkFilesRecursive(distDir);
  const assetCodeFiles = allFiles.filter(
    (f) => /^assets\//i.test(f.relPath) && /\.(m?js|css)$/i.test(f.relPath),
  );
  for (const assetFile of assetCodeFiles) {
    const content = fs.readFileSync(assetFile.absPath, 'utf8');
    assertZeroExternalTagRefs(content, assetFile.relPath, {
      isCss: /\.css$/i.test(assetFile.relPath),
    });
  }

  const entryCodeFiles = [...resolvedEntryFiles.values()].filter((f) =>
    /\.(m?js|css)$/i.test(f.relPath),
  );
  const entryAssetBytes = entryCodeFiles.reduce((sum, f) => sum + f.size, 0);
  const initialEntryBytes = indexStat.size + entryAssetBytes;
  assert.ok(
    initialEntryBytes < MAX_INITIAL_ENTRY_BYTES,
    `Initial entry payload exceeds 2.5 MiB limit: ${initialEntryBytes} bytes (${toMiB(initialEntryBytes)} MiB) >= ${MAX_INITIAL_ENTRY_BYTES} bytes`,
  );

  const totalBytes = allFiles.reduce((sum, f) => sum + f.size, 0);
  const jsChunks = allFiles.filter(
    (f) => /^assets\//i.test(f.relPath) && /\.m?js$/i.test(f.relPath),
  ).length;
  const cssAssets = allFiles.filter(
    (f) => /^assets\//i.test(f.relPath) && /\.css$/i.test(f.relPath),
  ).length;

  return {
    mode: 'multi-file',
    targetPath,
    distDir,
    indexPath,
    indexBytes: indexStat.size,
    entryAssetRefs: entryCodeFiles.map((f) => ({
      relPath: f.relPath,
      bytes: f.size,
    })),
    initialEntryBytes,
    initialEntryMib: toMiB(initialEntryBytes),
    totalBytes,
    totalMib: toMiB(totalBytes),
    jsChunks,
    cssAssets,
    totalFiles: allFiles.length,
  };
}

function execFileCapture(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve('');
        return;
      }
      resolve((stdout ?? '').trim());
    });
  });
}

function findPlaywrightCachedBrowser() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const cacheDir = path.join(localAppData, 'ms-playwright');
  if (!fs.existsSync(cacheDir)) return null;
  try {
    const entries = fs
      .readdirSync(cacheDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('chromium-'))
      .sort((a, b) => b.name.localeCompare(a.name));
    for (const entry of entries) {
      const candidates = [
        path.join(cacheDir, entry.name, 'chrome-win64', 'chrome.exe'),
        path.join(cacheDir, entry.name, 'chrome-win', 'chrome.exe'),
      ];
      for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Locate an existing Chrome or Edge binary without downloading any browser packages.
 */
export async function detectBrowser(explicitPath = null) {
  assert.equal(
    typeof globalThis.WebSocket,
    'function',
    `Node ${process.version} lacks global WebSocket required for native CDP automation`,
  );
  assert.equal(
    typeof globalThis.fetch,
    'function',
    `Node ${process.version} lacks global fetch required for HTTP readiness probing`,
  );

  const override = explicitPath || process.env.CAPTAIN_UI_BROWSER || null;
  if (override) {
    const resolved = path.resolve(override);
    assert.ok(fs.existsSync(resolved), `Configured browser executable not found: ${resolved}`);
    const lower = resolved.toLowerCase();
    return {
      browserPath: resolved,
      kind: lower.includes('msedge') || lower.includes('edge') ? 'edge' : 'chrome',
      driver: 'native-cdp-websocket',
    };
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LocalAppData,
    ].filter(Boolean);
    for (const base of roots) {
      candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    const whereOut = await execFileCapture('where.exe', ['chrome.exe']);
    for (const line of whereOut.split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim());
    }
    const edgeOut = await execFileCapture('where.exe', ['msedge.exe']);
    for (const line of edgeOut.split(/\r?\n/)) {
      if (line.trim()) candidates.push(line.trim());
    }
    const cachedChromium = findPlaywrightCachedBrowser();
    if (cachedChromium) candidates.push(cachedChromium);
  } else {
    for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      const found = await execFileCapture('which', [name]);
      if (found) candidates.push(found.split(/\r?\n/)[0].trim());
    }
  }

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const lower = candidate.toLowerCase();
    return {
      browserPath: candidate,
      kind: lower.includes('msedge') || lower.includes('edge') ? 'edge' : 'chrome',
      driver: 'native-cdp-websocket',
    };
  }

  throw new Error(
    'No local Chrome, Edge, or cached Chromium executable found; cannot run UI verification without downloading a browser.',
  );
}

function normalizePathForCompare(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function createOwnedTempRoot() {
  const runRoot = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_ROOT_PREFIX));
  const dataDir = path.join(runRoot, 'data');
  const browserProfileDir = path.join(runRoot, 'browser-profile');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(browserProfileDir, { recursive: true });
  return { runRoot, dataDir, browserProfileDir };
}

/**
 * Verify path ownership before deleting our run-scoped temporary root.
 */
async function cleanupOwnedTempRoot(runRoot) {
  if (!runRoot || !fs.existsSync(runRoot)) return;
  const lst = fs.lstatSync(runRoot);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Refusing to delete non-directory or symlink temp root: ${runRoot}`);
  }

  const realRoot = fs.realpathSync.native(runRoot);
  const realTmp = fs.realpathSync.native(os.tmpdir());
  const baseName = path.basename(realRoot);

  if (
    !baseName.startsWith(TEMP_ROOT_PREFIX) ||
    normalizePathForCompare(realRoot) === normalizePathForCompare(realTmp) ||
    normalizePathForCompare(path.dirname(realRoot)) !== normalizePathForCompare(realTmp)
  ) {
    throw new Error(`Refusing to delete temp root outside ownership contract: ${realRoot}`);
  }

  for (let attempt = 0; attempt < 24; attempt += 1) {
    try {
      fs.rmSync(realRoot, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt === 23) throw err;
      await new Promise((r) => setTimeout(r, 150 * Math.min(attempt + 1, 5)));
    }
  }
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
    // Process may have already exited
  }
  return Promise.resolve();
}

async function stopChildProcess(child, gracefulFn = null) {
  if (!child) return;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) return;

  const waitExit = (timeoutMs) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        child.removeListener('close', onClose);
        resolve(false);
      }, timeoutMs);
      const onClose = () => {
        clearTimeout(timer);
        resolve(true);
      };
      child.once('close', onClose);
    });

  if (gracefulFn) {
    try {
      await Promise.race([gracefulFn(), new Promise((r) => setTimeout(r, 1500))]);
    } catch {
      // Fall through to process tree termination
    }
    if (await waitExit(1500)) return;
  }

  await killPidTree(child.pid);
  await waitExit(3500);
}

async function spawnHeadlessServer(exePath, dataDir, timeoutMs) {
  assert.ok(fs.existsSync(exePath), `Desktop executable not found: ${exePath}`);
  const token = crypto.randomBytes(16).toString('hex');
  const endpointFile = path.join(
    path.dirname(dataDir),
    `endpoint-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`,
  );
  const effectiveTimeoutMs = Math.max(timeoutMs, 45_000);
  const child = spawn(
    exePath,
    [
      '--headless-server',
      '--port',
      '0',
      '--token',
      token,
      '--data-dir',
      dataDir,
      '--endpoint-file',
      endpointFile,
      '--print-endpoint',
    ],
    {
      cwd: ROOT_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let stderrTail = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk).slice(-4000);
  });

  const endpoint = await new Promise((resolve, reject) => {
    let stdoutBuf = '';
    let settled = false;
    let pollTimer = null;

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pollTimer) clearInterval(pollTimer);
      child.removeListener('exit', onExit);
      fn(arg);
    };

    const tryParseEndpoint = (raw) => {
      const trimmed = String(raw || '').trim();
      if (!trimmed.startsWith('{')) return null;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed.port === 'number' && typeof parsed.url === 'string' && parsed.token) {
          return parsed;
        }
      } catch {
        // Ignore partial or non-JSON lines
      }
      return null;
    };

    const timer = setTimeout(() => {
      finish(
        reject,
        new Error(
          `Timed out waiting for headless server endpoint (${effectiveTimeoutMs}ms, stdout=${JSON.stringify(stdoutBuf.slice(-500))}, stderr=${JSON.stringify(stderrTail)})`,
        ),
      );
    }, effectiveTimeoutMs);

    const onExit = (code, signal) => {
      finish(
        reject,
        new Error(
          `captain-desktop exited before printing endpoint (code=${code}, signal=${signal}): ${stderrTail}`,
        ),
      );
    };
    child.once('exit', onExit);

    pollTimer = setInterval(() => {
      try {
        if (!fs.existsSync(endpointFile)) return;
        const parsed = tryParseEndpoint(fs.readFileSync(endpointFile, 'utf8'));
        if (parsed) finish(resolve, parsed);
      } catch {
        // Retry on next tick if file is still being written
      }
    }, 80);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const rawLine of lines) {
        const parsed = tryParseEndpoint(rawLine);
        if (parsed) {
          finish(resolve, parsed);
          return;
        }
      }
    });
  });

  try {
    if (fs.existsSync(endpointFile)) fs.unlinkSync(endpointFile);
  } catch {
    // Cleaned with runRoot anyway
  }

  assert.equal(endpoint.token, token, 'Headless server returned mismatched auth token');
  const parsedUrl = new URL(endpoint.url);

  const deadline = Date.now() + effectiveTimeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(parsedUrl.toString());
      if (res.ok) return { child, endpoint };
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Headless server HTTP endpoint failed readiness probe: ${endpoint.url}`);
}

async function spawnHeadlessBrowser(browserPath, browserProfileDir, timeoutMs) {
  const child = spawn(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--disable-extensions',
      '--metrics-recording-only',
      '--mute-audio',
      '--remote-debugging-port=0',
      `--user-data-dir=${browserProfileDir}`,
      '--window-size=1280,720',
      'about:blank',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let errBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for headless browser DevTools endpoint: ${errBuf.slice(-2000)}`));
    }, timeoutMs);

    const onExit = (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Headless browser exited early (code=${code}, signal=${signal}): ${errBuf.slice(-2000)}`,
        ),
      );
    };
    child.once('exit', onExit);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      errBuf += chunk;
      const match = errBuf.match(/DevTools listening on (ws:\/\/[^\s\r\n]+)/);
      if (match) {
        clearTimeout(timer);
        child.removeListener('exit', onExit);
        resolve(match[1]);
      }
    });
  });

  return { child, wsUrl };
}

class CdpClient {
  constructor(wsUrl, defaultTimeoutMs = 15_000) {
    this.ws = new WebSocket(wsUrl);
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();

    this.openPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener(
        'error',
        (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || 'connection failed'}`)),
        { once: true },
      );
    });

    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed (${msg.error.code}): ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) {
          for (const handler of set) {
            handler(msg.params, msg.sessionId);
          }
        }
      }
    });

    this.ws.addEventListener('close', () => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP connection closed while awaiting ${entry.method}`));
        this.pending.delete(id);
      }
    });
  }

  async open() {
    await this.openPromise;
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, new Set());
    }
    this.listeners.get(method).add(handler);
    return () => {
      this.listeners.get(method)?.delete(handler);
    };
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = this.defaultTimeoutMs) {
    const id = this.nextId++;
    const payload = sessionId ? { id, sessionId, method, params } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP request timeout (${method}, ${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore already-closed WebSocket
    }
  }
}

class WsRpcClient {
  constructor(url, token, timeoutMs = 15_000) {
    this.ws = new WebSocket(url);
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.pending = new Map();

    this.readyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`WS auth_ok timeout (${timeoutMs}ms)`));
      }, timeoutMs);

      this.ws.addEventListener(
        'open',
        () => {
          this.ws.send(JSON.stringify({ type: 'auth', token: this.token }));
        },
        { once: true },
      );

      this.ws.addEventListener(
        'error',
        (ev) => {
          clearTimeout(timer);
          reject(new Error(`WS RPC error: ${ev.message || 'connection failed'}`));
        },
        { once: true },
      );

      this.ws.addEventListener('message', (ev) => {
        const frame = JSON.parse(String(ev.data));
        if (frame.type === 'auth_ok') {
          clearTimeout(timer);
          resolve(frame);
          return;
        }
        if (frame.type === 'rpc_result' && frame.id && this.pending.has(frame.id)) {
          const entry = this.pending.get(frame.id);
          this.pending.delete(frame.id);
          clearTimeout(entry.timer);
          if (frame.error) {
            entry.reject(new Error(`RPC ${entry.method} failed [${frame.error.code}]: ${frame.error.message}`));
          } else {
            entry.resolve(frame.result);
          }
        }
      });
    });

    this.ws.addEventListener('close', () => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`WS closed while awaiting ${entry.method}`));
        this.pending.delete(id);
      }
    });
  }

  async open() {
    return this.readyPromise;
  }

  rpc(method, params = {}) {
    const id = `verify_rpc_${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.ws.send(JSON.stringify({ type: 'rpc', id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore already-closed WebSocket
    }
  }
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/**
 * Generate a valid RGBA PNG data URI (Capy Cobalt gradient card) without external assets.
 */
function createCobaltPngDataUri(width = 96, height = 64) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowOff + 1 + x * 4;
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3;
      const diag = Math.abs(x * height - y * width) < width * 3;
      if (border) {
        raw[px] = 92;
        raw[px + 1] = 124;
        raw[px + 2] = 250;
      } else if (diag) {
        raw[px] = 240;
        raw[px + 1] = 244;
        raw[px + 2] = 255;
      } else {
        raw[px] = 35 + Math.round((x / width) * 40);
        raw[px + 1] = 65 + Math.round((y / height) * 55);
        raw[px + 2] = 190 + Math.round((x / width) * 45);
      }
      raw[px + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const compressed = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}

function formatRemoteObject(obj) {
  if (!obj) return '';
  if (obj.value !== undefined) return String(obj.value);
  if (obj.description) return obj.description;
  return obj.type || '[object]';
}

function createPageContext({ cdp, sessionId, screenshotDir, endpoint, opts, restartServerWithSeed = null }) {
  const consoleErrors = [];
  const uncaughtExceptions = [];
  const logErrors = [];
  const screenshots = [];
  const state = {
    seededCaptainId: null,
    extraCaptainIds: [],
    seededRichWorkspace: false,
  };

  cdp.on('Runtime.consoleAPICalled', (params, sid) => {
    if (sid !== sessionId || params.type !== 'error') return;
    const text = (params.args ?? []).map(formatRemoteObject).join(' ').trim();
    consoleErrors.push(text || 'console.error (empty)');
  });

  cdp.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid !== sessionId) return;
    const details = params.exceptionDetails ?? {};
    const desc =
      details.exception?.description ||
      details.text ||
      'Uncaught Runtime.exceptionThrown';
    const loc = details.url ? ` at ${details.url}:${details.lineNumber ?? 0}:${details.columnNumber ?? 0}` : '';
    uncaughtExceptions.push(`${desc}${loc}`);
  });

  cdp.on('Log.entryAdded', (params, sid) => {
    if (sid !== sessionId || params.entry?.level !== 'error') return;
    logErrors.push(`${params.entry.source || 'log'}: ${params.entry.text || ''}`);
  });

  const evaluate = async (expression, awaitPromise = true) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise,
        returnByValue: true,
      },
      sessionId,
      opts.timeoutMs,
    );
    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Page evaluation error';
      throw new Error(`Page evaluation failed: ${msg}`);
    }
    return res.result?.value;
  };

  const waitFor = async (expression, { timeoutMs = opts.timeoutMs, intervalMs = 80, label = 'condition' } = {}) => {
    const deadline = Date.now() + timeoutMs;
    let lastValue;
    while (Date.now() < deadline) {
      lastValue = await evaluate(expression);
      if (lastValue) return lastValue;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms); last value: ${JSON.stringify(lastValue)}`);
  };

  const clickSelector = async (selector, label = selector) => {
    await waitFor(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || el.disabled) return false;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.click();
        return true;
      })()`,
      { label: `visible clickable element "${label}"` },
    );
  };

  const pressKey = async (key, code = key, modifiers = 0, windowsVirtualKeyCode = undefined) => {
    const payload = {
      type: 'keyDown',
      key,
      code,
      modifiers,
      ...(windowsVirtualKeyCode !== undefined ? { windowsVirtualKeyCode } : {}),
    };
    await cdp.send('Input.dispatchKeyEvent', payload, sessionId);
    await cdp.send(
      'Input.dispatchKeyEvent',
      {
        ...payload,
        type: 'keyUp',
      },
      sessionId,
    );
  };

  const setInputValue = async (selector, value, label = selector) => {
    await waitFor(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, {
      label: `input "${label}"`,
    });
    const ok = await evaluate(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return el.value === ${JSON.stringify(value)};
      })()`,
    );
    assert.equal(ok, true, `Failed to set value on "${label}"`);
  };

  const clickByText = async (selector, textMatch, label = `${selector}[${textMatch}]`) => {
    await waitFor(
      `(() => {
        const els = Array.from(document.querySelectorAll(${JSON.stringify(selector)}));
        const target = els.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.disabled && (el.textContent || '').includes(${JSON.stringify(textMatch)});
        });
        if (!target) return false;
        target.scrollIntoView({ block: 'center', inline: 'center' });
        target.click();
        return true;
      })()`,
      { label: `clickable "${label}"` },
    );
  };

  const setViewport = async (width, height) => {
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  };

  const captureScreenshot = async (filename, description) => {
    fs.mkdirSync(screenshotDir, { recursive: true });
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const buf = Buffer.from(data, 'base64');
    assert.ok(buf.length > 8, `Captured screenshot "${filename}" is empty`);
    assert.equal(
      buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      true,
      `Captured screenshot "${filename}" lacks valid PNG header`,
    );
    const outPath = path.resolve(screenshotDir, filename);
    fs.writeFileSync(outPath, buf);
    const record = { path: outPath, description, bytes: buf.length };
    screenshots.push(record);
    return record;
  };

  const assertZeroErrors = (contextLabel) => {
    assert.equal(
      consoleErrors.length,
      0,
      `[${contextLabel}] Expected zero console.error calls, got ${consoleErrors.length}: ${consoleErrors.join(' | ')}`,
    );
    assert.equal(
      uncaughtExceptions.length,
      0,
      `[${contextLabel}] Expected zero uncaught Runtime.exceptionThrown, got ${uncaughtExceptions.length}: ${uncaughtExceptions.join(' | ')}`,
    );
  };

  return {
    cdp,
    sessionId,
    screenshotDir,
    get endpoint() {
      return endpoint;
    },
    set endpoint(nextEndpoint) {
      endpoint = nextEndpoint;
    },
    opts,
    state,
    restartServerWithSeed,
    assert,
    consoleErrors,
    uncaughtExceptions,
    logErrors,
    screenshots,
    evaluate,
    waitFor,
    clickSelector,
    clickByText,
    setInputValue,
    pressKey,
    setViewport,
    captureScreenshot,
    assertZeroErrors,
  };
}

async function applyThemeAndVerify(ctx, targetTheme) {
  const expectedText = targetTheme === 'light' ? '浅色' : '深色';

  const currentTheme = await ctx.evaluate('document.documentElement.dataset.theme || ""');
  if (currentTheme !== targetTheme) {
    const inSettings = await ctx.evaluate('Boolean(document.querySelector(".capy-settings-page"))');
    if (inSettings) {
      const hasThemeGrid = await ctx.evaluate('Boolean(document.querySelector(".capy-theme-card"))');
      if (!hasThemeGrid) {
        await ctx.clickByText('.capy-settings-nav-item', '常规与外观', 'navigate to general settings for theme');
        await ctx.waitFor('Boolean(document.querySelector(".capy-theme-card"))', {
          label: 'general settings theme cards visible',
        });
      }
      const cardSelector = targetTheme === 'light' ? '.capy-theme-card:has(.is-light)' : '.capy-theme-card:has(.is-dark)';
      await ctx.clickSelector(cardSelector, `settings theme card ${targetTheme}`);
    } else {
      const wasCollapsed = await ctx.evaluate(
        'Boolean(document.querySelector(".capy-sidebar-slot.is-collapsed"))',
      );
      if (wasCollapsed) {
        await ctx.clickSelector('button[aria-label="展开左侧栏"]', 'expand sidebar to switch theme');
        await ctx.waitFor(
          '!document.querySelector(".capy-sidebar-slot.is-collapsed")',
          { label: 'sidebar expanded before opening user menu' },
        );
      }
      await ctx.clickSelector('button.capy-sidebar-user-btn[aria-label="账户与设置菜单"]', 'open sidebar user menu');
      await ctx.waitFor('Boolean(document.querySelector(".capy-user-menu[role=\\"menu\\"]"))', {
        label: 'sidebar user menu open',
      });
      await ctx.clickByText('.capy-user-menu [role="menuitem"]', '外观', 'open theme submenu');
      await ctx.waitFor(
        `Array.from(document.querySelectorAll(".capy-user-menu [role=\\"menuitem\\"]")).some((el) => (el.textContent || "").includes("跟随系统"))`,
        { label: `theme submenu with light/dark/system items visible (${expectedText})` },
      );
      await ctx.clickByText('.capy-user-menu [role="menuitem"]', expectedText, `select theme ${targetTheme}`);
      await ctx.waitFor('!document.querySelector(".capy-user-menu")', {
        label: 'user menu closed after theme selection',
      });
      if (wasCollapsed) {
        await ctx.clickSelector('button[aria-label="收起左侧栏"]', 'restore collapsed sidebar');
        await ctx.waitFor(
          'Boolean(document.querySelector(".capy-sidebar-slot.is-collapsed"))',
          { label: 'sidebar collapsed restored after theme toggle' },
        );
      }
    }
  }

  await ctx.waitFor(
    `document.documentElement.dataset.theme === ${JSON.stringify(targetTheme)}`,
    { label: `data-theme="${targetTheme}"` },
  );
  await ctx.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

  const styleInfo = await ctx.evaluate(
    `(() => {
      const docStyle = getComputedStyle(document.documentElement);
      const bodyStyle = getComputedStyle(document.body);
      return {
        dataTheme: document.documentElement.dataset.theme || '',
        colorScheme: docStyle.colorScheme || '',
        canvasBgVar: docStyle.getPropertyValue('--canvas-bg').trim(),
        bodyBg: bodyStyle.backgroundColor,
        bodyFg: bodyStyle.color,
      };
    })()`,
  );

  ctx.assert.equal(styleInfo.dataTheme, targetTheme);
  ctx.assert.ok(
    styleInfo.colorScheme.includes(targetTheme),
    `Expected color-scheme to include "${targetTheme}", got "${styleInfo.colorScheme}"`,
  );
  return styleInfo;
}

async function ensureRichWorkspaceSeeded(ctx) {
  if (ctx.state.seededRichWorkspace) return;
  assert.ok(
    typeof ctx.restartServerWithSeed === 'function',
    'Full workspace fixture seeding requires local server ownership (omit --url)',
  );

  // Create 2 additional captains + 1 task via real WS RPC
  const ws = new WsRpcClient(`ws://127.0.0.1:${ctx.endpoint.port}/ws`, ctx.endpoint.token, ctx.opts.timeoutMs);
  await ws.open();
  try {
    let cap1Id = ctx.state.seededCaptainId;
    if (!cap1Id) {
      const cap1Res = await ws.rpc('captain.create', {
        alias: '核心架构师',
        avatar: 'preset:rocket',
        accentColor: '#3b5bdb',
        pinned: true,
        groupTag: '核心引擎',
      });
      cap1Id = cap1Res.captain.jamId;
      ctx.state.seededCaptainId = cap1Id;
    }
    const cap2Res = await ws.rpc('captain.create', {
      alias: '前端渲染官',
      avatar: 'preset:spark',
      accentColor: '#7950f2',
      groupTag: '前端',
    });
    const cap3Res = await ws.rpc('captain.create', {
      alias: '代码审查员',
      avatar: 'emoji:🛡️',
      accentColor: '#22a04b',
      pinned: true,
      groupTag: '审查',
    });
    ctx.state.extraCaptainIds = [cap2Res.captain.jamId, cap3Res.captain.jamId];

    await ws.rpc('task.create', {
      captainId: cap1Id,
      title: 'Wave 4 全栈交互与渲染验收',
      description: '验证 OpenUI / Mermaid / KaTeX / PrismLight / Artifacts',
      status: 'in_progress',
      priority: 'high',
    });
  } finally {
    ws.close();
  }

  const pngDataUri = createCobaltPngDataUri(120, 72);
  const openUiBlock = [
    'root = Card([hdr, tags, tbl, btns])',
    'hdr = CardHeader("Wave 4 舰队验收看板", "OpenUI 真实交互组件 · 离线多 Chunk 渲染")',
    'tags = TagBlock(["OpenUI", "Mermaid", "KaTeX", "PrismLight"], "sm")',
    'tbl = Table([Col("模块", ["AvatarStudio", "SidebarViews", "GenUI Engine"], "string"), Col("状态", ["已就绪", "已就绪", "已就绪"], "string")])',
    'btns = Buttons([Button("注入下一步验证", @ToAssistant("继续执行下一项验证"), "primary", "normal", "small")], "row")',
  ].join('\n');

  const mermaidDiagram = [
    'flowchart LR',
    '  A["Captain 船长"] --> B["OpenUI 卡片"]',
    '  A --> C["Mermaid SVG"]',
    '  B --> D["Artifacts 产物中心"]',
    '  C --> D',
  ].join('\n');

  const tsSnippet = [
    'export interface FleetVerificationSpec {',
    '  readonly suite: "smoke" | "full";',
    '  readonly viewports: Array<[number, number]>;',
    '}',
    'export function summarizeSuite(spec: FleetVerificationSpec): string {',
    '  return `${spec.suite}:${spec.viewports.length}`;',
    '}',
  ].join('\n');

  const richMarkdown = [
    '## Wave 4 富媒体与生成式 UI 验收',
    '',
    `内联公式验证：$E = mc^2$，以及块级积分公式：`,
    '',
    '$$\\int_{0}^{\\infty} e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
    '',
    '```openui',
    openUiBlock,
    '```',
    '',
    '```mermaid',
    mermaidDiagram,
    '```',
    '',
    '```typescript',
    tsSnippet,
    '```',
    '',
    `![舰队架构预览图](${pngDataUri})`,
  ].join('\n');

  await ctx.restartServerWithSeed(async (dataDir) => {
    const statePath = path.join(dataDir, 'state.json');
    const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const cap1Id = ctx.state.seededCaptainId;
    const capMeta = st.captains.find((c) => c.jamId === cap1Id);
    const capJam = st.jams.find((j) => j.id === cap1Id);
    assert.ok(capMeta && capJam, `Seeded captain ${cap1Id} missing in state.json`);

    const now = new Date().toISOString();
    const crew1Id = 'crew_wave4_verify_01';
    const crew2Id = 'crew_wave4_verify_02';
    st.crewSeq = Math.max(st.crewSeq || 0, 2);
    st.jams.push(
      {
        id: crew1Id,
        code: 'CREW-1',
        role: 'crew',
        captainId: cap1Id,
        title: 'OpenUI 与 Mermaid 联调船员',
        titleSource: 'manual',
        workspacePath: capJam.workspacePath,
        additionalDirs: [],
        model: capJam.model || 'gemini-4-hydrogen-high',
        acpThoughtLevel: 'high',
        acpMode: 'auto',
        crewRole: 'coder',
        crewTier: 'standard',
        availableCommands: [],
        configOptions: [],
        status: 'idle',
        unread: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: crew2Id,
        code: 'CREW-2',
        role: 'crew',
        captainId: cap1Id,
        title: 'KaTeX 与 PrismLight 验证船员',
        titleSource: 'manual',
        workspacePath: capJam.workspacePath,
        additionalDirs: [],
        model: capJam.model || 'gemini-4-hydrogen-high',
        acpThoughtLevel: 'high',
        acpMode: 'auto',
        crewRole: 'reviewer',
        crewTier: 'complex',
        availableCommands: [],
        configOptions: [],
        status: 'idle',
        unread: true,
        createdAt: now,
        updatedAt: now,
      },
    );
    capMeta.crewIds = [...(capMeta.crewIds || []), crew1Id, crew2Id];

    const sessionsDir = path.join(dataDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    let nextSeq = (st.latestSeq || 0) + 1;
    const events = [
      {
        seq: nextSeq++,
        id: 'evt_wave4_user_01',
        jamId: cap1Id,
        ts: now,
        type: 'user',
        payload: {
          text: '请渲染 OpenUI 交互卡片、Mermaid 图表、KaTeX 公式、TypeScript 高亮与架构预览图。',
        },
      },
      {
        seq: nextSeq++,
        id: 'evt_wave4_asst_01',
        jamId: cap1Id,
        ts: now,
        type: 'assistant',
        payload: {
          turnId: 'turn_wave4_01',
          model: 'gemini-4-neon-high',
          durationMs: 1240,
          blocks: [{ type: 'text', text: richMarkdown }],
        },
      },
    ];
    fs.writeFileSync(
      path.join(sessionsDir, `${cap1Id}.jsonl`),
      events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );
    const cap2Id = ctx.state.extraCaptainIds[0];
    const cap2SessionsFile = path.join(sessionsDir, `${cap2Id}.jsonl`);
    const cap2Events = [];
    for (let i = 1; i <= 6; i += 1) {
      cap2Events.push({
        seq: nextSeq++,
        id: `evt_minimap_u_${i}`,
        jamId: cap2Id,
        ts: now,
        type: 'message',
        payload: {
          actor: { type: 'user', label: '你' },
          text: `验证 Minimap 与排版密度第 ${i} 轮提问`,
        },
      });
      cap2Events.push({
        seq: nextSeq++,
        id: `evt_minimap_a_${i}`,
        jamId: cap2Id,
        ts: now,
        type: 'assistant',
        payload: {
          turnId: `turn_minimap_${i}`,
          model: 'gemini-4-neon-high',
          durationMs: 420 + i * 35,
          blocks: [
            {
              type: 'text',
              text: [
                `第 ${i} 轮分析摘要：核对 \`src/ui/styles.css\` 与 [README.md](file:///C:/AI/agy-captain/README.md) 的中性行内文件引用。`,
                '',
                `- 条目 ${i}.1：验证列表紧凑行距与行内 \`code\` 高度一致性。`,
                `- 条目 ${i}.2：验证长会话右侧空白与悬停微缩刻度表现。`,
              ].join('\n'),
            },
          ],
        },
      });
    }
    fs.writeFileSync(
      cap2SessionsFile,
      cap2Events.map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf8',
    );

    st.latestSeq = nextSeq - 1;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2), 'utf8');
  });

  await ctx.cdp.send('Page.navigate', { url: ctx.endpoint.url }, ctx.sessionId);
  await ctx.waitFor(
    `Boolean(document.querySelector('.capy-captain-row') && document.body.textContent.includes('核心架构师'))`,
    { label: 'seeded captains hydrated after server restart' },
  );
  await ctx.clickByText('.capy-captain-row', '核心架构师', 'select seeded captain 核心架构师');
  await ctx.waitFor('Boolean(document.querySelector(".capy-pane-tab"))', {
    label: 'active captain workspace tab',
  });
  ctx.state.seededRichWorkspace = true;
}

/**
 * Modular scenario registry.
 * Both `smoke` and `full` suites execute real interactive assertions against the live headless server.
 */
export const SCENARIOS = [
  {
    id: 'boot-and-hydration',
    title: 'Initial page load, shell hydration & zero runtime errors',
    suites: ['smoke', 'full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      await ctx.cdp.send('Page.navigate', { url: ctx.endpoint.url }, ctx.sessionId);

      const hydrated = await ctx.waitFor(
        `(() => {
          const root = document.getElementById('root');
          const shell = document.querySelector('.app-shell');
          const sidebar = document.querySelector('.capy-sidebar');
          const sidebarFooter = document.querySelector('footer.capy-sidebar-footer');
          const userBtn = document.querySelector('button.capy-sidebar-user-btn[aria-label="账户与设置菜单"]');
          const navBtns = document.querySelectorAll('nav.capy-sidebar-nav .capy-sidebar-nav-btn');
          const winTab = document.querySelector('.capy-win-tab:not(.is-pinned)');
          if (!root || root.innerHTML.length === 0 || !shell || !sidebar || !sidebarFooter || !userBtn || !winTab) return null;
          let hasBackdropFilter = false;
          for (const el of document.querySelectorAll('*')) {
            const cs = getComputedStyle(el);
            const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
            if (bf && bf !== 'none') {
              hasBackdropFilter = true;
              break;
            }
          }
          return {
            title: document.title,
            dataTheme: document.documentElement.dataset.theme || '',
            shellRect: shell.getBoundingClientRect().toJSON(),
            sidebarRect: sidebar.getBoundingClientRect().toJSON(),
            sidebarFooterHeight: Math.round(sidebarFooter.getBoundingClientRect().height),
            sidebarNavCount: navBtns.length,
            dockBadgeCount: document.querySelectorAll('.capy-dock-badge').length,
            winTabWidth: Math.round(winTab.getBoundingClientRect().width),
            winTabCount: document.querySelectorAll('.capy-win-tab').length,
            hasBackdropFilter,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
          };
        })()`,
        { label: 'hydrated application shell' },
      );

      ctx.assert.ok(hydrated.dataTheme === 'light' || hydrated.dataTheme === 'dark', 'Initial data-theme must resolve to light or dark');
      ctx.assert.ok(hydrated.shellRect.width > 0 && hydrated.shellRect.height > 0, 'App shell must have positive dimensions');
      ctx.assert.ok(hydrated.sidebarRect.width > 0 && hydrated.sidebarRect.height > 0, 'Sidebar must render visibly at 1280x720');
      ctx.assert.equal(hydrated.sidebarFooterHeight, 49, `Expected 49px sidebar footer, got ${hydrated.sidebarFooterHeight}px`);
      ctx.assert.equal(hydrated.sidebarNavCount, 6, `Expected 6 sidebar footer nav icons, got ${hydrated.sidebarNavCount}`);
      ctx.assert.equal(hydrated.dockBadgeCount, 0, 'Legacy .capy-dock-badge must be deleted');
      ctx.assert.ok(hydrated.winTabWidth >= 220 && hydrated.winTabWidth <= 228, `Expected single 224px window tab on boot, got ${hydrated.winTabWidth}px (count=${hydrated.winTabCount})`);
      ctx.assert.equal(hydrated.hasBackdropFilter, false, 'Expected zero backdrop-filter on hydrated shell');
      ctx.assert.ok(hydrated.overflowX <= 1, `Unexpected horizontal overflow at 1280x720: ${hydrated.overflowX}px`);
      ctx.assertZeroErrors('boot-and-hydration');
      return hydrated;
    },
  },
  {
    id: 'theme-toggle-and-render',
    title: 'Light & dark theme toggle, data-theme mutation & contrast verification',
    suites: ['smoke', 'full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      const lightInfo = await applyThemeAndVerify(ctx, 'light');
      await ctx.captureScreenshot('smoke-light-1280x720.png', '基线浅色主题 1280×720');

      const darkInfo = await applyThemeAndVerify(ctx, 'dark');
      await ctx.captureScreenshot('smoke-dark-1280x720.png', '基线深色主题 1280×720');

      ctx.assert.notEqual(
        lightInfo.bodyBg,
        darkInfo.bodyBg,
        `Body background must differ between light (${lightInfo.bodyBg}) and dark (${darkInfo.bodyBg}) themes`,
      );
      ctx.assertZeroErrors('theme-toggle-and-render');
      return { light: lightInfo, dark: darkInfo };
    },
  },
  {
    id: 'viewport-baseline-1920x1080',
    title: '1920x1080 widescreen layout check & baseline screenshot',
    suites: ['smoke', 'full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1920, 1080);
      const layout = await ctx.evaluate(
        `(() => {
          const shell = document.querySelector('.app-shell');
          const main = document.querySelector('.capy-workspace-stage');
          const sidebar = document.querySelector('.capy-sidebar');
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            overflowX: document.documentElement.scrollWidth - window.innerWidth,
            shellWidth: shell ? shell.getBoundingClientRect().width : 0,
            mainWidth: main ? main.getBoundingClientRect().width : 0,
            sidebarWidth: sidebar ? sidebar.getBoundingClientRect().width : 0,
          };
        })()`,
      );

      ctx.assert.equal(layout.innerWidth, 1920);
      ctx.assert.equal(layout.innerHeight, 1080);
      ctx.assert.ok(layout.overflowX <= 1, `Unexpected horizontal overflow at 1920x1080: ${layout.overflowX}px`);
      ctx.assert.ok(layout.mainWidth > 400 && layout.sidebarWidth > 160, 'Main workspace and sidebar must fit 1920x1080');
      await ctx.captureScreenshot('smoke-dark-1920x1080.png', '基线深色主题 1920×1080');
      ctx.assertZeroErrors('viewport-baseline-1920x1080');
      return layout;
    },
  },
  {
    id: 'settings-and-command-palette',
    title: 'Settings CSS parity (22px/14px/-mx-4/28px/white toggle thumb), search filter & Command Palette footer',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickSelector('button.capy-sidebar-user-btn[aria-label="账户与设置菜单"]', 'open user menu for settings');
      await ctx.waitFor('Boolean(document.querySelector(".capy-user-menu[role=\\"menu\\"]"))', {
        label: 'user menu open for settings navigation',
      });
      await ctx.evaluate(`(() => {
        const items = Array.from(document.querySelectorAll('.capy-user-menu [role="menuitem"]'));
        const target = items.find((el) => (el.textContent || '').trim().startsWith('设置'));
        if (!target) throw new Error('Settings item not found in .capy-user-menu');
        target.click();
      })()`);
      await ctx.waitFor('Boolean(document.querySelector(".capy-theme-grid"))', {
        label: 'settings theme grid',
      });

      const settingsLayout = await ctx.evaluate(`(() => {
        const title = document.querySelector('h1.capy-settings-title');
        const groupTitle = document.querySelector('h2.capy-settings-group-title');
        const bleed = document.querySelector('.capy-settings-group-bleed');
        const input = document.querySelector('.capy-settings-page .field-input');
        const pickBtn = document.querySelector('.capy-settings-page .btn-pick-folder');
        const searchWrap = document.querySelector('.settings-sidebar-search-wrap');
        const page = document.querySelector('.capy-settings-page');
        const themeCards = Array.from(document.querySelectorAll('.capy-settings-group .capy-theme-card'));
        const titleCs = title ? getComputedStyle(title) : null;
        const groupCs = groupTitle ? getComputedStyle(groupTitle) : null;
        const bleedCs = bleed ? getComputedStyle(bleed) : null;
        const panelBg = page ? getComputedStyle(page).backgroundColor : '';
        const themeCardBgs = themeCards.map((el) => getComputedStyle(el).backgroundColor);
        return {
          titleFontSize: titleCs?.fontSize || '',
          groupTitleFontSize: groupCs?.fontSize || '',
          bleedMarginLeft: bleedCs?.marginLeft || '',
          bleedMarginRight: bleedCs?.marginRight || '',
          controlHeight: input ? Math.round(input.getBoundingClientRect().height) : 0,
          pickBtnHeight: pickBtn ? Math.round(pickBtn.getBoundingClientRect().height) : 0,
          searchWrapHeight: searchWrap ? Math.round(searchWrap.getBoundingClientRect().height) : 0,
          panelBg,
          themeCardBgs,
          nestedPanelCount: themeCardBgs.filter((bg) => bg === panelBg && bg !== 'rgba(0, 0, 0, 0)').length,
        };
      })()`);
      ctx.assert.equal(settingsLayout.titleFontSize, '22px', `Expected Settings h1 22px, got ${settingsLayout.titleFontSize}`);
      ctx.assert.equal(settingsLayout.groupTitleFontSize, '14px', `Expected Settings h2 14px, got ${settingsLayout.groupTitleFontSize}`);
      ctx.assert.equal(settingsLayout.bleedMarginLeft, '-16px', `Expected .capy-settings-group-bleed -16px margin, got ${settingsLayout.bleedMarginLeft}`);
      ctx.assert.equal(settingsLayout.controlHeight, 28, `Expected 28px .field-input height in Settings, got ${settingsLayout.controlHeight}px`);
      ctx.assert.equal(settingsLayout.pickBtnHeight, 28, `Expected 28px .btn-pick-folder height in Settings, got ${settingsLayout.pickBtnHeight}px`);
      ctx.assert.equal(settingsLayout.searchWrapHeight, 28, `Expected 28px .settings-sidebar-search-wrap height, got ${settingsLayout.searchWrapHeight}px`);
      ctx.assert.equal(settingsLayout.nestedPanelCount, 0, `Settings .capy-theme-card must not nest gray var(--panel) inside white var(--card): ${JSON.stringify(settingsLayout.themeCardBgs)}`);

      await ctx.setInputValue('.capy-settings-search-input', '外观', 'settings search input');
      await ctx.waitFor('Boolean(document.querySelector(".capy-settings-search-results"))', {
        label: 'settings search results',
      });
      await ctx.setInputValue('.capy-settings-search-input', '', 'clear settings search');

      // Switch to dark theme and verify Settings toggle switch thumb renders crisp white in dark mode
      await applyThemeAndVerify(ctx, 'dark');
      await ctx.clickByText('.capy-settings-nav-item', '工程工作流', 'switch to workflow section with toggle switches');
      const darkToggleThumb = await ctx.waitFor(
        `(() => {
          const toggle = document.querySelector('.capy-settings-page input.toggle-switch');
          if (!toggle) return null;
          const afterCs = getComputedStyle(toggle, '::after');
          const canvas = document.createElement('canvas');
          canvas.width = 1;
          canvas.height = 1;
          const probe = canvas.getContext('2d');
          let rgb = null;
          if (probe) {
            probe.clearRect(0, 0, 1, 1);
            probe.fillStyle = afterCs.backgroundColor;
            probe.fillRect(0, 0, 1, 1);
            const px = probe.getImageData(0, 0, 1, 1).data;
            rgb = [px[0], px[1], px[2]];
          }
          return { rawBg: afterCs.backgroundColor, rgb, height: Math.round(toggle.getBoundingClientRect().height) };
        })()`,
        { label: 'dark mode settings toggle switch thumb' },
      );
      ctx.assert.ok(
        darkToggleThumb.rgb &&
          Math.min(...darkToggleThumb.rgb) >= 245 &&
          Math.max(...darkToggleThumb.rgb) - Math.min(...darkToggleThumb.rgb) <= 4,
        `Expected white toggle thumb in dark mode Settings, got ${darkToggleThumb.rawBg} -> ${JSON.stringify(darkToggleThumb.rgb)}`,
      );
      ctx.assert.equal(darkToggleThumb.height, 16, `Expected 16px toggle-switch height, got ${darkToggleThumb.height}px`);
      await ctx.captureScreenshot('full-settings-dark-1280x720.png', '深色设置页 22px 标题与纯白开关滑块 1280×720');
      await applyThemeAndVerify(ctx, 'light');

      await ctx.clickSelector('.settings-sidebar-back-btn', 'exit single-layer settings via back button');
      await ctx.waitFor('Boolean(document.querySelector("footer.capy-sidebar-footer"))', {
        label: 'main sidebar footer restored after exiting settings',
      });

      await ctx.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
      await ctx.pressKey('k', 'KeyK', 2, 75);
      const cmdMetrics = await ctx.waitFor(
        `(() => {
          const dlg = document.querySelector('.cmd-palette[role="dialog"]');
          if (!dlg) return null;
          const foot = dlg.querySelector('.cmd-palette-foot');
          const items = Array.from(dlg.querySelectorAll('.cmd-palette-item')).map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim());
          const newSessionItem = items.find((t) => t.includes('新建独立会话')) || '';
          const newCaptainItem = items.find((t) => t.includes('新建船长')) || '';
          return {
            hasFoot: Boolean(foot),
            footBg: foot ? getComputedStyle(foot).backgroundColor : '',
            legacyTabsCount: dlg.querySelectorAll('.cmd-palette-tabs').length,
            newSessionItem,
            newCaptainItem,
          };
        })()`,
        { label: 'command palette dialog with transparent footer and consistent shortcut hints' },
      );
      ctx.assert.equal(cmdMetrics.hasFoot, true, 'Expected .cmd-palette-foot keyboard hint footer');
      ctx.assert.equal(cmdMetrics.footBg, 'rgba(0, 0, 0, 0)', `Expected transparent .cmd-palette-foot background, got ${cmdMetrics.footBg}`);
      ctx.assert.equal(cmdMetrics.legacyTabsCount, 0, 'Legacy .cmd-palette-tabs filter bar must be removed');
      ctx.assert.ok(
        cmdMetrics.newSessionItem.includes('Shift+O') || cmdMetrics.newSessionItem.includes('⇧O'),
        `Expected 新建独立会话 shortcut to match Shift+O / ⇧O, got "${cmdMetrics.newSessionItem}"`,
      );
      ctx.assert.ok(
        cmdMetrics.newCaptainItem.includes('Alt+N') || cmdMetrics.newCaptainItem.includes('⌥') && cmdMetrics.newCaptainItem.includes('N'),
        `Expected 新建船长 shortcut to match Alt+N / ⌥⌘N, got "${cmdMetrics.newCaptainItem}"`,
      );
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".cmd-palette[role=\\"dialog\\"]")', {
        label: 'command palette dialog closed',
      });
      ctx.assertZeroErrors('settings-and-command-palette');
      return { settingsLayout, darkToggleThumb, cmdMetrics };
    },
  },
  {
    id: 'avatar-workshop',
    title: 'Avatar Workshop 4 modes (Preset/Emoji/Initial/Custom Canvas Crop -> /api/avatars) & EditCaptainModal',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickSelector('button[aria-label="新建船长"]', 'open new captain modal');
      await ctx.waitFor('Boolean(document.querySelector(".avatar-studio-tabs"))', {
        label: 'AvatarStudio tabs inside NewCaptainModal',
      });

      // Mode 1: Preset icon + accent color
      await ctx.clickSelector('.avatar-preset-tile[title="跃迁推进"]', 'preset rocket icon');
      await ctx.clickSelector('.avatar-swatch-btn', 'preset accent swatch');
      const presetKind = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .avatar-preview-kind-label")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(presetKind.includes('舰队图标'), `Expected preset label, got "${presetKind}"`);

      // Mode 2: Emoji badge
      await ctx.clickByText('.avatar-studio-tabs [role="tab"]', 'Emoji', 'AvatarStudio Emoji tab');
      await ctx.clickSelector('.avatar-emoji-btn', 'select emoji tile');
      const emojiKind = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .avatar-preview-kind-label")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(emojiKind.includes('Emoji'), `Expected Emoji label, got "${emojiKind}"`);

      // Mode 3: Initials text badge
      await ctx.clickByText('.avatar-studio-tabs [role="tab"]', '文字', 'AvatarStudio Initials tab');
      await ctx.setInputValue('.avatar-inline-input-row input.field-input', '架构', 'custom initials input');
      const initialKind = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .avatar-preview-kind-label")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(initialKind.includes('文字'), `Expected Initials label, got "${initialKind}"`);

      // Mode 4: Custom image Canvas cropper -> desktop.saveAvatar -> /api/avatars/<hash>.<ext>
      await ctx.clickByText('.avatar-studio-tabs [role="tab"]', '自定义图片', 'AvatarStudio Image tab');
      await ctx.waitFor('Boolean(document.querySelector(".avatar-tab-panel input[type=\\"file\\"]"))', {
        label: 'avatar hidden file input',
      });

      const uploadGeneratedPng = async (colorA, colorB, filename) => {
        const ok = await ctx.evaluate(`(async () => {
          const canvas = document.createElement('canvas');
          canvas.width = 160;
          canvas.height = 160;
          const g = canvas.getContext('2d');
          const grad = g.createLinearGradient(0, 0, 160, 160);
          grad.addColorStop(0, ${JSON.stringify(colorA)});
          grad.addColorStop(1, ${JSON.stringify(colorB)});
          g.fillStyle = grad;
          g.fillRect(0, 0, 160, 160);
          g.fillStyle = '#ffffff';
          g.beginPath();
          g.arc(80, 80, 42, 0, Math.PI * 2);
          g.fill();
          const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
          const file = new File([blob], ${JSON.stringify(filename)}, { type: 'image/png' });
          const input = document.querySelector('.avatar-tab-panel input[type="file"]');
          if (!input) return false;
          const dt = new DataTransfer();
          dt.items.add(file);
          input.files = dt.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        })()`);
        ctx.assert.equal(ok, true, `uploadGeneratedPng(${filename}) should trigger file input`);
      };

      await uploadGeneratedPng('#3b5bdb', '#5c7cfa', 'captain-avatar-1.png');

      await ctx.waitFor(
        'Boolean(document.querySelector(".avatar-cropper-shell .avatar-crop-canvas") && document.querySelector(".avatar-crop-live-thumb"))',
        { label: 'AvatarStudio Canvas cropper stage' },
      );
      const pendingBadge = await ctx.evaluate(
        'document.querySelector(".avatar-preview-kind .avatar-preview-kind-label")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(
        pendingBadge.includes('待保存'),
        `Expected pending crop label, got "${pendingBadge}"`,
      );
      await ctx.setInputValue('.avatar-zoom-row input[type="range"]', '1.35', 'crop zoom slider');
      await ctx.captureScreenshot('full-avatar-studio-cropper-1280x720.png', '头像工坊 Canvas 裁切预览 1280×720');

      await ctx.clickByText('.avatar-crop-actions button.primary', '应用裁切', 'apply crop and save avatar');
      const firstPreviewSrc = await ctx.waitFor(
        `(() => {
          const hint = document.querySelector(".avatar-saved-hint");
          const img = document.querySelector('.avatar-preview-strip img[src*="/api/avatars/"]');
          return hint && img ? img.getAttribute('src') : null;
        })()`,
        { label: 'saved custom /api/avatars image preview' },
      );

      // Upload a second distinct image and submit NewCaptainModal directly WITHOUT clicking "应用裁切"
      await uploadGeneratedPng('#059669', '#10b981', 'captain-avatar-2.png');
      await ctx.waitFor(
        'Boolean(document.querySelector(".avatar-cropper-shell .avatar-crop-canvas"))',
        { label: 'second image entered cropper stage' },
      );
      await ctx.setInputValue('.modal-card input[placeholder*="架构总管"]', '核心架构师', 'captain alias input');
      await ctx.clickByText('.modal-footer button[type="submit"]', '创建船长', 'submit new captain');
      await ctx.waitFor('!document.querySelector(".modal-card")', { label: 'NewCaptainModal closed' });

      const avatarLoaded = await ctx.waitFor(
        `(() => {
          const imgs = Array.from(document.querySelectorAll('img[src*="/api/avatars/"]'));
          const loaded = imgs.filter((img) => img.complete && img.naturalWidth > 0);
          return loaded.length > 0 ? { count: loaded.length, src: loaded[0].getAttribute('src') } : null;
        })()`,
        { label: 'custom avatar <img> loaded from /api/avatars/' },
      );

      let createdAvatar = '';
      if (ctx.endpoint.token) {
        const ws = new WsRpcClient(`ws://127.0.0.1:${ctx.endpoint.port}/ws`, ctx.endpoint.token, ctx.opts.timeoutMs);
        await ws.open();
        try {
          const snap = await ws.rpc('state.snapshot', {});
          const created = (snap.captains || []).find((c) => c.alias === '核心架构师');
          ctx.assert.ok(created, 'Expected created captain 核心架构师 in snapshot');
          ctx.state.seededCaptainId = created.jamId;
          createdAvatar = created.avatar;
          ctx.assert.ok(
            createdAvatar.startsWith('asset:'),
            `Expected direct-submit created avatar to be asset:, got "${createdAvatar}"`,
          );
          const createdFilename = createdAvatar.slice('asset:'.length);
          ctx.assert.ok(
            !firstPreviewSrc.includes(createdFilename),
            `Expected direct submit to commit second crop instead of first preview (${firstPreviewSrc})`,
          );
        } finally {
          ws.close();
        }
      }

      // Open EditCaptainModal via top captain tab avatar and verify switching from preset -> custom image -> direct save
      await ctx.clickSelector('.capy-pane-tab-avatar[role="button"]', 'open EditCaptainModal');
      await ctx.waitFor('Boolean(document.querySelector(".edit-captain-modal-card[role=\\"dialog\\"]"))', {
        label: 'EditCaptainModal dialog open',
      });
      await ctx.clickByText('.edit-captain-modal-card .avatar-studio-tabs [role="tab"]', '图标预设', 'switch to preset tab in EditCaptainModal');
      await ctx.clickSelector('.edit-captain-modal-card .avatar-preset-tile[title="深空观测"]', 'select telescope preset');
      await ctx.clickByText('.edit-captain-modal-card .avatar-studio-tabs [role="tab"]', '自定义图片', 'switch to image tab in EditCaptainModal');
      await uploadGeneratedPng('#e11d48', '#f97316', 'captain-avatar-3.png');
      await ctx.waitFor(
        'Boolean(document.querySelector(".edit-captain-modal-card .avatar-cropper-shell .avatar-crop-canvas"))',
        { label: 'EditCaptainModal Canvas cropper stage' },
      );
      const editPendingBadge = await ctx.evaluate(
        'document.querySelector(".edit-captain-modal-card .avatar-preview-kind .avatar-preview-kind-label")?.textContent?.trim() || ""',
      );
      ctx.assert.ok(
        editPendingBadge.includes('待保存'),
        `Expected pending label in EditCaptainModal, got "${editPendingBadge}"`,
      );
      const editModalKbdCount = await ctx.evaluate(
        'document.querySelectorAll(".edit-captain-modal-card .modal-footer .capy-modal-kbd-hints .capy-kbd").length',
      );
      ctx.assert.ok(editModalKbdCount >= 2, `Expected >=2 Capy modal kbd hints in EditCaptainModal, got ${editModalKbdCount}`);
      await ctx.captureScreenshot('full-edit-captain-modal-1280x720.png', '编辑船长弹窗与头像预览 1280×720');
      // Submit directly WITHOUT clicking "应用裁切"
      await ctx.clickByText('.edit-captain-modal-card button[type="submit"]', '保存修改', 'save EditCaptainModal');
      await ctx.waitFor('!document.querySelector(".edit-captain-modal-card")', {
        label: 'EditCaptainModal closed after save',
      });

      let editedAvatar = '';
      if (ctx.endpoint.token) {
        const ws = new WsRpcClient(`ws://127.0.0.1:${ctx.endpoint.port}/ws`, ctx.endpoint.token, ctx.opts.timeoutMs);
        await ws.open();
        try {
          const snap = await ws.rpc('state.snapshot', {});
          const updatedCap = (snap.captains || []).find((c) => c.alias === '核心架构师');
          ctx.assert.ok(updatedCap, 'Expected updated captain 核心架构师 in snapshot');
          editedAvatar = updatedCap.avatar;
          ctx.assert.ok(
            editedAvatar.startsWith('asset:'),
            `Expected EditCaptainModal direct-save avatar to be asset:, got "${editedAvatar}"`,
          );
          ctx.assert.notEqual(editedAvatar, 'telescope', 'EditCaptainModal must not persist stale telescope preset');
          if (createdAvatar) {
            ctx.assert.notEqual(
              editedAvatar,
              createdAvatar,
              'EditCaptainModal direct save must persist newly cropped asset instead of previous asset',
            );
          }
          const editedFilename = editedAvatar.slice('asset:'.length);
          await ctx.waitFor(
            `(() => {
              const imgs = Array.from(document.querySelectorAll('img[src*="/api/avatars/"]'));
              return imgs.some((img) => (img.getAttribute('src') || '').includes(${JSON.stringify(editedFilename)}) && img.complete && img.naturalWidth > 0);
            })()`,
            { label: `edited avatar <img> loaded (${editedFilename})` },
          );
        } finally {
          ws.close();
        }
      }

      ctx.assertZeroErrors('avatar-workshop');
      return { avatarLoaded, createdAvatar, editedAvatar };
    },
  },
  {
    id: 'sidebar-views-and-sort',
    title: 'Capy Sidebar list/footer, 224px user menu, 240px options menu, 720px NewThread modal & CSS slide collapse',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      // 1. Assert legacy sidebar grid/badge/dock controls are deleted, shortcuts consistent, and Capy footer nav exact
      const baseSidebar = await ctx.evaluate(`(() => {
        const footer = document.querySelector('footer.capy-sidebar-footer');
        const navBtns = document.querySelectorAll('nav.capy-sidebar-nav .capy-sidebar-nav-btn');
        const newCapBtn = document.querySelector('button[aria-label="新建船长"]');
        const newSessBtn = document.querySelector('button[aria-label="新建独立会话"]');
        return {
          legacyGridCards: document.querySelectorAll('.sidebar-captain-card, .sidebar-grid-crew-panel').length,
          legacyDockBadge: document.querySelectorAll('.capy-dock-badge').length,
          legacyRowMoreBtn: document.querySelectorAll('.row-more-btn').length,
          captainRows: document.querySelectorAll('.capy-captain-row').length,
          footerHeight: footer ? Math.round(footer.getBoundingClientRect().height) : 0,
          navBtnCount: navBtns.length,
          newCapTitle: newCapBtn?.getAttribute('title') || '',
          newSessTitle: newSessBtn?.getAttribute('title') || '',
        };
      })()`);
      ctx.assert.equal(baseSidebar.legacyGridCards, 0, 'Legacy sidebar grid cards must be deleted');
      ctx.assert.equal(baseSidebar.legacyDockBadge, 0, 'Legacy .capy-dock-badge must be deleted');
      ctx.assert.equal(baseSidebar.legacyRowMoreBtn, 0, 'Legacy .row-more-btn must be deleted');
      ctx.assert.ok(baseSidebar.captainRows >= 3, `Expected >=3 captain rows, got ${baseSidebar.captainRows}`);
      ctx.assert.equal(baseSidebar.footerHeight, 49, `Expected 49px sidebar footer, got ${baseSidebar.footerHeight}px`);
      ctx.assert.equal(baseSidebar.navBtnCount, 6, `Expected 6 footer nav icons, got ${baseSidebar.navBtnCount}`);
      ctx.assert.ok(baseSidebar.newCapTitle.includes('Alt+N') || baseSidebar.newCapTitle.includes('⌥⌘N'), `Expected 新建船长 title shortcut Alt+N / ⌥⌘N, got "${baseSidebar.newCapTitle}"`);
      ctx.assert.ok(baseSidebar.newSessTitle.includes('Shift+O') || baseSidebar.newSessTitle.includes('⌘⇧O'), `Expected 新建独立会话 title shortcut Shift+O / ⌘⇧O, got "${baseSidebar.newSessTitle}"`);

      // 2. Capy 224px Footer User Menu
      await ctx.clickSelector('button.capy-sidebar-user-btn[aria-label="账户与设置菜单"]', 'open 224px user menu');
      const userMenuMetrics = await ctx.waitFor(
        `(() => {
          const menu = document.querySelector('.capy-user-menu[role="menu"]');
          if (!menu) return null;
          const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => (el.textContent || '').trim());
          const settingsShortcut = Array.from(menu.querySelectorAll('[role="menuitem"]'))
            .find((el) => (el.textContent || '').trim().startsWith('设置'))
            ?.querySelector('.capy-menu-shortcut')?.textContent?.trim() || '';
          return {
            width: Math.round(menu.getBoundingClientRect().width),
            hasSettings: items.some((t) => t.startsWith('设置')),
            settingsShortcut,
            hasAppearance: items.some((t) => t.includes('外观')),
            hasLogout: items.some((t) => t.includes('退出登录')),
          };
        })()`,
        { label: '224px Capy user menu open' },
      );
      ctx.assert.ok(
        userMenuMetrics.settingsShortcut === 'Ctrl+,' || userMenuMetrics.settingsShortcut === '⌘,',
        `Expected user menu settings shortcut Ctrl+, / ⌘,, got "${userMenuMetrics.settingsShortcut}"`,
      );
      ctx.assert.ok(
        userMenuMetrics.width >= 220 && userMenuMetrics.width <= 228,
        `Expected 224px user menu width, got ${userMenuMetrics.width}px`,
      );
      ctx.assert.ok(
        userMenuMetrics.hasSettings && userMenuMetrics.hasAppearance && userMenuMetrics.hasLogout,
        `Missing expected Capy user menu items: ${JSON.stringify(userMenuMetrics)}`,
      );
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".capy-user-menu")', {
        label: 'user menu closed via Escape',
      });

      // 3. Capy 240px Sidebar Options Menu (新建文件夹 / 排序方式 / 密度)
      await ctx.clickSelector('button[aria-label="船长选项"]', 'open 240px captain options menu');
      const optsMenuMetrics = await ctx.waitFor(
        `(() => {
          const menu = document.querySelector('.capy-sidebar-menu-240[role="menu"]');
          if (!menu) return null;
          const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => (el.textContent || '').trim());
          return {
            width: Math.round(menu.getBoundingClientRect().width),
            items,
          };
        })()`,
        { label: '240px captain options menu open' },
      );
      ctx.assert.ok(
        optsMenuMetrics.width >= 236 && optsMenuMetrics.width <= 244,
        `Expected 240px options menu width, got ${optsMenuMetrics.width}px`,
      );
      ctx.assert.ok(
        optsMenuMetrics.items.some((t) => t.includes('新建文件夹')) &&
          optsMenuMetrics.items.some((t) => t.includes('排序方式')) &&
          optsMenuMetrics.items.some((t) => t.includes('密度')),
        `Expected 新建文件夹/排序方式/密度 in options menu, got ${JSON.stringify(optsMenuMetrics.items)}`,
      );

      // Test Sort submenu ("按名称")
      await ctx.clickByText('.capy-sidebar-menu-240 [role="menuitem"]', '排序方式', 'open sort submenu');
      await ctx.waitFor(
        `Array.from(document.querySelectorAll('.capy-sidebar-menu-240 [role="menuitem"]')).some((el) => (el.textContent || '').includes('按名称'))`,
        { label: 'sort submenu visible' },
      );
      await ctx.clickByText('.capy-sidebar-menu-240 [role="menuitem"]', '按名称', 'sort captains by name');
      await ctx.waitFor('!document.querySelector(".capy-sidebar-menu-240")', {
        label: 'options menu closed after sort change',
      });
      const orderByName = await ctx.evaluate(
        'Array.from(document.querySelectorAll(".capy-captain-row .capy-captain-name")).map((el) => el.textContent.trim())',
      );
      ctx.assert.ok(orderByName.length >= 3, 'Captain rows preserved after sorting');

      // Test Density submenu ("紧凑" -> .is-compact -> restore "详细")
      await ctx.clickSelector('button[aria-label="船长选项"]', 'reopen options menu for density');
      await ctx.waitFor('Boolean(document.querySelector(".capy-sidebar-menu-240"))', { label: 'options menu reopened' });
      await ctx.clickByText('.capy-sidebar-menu-240 [role="menuitem"]', '密度', 'open density submenu');
      await ctx.waitFor(
        `Array.from(document.querySelectorAll('.capy-sidebar-menu-240 [role="menuitem"]')).some((el) => (el.textContent || '').includes('紧凑'))`,
        { label: 'density submenu visible' },
      );
      await ctx.clickByText('.capy-sidebar-menu-240 [role="menuitem"]', '紧凑', 'enable compact density');
      await ctx.waitFor('Boolean(document.querySelector("aside.capy-sidebar.is-compact"))', {
        label: 'compact sidebar density active',
      });
      await ctx.captureScreenshot('full-sidebar-compact-light-1280x720.png', '侧栏紧凑密度与 49px 页脚 1280×720');

      await ctx.clickSelector('button[aria-label="船长选项"]', 'reopen options menu to restore comfortable density');
      await ctx.waitFor('Boolean(document.querySelector(".capy-sidebar-menu-240"))', { label: 'options menu reopened' });
      await ctx.clickByText('.capy-sidebar-menu-240 [role="menuitem"]', '密度', 'open density submenu to restore');
      await ctx.waitFor(
        `Array.from(document.querySelectorAll('.capy-sidebar-menu-240 [role="menuitem"]')).some((el) => (el.textContent || '').includes('详细'))`,
        { label: 'density submenu comfortable item visible' },
      );
      await ctx.clickByText('.capy-sidebar-menu-240 [role="menuitem"]', '详细', 'restore comfortable density');
      await ctx.waitFor('Boolean(document.querySelector("aside.capy-sidebar:not(.is-compact)"))', {
        label: 'comfortable sidebar density restored',
      });

      // 4. Capy 720px NewThread Modal (Ctrl+Shift+O -> 44px header, 40px footer with kbd hints)
      await ctx.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
      await ctx.pressKey('O', 'KeyO', 10, 79);
      const newThreadMetrics = await ctx.waitFor(
        `(() => {
          const modal = document.querySelector('.capy-newthread-modal');
          const hdr = modal?.querySelector('.capy-newthread-header');
          const ftr = modal?.querySelector('.capy-newthread-footer');
          const kbds = ftr ? ftr.querySelectorAll('.capy-modal-kbd-hints .capy-kbd') : [];
          if (!modal || !hdr || !ftr) return null;
          const width = Math.round(modal.getBoundingClientRect().width);
          if (width < 719) return null;
          return {
            width,
            headerHeight: Math.round(hdr.getBoundingClientRect().height),
            footerHeight: Math.round(ftr.getBoundingClientRect().height),
            footerBg: getComputedStyle(ftr).backgroundColor,
            kbdCount: kbds.length,
          };
        })()`,
        { label: '720px NewThread modal mounted' },
      );
      ctx.assert.ok(newThreadMetrics.width >= 718 && newThreadMetrics.width <= 722, `Expected ~720px NewThread modal, got ${newThreadMetrics.width}px`);
      ctx.assert.ok(newThreadMetrics.headerHeight >= 43 && newThreadMetrics.headerHeight <= 45, `Expected ~44px NewThread header, got ${newThreadMetrics.headerHeight}px`);
      ctx.assert.ok(newThreadMetrics.footerHeight >= 39 && newThreadMetrics.footerHeight <= 41, `Expected ~40px NewThread footer, got ${newThreadMetrics.footerHeight}px`);
      ctx.assert.equal(newThreadMetrics.footerBg, 'rgba(0, 0, 0, 0)', `Expected transparent .capy-newthread-footer, got ${newThreadMetrics.footerBg}`);
      ctx.assert.ok(newThreadMetrics.kbdCount >= 2, `Expected >=2 kbd hints in NewThread footer, got ${newThreadMetrics.kbdCount}`);
      await ctx.captureScreenshot('full-newthread-modal-1280x720.png', '720px Capy 新建会话弹窗 1280×720');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".capy-newthread-modal")', {
        label: 'NewThread modal closed via Escape',
      });

      // 5. Sidebar CSS slide collapse (.capy-sidebar-slot.is-collapsed) & expand
      await ctx.clickSelector('button[aria-label="收起左侧栏"]', 'collapse sidebar via CSS slide');
      const collapsedMetrics = await ctx.waitFor(
        `(() => {
          const slot = document.querySelector('.capy-sidebar-slot.is-collapsed');
          const bodyRowClosed = document.querySelector('.capy-body-row.sidebar-closed');
          const expandBtn = document.querySelector('button[aria-label="展开左侧栏"]');
          if (!slot || !bodyRowClosed || !expandBtn) return null;
          const slotStyle = getComputedStyle(slot);
          const slotRect = slot.getBoundingClientRect();
          if (Math.round(slotRect.width) > 1 || slotStyle.opacity !== '0') return null;
          const inner = slot.firstElementChild;
          const innerRight = inner ? Math.round(inner.getBoundingClientRect().right) : 0;
          const overflowX = document.documentElement.scrollWidth - window.innerWidth;
          return {
            collapsed: true,
            width: Math.round(slotRect.width),
            opacity: slotStyle.opacity,
            visibility: slotStyle.visibility,
            innerRight,
            overflowX,
          };
        })()`,
        { label: 'sidebar slot collapsed cleanly with zero peek' },
      );
      ctx.assert.ok(collapsedMetrics.overflowX <= 1, `Horizontal overflow while collapsed: ${collapsedMetrics.overflowX}px`);
      ctx.assert.ok(
        collapsedMetrics.visibility === 'hidden' || collapsedMetrics.innerRight <= 1,
        `Collapsed sidebar must not peek into viewport: ${JSON.stringify(collapsedMetrics)}`,
      );
      await ctx.captureScreenshot('full-sidebar-collapsed-1280x720.png', '侧栏 CSS 滑动收起态 1280×720');

      await ctx.clickSelector('button[aria-label="展开左侧栏"]', 'expand sidebar');
      await ctx.waitFor('!document.querySelector(".capy-sidebar-slot.is-collapsed")', {
        label: 'sidebar expanded',
      });

      ctx.assertZeroErrors('sidebar-views-and-sort');
      return { baseSidebar, userMenuMetrics, optsMenuMetrics, newThreadMetrics, collapsedMetrics };
    },
  },
  {
    id: 'genui-rich-rendering',
    title: 'OpenUI interactive card + Mermaid SVG + KaTeX math + PrismLight CodeBlock (Light & Dark)',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickByText('.capy-captain-row', '核心架构师', 'open 核心架构师 chat');

      // Wait for all 4 lazy-loaded rich engines to finish rendering cleanly
      const genuiStats = await ctx.waitFor(
        `(() => {
          const openui = document.querySelector('.capy-openui-scope');
          const openuiError = openui?.querySelector('.genui-fallback-error');
          const openuiBtn = Array.from(openui?.querySelectorAll('button') || []).find((b) =>
            (b.textContent || '').includes('注入下一步验证')
          );
          const mermaidSvg = document.querySelector('.capy-mermaid-card .capy-mermaid-svg-wrap svg');
          const mermaidErr = document.querySelector('.capy-mermaid-card .genui-fallback-error');
          const katexNodes = document.querySelectorAll('.md-math-rendered .katex');
          const codeCard = document.querySelector('.capy-code-card');
          const mdImg = document.querySelector('.md-body img.md-image');
          if (!openui || openuiError || !openuiBtn || !mermaidSvg || mermaidErr || katexNodes.length < 2 || !codeCard || !mdImg || !mdImg.complete || mdImg.naturalWidth === 0) {
            return null;
          }
          const svgRect = mermaidSvg.getBoundingClientRect();
          if (svgRect.width < 20 || svgRect.height < 20) return null;
          return {
            openuiRendered: true,
            mermaidSvgBox: { width: Math.round(svgRect.width), height: Math.round(svgRect.height) },
            katexCount: katexNodes.length,
            codeLang: codeCard.querySelector('.md-code-lang')?.textContent?.trim() || '',
            imgNaturalWidth: mdImg.naturalWidth,
          };
        })()`,
        { label: 'OpenUI, Mermaid SVG, KaTeX, PrismLight & Markdown image rendered' },
      );

      const assertOpenUiButtonStyled = async (themeLabel) => {
        const styleCheck = await ctx.evaluate(`(() => {
          const openui = document.querySelector('.capy-openui-scope');
          const btn = Array.from(openui?.querySelectorAll('button') || []).find((b) =>
            (b.textContent || '').includes('注入下一步验证')
          );
          if (!btn) return { found: false };
          const cs = getComputedStyle(btn);
          const rect = btn.getBoundingClientRect();
          return {
            found: true,
            className: String(btn.className || ''),
            backgroundColor: cs.backgroundColor,
            color: cs.color,
            paddingTop: Number.parseFloat(cs.paddingTop) || 0,
            paddingBottom: Number.parseFloat(cs.paddingBottom) || 0,
            paddingLeft: Number.parseFloat(cs.paddingLeft) || 0,
            paddingRight: Number.parseFloat(cs.paddingRight) || 0,
            borderTopWidth: Number.parseFloat(cs.borderTopWidth) || 0,
            borderRadius: cs.borderRadius,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          };
        })()`);
        ctx.assert.equal(styleCheck.found, true, `OpenUI <Button> not found (${themeLabel})`);
        ctx.assert.ok(
          styleCheck.backgroundColor &&
            styleCheck.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
            styleCheck.backgroundColor !== 'transparent',
          `OpenUI <Button> (${themeLabel}) must have a non-transparent backgroundColor from @layer openui, got "${styleCheck.backgroundColor}" (className="${styleCheck.className}")`,
        );
        ctx.assert.ok(
          (styleCheck.paddingTop > 0 && styleCheck.paddingLeft > 0) || styleCheck.borderTopWidth > 0,
          `OpenUI <Button> (${themeLabel}) lost padding/border (global unlayered button reset override?), got padding=${styleCheck.paddingTop}x${styleCheck.paddingLeft}, borderTop=${styleCheck.borderTopWidth}`,
        );
        ctx.assert.ok(
          styleCheck.height >= 22,
          `OpenUI <Button> (${themeLabel}) rendered too short (${styleCheck.height}px), expected >= 22px`,
        );
        return styleCheck;
      };
      const openuiBtnStyleLight = await assertOpenUiButtonStyled('light');

      // Test OpenUI interactive @ToAssistant button -> opens security confirm bar -> fill into composer
      await ctx.evaluate(`(() => {
        const openui = document.querySelector('.capy-openui-scope');
        const btn = Array.from(openui.querySelectorAll('button')).find((b) =>
          (b.textContent || '').includes('注入下一步验证')
        );
        btn.scrollIntoView({ block: 'center' });
        btn.click();
      })()`);
      await ctx.waitFor(
        `(() => {
          const bar = document.querySelector('.capy-genui-confirm-bar[role="alert"]');
          return bar && (bar.textContent || '').includes('继续执行下一项验证');
        })()`,
        { label: 'OpenUI send_prompt confirmation bar' },
      );
      await ctx.clickByText('.capy-genui-confirm-actions button', '填回编辑框', 'fill OpenUI prompt into composer');
      const composerVal = await ctx.waitFor(
        `(() => {
          const ta = document.querySelector('textarea.composer-textarea');
          return ta && ta.value.includes('继续执行下一项验证') ? ta.value : null;
        })()`,
        { label: 'OpenUI prompt filled into composer textarea' },
      );
      await ctx.setInputValue('textarea.composer-textarea', '', 'clear composer draft after OpenUI fill check');
      // Dismiss any existing toast before subsequent scenarios
      await ctx.evaluate(`document.querySelectorAll('.toast-card button[aria-label="关闭通知"]').forEach((b) => b.click())`);

      // Verify CodeHighlightBlock renders ONLY Wrap & Copy 24x24 buttons (zero # line-number toggle)
      const codeActionsCheck = await ctx.evaluate(`(() => {
        const card = document.querySelector('.capy-code-card');
        if (!card) return null;
        const btns = Array.from(card.querySelectorAll('.md-code-actions button'));
        const lineNumToggleCount = btns.filter((b) => {
          const txt = (b.textContent || '').trim();
          const lbl = b.getAttribute('aria-label') || b.getAttribute('title') || '';
          return txt === '#' || lbl.includes('行号');
        }).length;
        const sizes = btns.map((b) => {
          const r = b.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height) };
        });
        return {
          lineNumToggleCount,
          hasWrapBtn: Boolean(card.querySelector('.md-code-actions .capy-code-wrap-btn')),
          hasCopyBtn: Boolean(card.querySelector('.md-code-actions .md-code-copy-btn')),
          actionBtnCount: btns.length,
          sizes,
        };
      })()`);
      ctx.assert.ok(codeActionsCheck, 'Expected .capy-code-card in GenUI output');
      ctx.assert.equal(codeActionsCheck.lineNumToggleCount, 0, 'Legacy # line-number toggle button must be removed');
      ctx.assert.equal(codeActionsCheck.hasWrapBtn && codeActionsCheck.hasCopyBtn, true, 'Expected Wrap and Copy buttons inside .md-code-actions');
      ctx.assert.equal(codeActionsCheck.actionBtnCount, 2, `Expected 2 code block action buttons (Wrap & Copy), got ${codeActionsCheck.actionBtnCount}`);
      for (const sz of codeActionsCheck.sizes) {
        ctx.assert.ok(sz.w === 24 && sz.h === 24, `Expected 24x24 code block action button, got ${sz.w}x${sz.h}`);
      }
      await ctx.clickSelector('.capy-code-card button.capy-code-wrap-btn', 'toggle code wrap lines');
      await ctx.clickSelector('.capy-code-card button.capy-code-wrap-btn', 'restore code wrap lines');

      // Capture Light theme GenUI screenshot
      await ctx.evaluate(`(() => {
        const openui = document.querySelector('.capy-openui-scope');
        openui?.scrollIntoView({ block: 'start' });
      })()`);
      await ctx.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      await ctx.captureScreenshot('full-genui-light-1280x720.png', 'OpenUI/Mermaid/KaTeX/PrismLight 浅色主题渲染 1280×720');

      // Switch to Dark theme and verify Mermaid + OpenUI re-render cleanly
      await applyThemeAndVerify(ctx, 'dark');
      await ctx.waitFor(
        'Boolean(document.querySelector(".capy-mermaid-card .capy-mermaid-svg-wrap svg") && document.querySelector(".capy-openui-scope"))',
        { label: 'GenUI & Mermaid dark theme re-render' },
      );
      const openuiBtnStyleDark = await assertOpenUiButtonStyled('dark');
      const openuiHeaderDarkContrast = await ctx.evaluate(`(() => {
        const scope = document.querySelector('.md-body .capy-openui-scope');
        if (!scope) return null;
        const targetEl = Array.from(scope.querySelectorAll('*')).find((el) =>
          el.childElementCount === 0 && (el.textContent || '').includes('Wave 4 舰队验收看板'),
        );
        if (!targetEl) return { found: false };
        const rawColor = getComputedStyle(targetEl).color;
        const c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        const g = c.getContext('2d');
        g.fillStyle = rawColor;
        g.fillRect(0, 0, 1, 1);
        const px = g.getImageData(0, 0, 1, 1).data;
        const lum = Math.round(0.2126 * px[0] + 0.7152 * px[1] + 0.0722 * px[2]);
        return {
          found: true,
          tagName: targetEl.tagName,
          className: String(targetEl.className || ''),
          rawColor,
          rgb: [px[0], px[1], px[2]],
          lum,
        };
      })()`);
      ctx.assert.ok(openuiHeaderDarkContrast?.found, 'Expected Wave 4 OpenUI CardHeader element inside .md-body in dark mode');
      ctx.assert.ok(
        openuiHeaderDarkContrast.lum >= 180,
        `OpenUI CardHeader title contrast too dark in dark mode (.md-body .capy-openui-scope): ${JSON.stringify(openuiHeaderDarkContrast)}`,
      );
      await ctx.captureScreenshot('full-genui-dark-1280x720.png', 'OpenUI/Mermaid/KaTeX/PrismLight 深色主题渲染 1280×720');

      ctx.assertZeroErrors('genui-rich-rendering');
      return { genuiStats, openuiBtnStyleLight, openuiBtnStyleDark, composerVal };
    },
  },
  {
    id: 'artifacts-panel',
    title: 'BridgePanel Artifacts Center preview at 1920x1080 in dark & light themes',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1920, 1080);

      const hasBridgePanel = await ctx.evaluate('Boolean(document.querySelector(".capy-side-card.bridge-panel"))');
      if (!hasBridgePanel) {
        const hasBridgeToggle = await ctx.evaluate(
          'Boolean(document.querySelector("button[aria-label=\\"展开右侧面板\\"]"))',
        );
        if (hasBridgeToggle) {
          await ctx.clickSelector('button[aria-label="展开右侧面板"]', 'open bridge panel');
          await ctx.waitFor('Boolean(document.querySelector(".capy-side-card.bridge-panel"))', {
            label: 'unified right panel mounted',
          });
        }
      }

      const rightPaneLayout = await ctx.evaluate(`({
        isDrawer: Boolean(document.querySelector('.capy-side-card.bridge-panel.is-drawer')),
        backdropCount: document.querySelectorAll('.capy-drawer-backdrop').length,
      })`);
      ctx.assert.equal(rightPaneLayout.isDrawer, false, 'Right panel must render side-by-side (not drawer) at 1920x1080');
      ctx.assert.equal(rightPaneLayout.backdropCount, 0, 'Expected 0 drawer backdrops at 1920x1080');

      const hasArtifactsTab = await ctx.evaluate(
        `Array.from(document.querySelectorAll('.bridge-panel .capy-side-header [role="tablist"] [role="tab"]')).some((t) => (t.textContent || '').includes('产物'))`,
      );
      await ctx.clickSelector('.bridge-panel button[aria-label="打开右侧面板标签页"]', 'open right panel tab menu to check Drive tab label');
      await ctx.waitFor('Boolean(document.querySelector(".capy-pane-picker"))', {
        label: 'right panel tab picker menu open',
      });
      const pickerLabels = await ctx.evaluate(
        `Array.from(document.querySelectorAll('.capy-pane-picker .capy-pane-picker-item')).map((el) => (el.textContent || '').trim())`,
      );
      ctx.assert.ok(pickerLabels.some((t) => t.includes('云盘')), `Expected 云盘 surface tab in PaneAddMenu, got ${JSON.stringify(pickerLabels)}`);
      ctx.assert.equal(pickerLabels.some((t) => t === '文件'), false, `Legacy 文件 surface tab label must be renamed to 云盘: ${JSON.stringify(pickerLabels)}`);
      if (hasArtifactsTab) {
        await ctx.pressKey('Escape', 'Escape', 0, 27);
        await ctx.waitFor('!document.querySelector(".capy-pane-picker")', { label: 'pane picker closed' });
        await ctx.clickByText('.bridge-panel .capy-side-header [role="tablist"] [role="tab"]', '产物', 'BridgePanel Artifacts tab');
      } else {
        await ctx.clickByText('.capy-pane-picker .capy-pane-picker-item', '产物', 'select Artifacts tab from right panel + menu');
      }

      await ctx.waitFor(
        `(() => {
          const root = document.querySelector('.capy-artifacts-root');
          const items = document.querySelectorAll('.capy-artifacts-list [role="option"]');
          const stageOpenUi = document.querySelector('.capy-artifacts-stage .capy-openui-scope');
          return root && items.length > 0 && stageOpenUi ? { itemCount: items.length } : null;
        })()`,
        { label: 'Artifacts Center list and OpenUI stage preview' },
      );
      await ctx.captureScreenshot('full-artifacts-dark-1920x1080.png', 'BridgePanel 产物中心深色主题 1920×1080');

      await applyThemeAndVerify(ctx, 'light');
      await ctx.waitFor('Boolean(document.querySelector(".capy-artifacts-stage .capy-openui-scope"))', {
        label: 'Artifacts OpenUI stage in light theme',
      });
      await ctx.captureScreenshot('full-artifacts-light-1920x1080.png', 'BridgePanel 产物中心浅色主题 1920×1080');

      ctx.assertZeroErrors('artifacts-panel');
      return { verified: true };
    },
  },
  {
    id: 'toast-notifications',
    title: 'ImageLightbox zoom & copy triggering global Toast stack + dismissal',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      await ctx.clickSelector('.md-body img.md-image', 'open ImageLightbox from markdown image');
      await ctx.waitFor(
        `(() => {
          const overlay = document.querySelector('.lightbox-overlay[role="dialog"]');
          const img = overlay?.querySelector('img.lightbox-img');
          return overlay && img && img.complete && img.naturalWidth > 0 ? true : null;
        })()`,
        { label: 'ImageLightbox dialog loaded' },
      );

      await ctx.clickSelector('.lightbox-overlay button[aria-label="放大"]', 'zoom in ImageLightbox');
      const zoomText = await ctx.evaluate(
        'document.querySelector(".lightbox-zoom-readout")?.textContent?.trim() || ""',
      );
      ctx.assert.notEqual(zoomText, '适应', `Expected zoom readout after zoomIn, got "${zoomText}"`);

      // Click copy inside ImageLightbox -> triggers real emitCaptainToast notification
      await ctx.clickByText('.lightbox-controls button.lightbox-btn', '复制', 'copy in ImageLightbox');
      const toastInfo = await ctx.waitFor(
        `(() => {
          const card = document.querySelector('.toast-card');
          const msg = card?.querySelector('.toast-message')?.textContent?.trim() || '';
          return card && msg ? { msg, classes: card.className } : null;
        })()`,
        { label: 'Toast card rendered from ImageLightbox copy action' },
      );

      // Verify .toast-viewport-bottom z-index > .lightbox-overlay z-index, zero .toast-icon, and bottom placement
      const toastStacking = await ctx.evaluate(`(async () => {
        await new Promise((r) => setTimeout(r, 220));
        const viewport = document.querySelector('.toast-viewport-bottom');
        const card = document.querySelector('.toast-card');
        const overlay = document.querySelector('.lightbox-overlay');
        if (!viewport || !card || !overlay) {
          return {
            ready: false,
            hasViewport: Boolean(viewport),
            hasCard: Boolean(card),
            hasOverlay: Boolean(overlay),
          };
        }
        const vpZRaw = getComputedStyle(viewport).zIndex;
        const ovZRaw = getComputedStyle(overlay).zIndex;
        const vpZ = Number.parseFloat(vpZRaw);
        const ovZ = Number.parseFloat(ovZRaw);
        const rect = card.getBoundingClientRect();
        const vpRect = viewport.getBoundingClientRect();
        const cx = Math.round(rect.left + rect.width / 2);
        const cy = Math.round(rect.top + rect.height / 2);
        const hit = document.elementFromPoint(cx, cy);
        const visibleAboveOverlay = Boolean(hit && (card === hit || card.contains(hit)));
        return {
          ready: true,
          toastIconCount: card.querySelectorAll('.toast-icon').length,
          vpTop: Math.round(vpRect.top),
          vpBottom: Math.round(vpRect.bottom),
          vh: window.innerHeight,
          toastViewportZRaw: vpZRaw,
          toastViewportZ: Number.isFinite(vpZ) ? vpZ : null,
          lightboxOverlayZRaw: ovZRaw,
          lightboxOverlayZ: Number.isFinite(ovZ) ? ovZ : null,
          hitTag: hit ? hit.tagName : null,
          hitClass: hit ? String(hit.className || '') : null,
          visibleAboveOverlay,
          cardRect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      })()`);
      ctx.assert.equal(toastStacking.ready, true, `Missing toast/lightbox nodes: ${JSON.stringify(toastStacking)}`);
      ctx.assert.equal(toastStacking.toastIconCount, 0, 'Toast card must render zero status icons');
      ctx.assert.ok(toastStacking.vpBottom <= toastStacking.vh && toastStacking.vpTop > toastStacking.vh * 0.5, `Expected bottom-centered toast viewport, got top=${toastStacking.vpTop} bottom=${toastStacking.vpBottom} vh=${toastStacking.vh}`);
      ctx.assert.ok(
        toastStacking.toastViewportZ !== null &&
          toastStacking.lightboxOverlayZ !== null &&
          toastStacking.toastViewportZ > toastStacking.lightboxOverlayZ,
        `.toast-viewport-bottom z-index (${toastStacking.toastViewportZRaw}) must exceed .lightbox-overlay z-index (${toastStacking.lightboxOverlayZRaw})`,
      );
      ctx.assert.equal(
        toastStacking.visibleAboveOverlay,
        true,
        `Toast card is occluded by ${toastStacking.hitTag}.${toastStacking.hitClass} above .lightbox-overlay`,
      );

      await ctx.captureScreenshot('full-lightbox-toast-1280x720.png', '图片灯箱缩放与全局 Toast 通知 1280×720');

      await ctx.clickSelector('.toast-card button[aria-label="关闭通知"]', 'dismiss toast notification');
      await ctx.waitFor('!document.querySelector(".toast-card")', { label: 'Toast dismissed' });

      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".lightbox-overlay")', { label: 'ImageLightbox closed' });

      ctx.assertZeroErrors('toast-notifications');
      return { zoomText, toastInfo, toastStacking };
    },
  },
  {
    id: 'keyboard-shortcuts',
    title: 'Ctrl+K Command Palette fuzzy highlight, Ctrl+1..2 captain switch & Ctrl+/ ShortcutsHelpModal',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      // Blur textarea before firing global shortcuts so editable-gated shortcuts trigger accurately
      await ctx.evaluate('document.activeElement && document.activeElement.blur && document.activeElement.blur()');

      // 1. Ctrl+K Command Palette + fuzzy highlight <mark class="cmd-palette-hl">
      await ctx.pressKey('k', 'KeyK', 2, 75);
      await ctx.waitFor('Boolean(document.querySelector(".cmd-palette[role=\\"dialog\\"]"))', {
        label: 'Command Palette opened via Ctrl+K',
      });
      await ctx.setInputValue('.cmd-palette-input', '核架', 'Command Palette fuzzy query');
      const markCount = await ctx.waitFor(
        `(() => {
          const marks = document.querySelectorAll('.cmd-palette mark.cmd-palette-hl');
          return marks.length > 0 ? marks.length : null;
        })()`,
        { label: 'Command Palette fuzzy highlight <mark>' },
      );
      await ctx.captureScreenshot('full-command-palette-1280x720.png', 'Ctrl+K 命令面板模糊匹配高亮 1280×720');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".cmd-palette[role=\\"dialog\\"]")', {
        label: 'Command Palette closed via Escape',
      });

      // 2. Ctrl+2 -> switch to 2nd captain, Ctrl+1 -> switch back to 1st captain
      await ctx.pressKey('2', 'Digit2', 2, 50);
      await new Promise((r) => setTimeout(r, 150));
      await ctx.pressKey('1', 'Digit1', 2, 49);
      await new Promise((r) => setTimeout(r, 150));

      // 3. Ctrl+Shift+? -> ShortcutsHelpModal verifying single source of truth entries
      await ctx.pressKey('?', 'Slash', 10, 191);
      const helpContent = await ctx.waitFor(
        `(() => {
          const modal = document.querySelector('.modal-card');
          if (!modal) return null;
          const txt = modal.textContent || '';
          return txt.includes('快捷键指南') ? txt : null;
        })()`,
        { label: 'ShortcutsHelpModal opened via Ctrl+Shift+?' },
      );
      ctx.assert.ok(
        helpContent.includes('Ctrl+1..9') || helpContent.includes('⌘1..9'),
        'ShortcutsHelpModal missing Ctrl+1..9 / ⌘1..9',
      );
      ctx.assert.ok(helpContent.includes('Shift+Enter'), 'ShortcutsHelpModal missing Shift+Enter');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".modal-card")', {
        label: 'ShortcutsHelpModal closed via Escape',
      });

      ctx.assertZeroErrors('keyboard-shortcuts');
      return { markCount };
    },
  },
  {
    id: 'viewport-responsive-matrix',
    title: '1280x720 and 1920x1080 responsive layout & zero horizontal overflow across light/dark',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      const matrix = [];
      for (const [w, h] of [
        [1280, 720],
        [1920, 1080],
      ]) {
        for (const theme of ['light', 'dark']) {
          await ctx.setViewport(w, h);
          await applyThemeAndVerify(ctx, theme);
          const metrics = await ctx.evaluate(
            `(() => {
              const shell = document.querySelector('.app-shell');
              const sidebar = document.querySelector('.capy-sidebar');
              const main = document.querySelector('.capy-workspace-stage');
              return {
                width: window.innerWidth,
                height: window.innerHeight,
                overflowX: document.documentElement.scrollWidth - window.innerWidth,
                shellW: shell ? Math.round(shell.getBoundingClientRect().width) : 0,
                sidebarW: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : 0,
                mainW: main ? Math.round(main.getBoundingClientRect().width) : 0,
              };
            })()`,
          );
          ctx.assert.equal(metrics.width, w);
          ctx.assert.equal(metrics.height, h);
          ctx.assert.ok(
            metrics.overflowX <= 1,
            `Horizontal overflow in ${theme} ${w}x${h}: ${metrics.overflowX}px`,
          );
          ctx.assert.ok(metrics.sidebarW > 0 && metrics.mainW > 300, `Invalid pane widths in ${w}x${h}`);
          matrix.push({ theme, ...metrics });
        }
      }
      ctx.assertZeroErrors('viewport-responsive-matrix');
      return { matrix };
    },
  },
  {
    id: 'v6-ux-fixes',
    title: 'Single-pane default, composer 1:1 minimalism, header mode menu toast & workspace picker',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      await ctx.setViewport(1280, 720);
      await applyThemeAndVerify(ctx, 'light');

      // Reload fresh so initial layout defaults are verified without prior scenario side-effects.
      await ctx.evaluate('window.__verifyBeforeReload = true');
      await ctx.cdp.send('Page.reload', { ignoreCache: false }, ctx.sessionId);
      await ctx.waitFor(
        `!window.__verifyBeforeReload && document.readyState === 'complete' && Boolean(document.querySelector('.capy-captain-row')) && Boolean(document.querySelector('footer.capy-sidebar-footer .capy-sidebar-user-btn')) && Boolean(document.querySelector('.capy-main-card .composer-model-unified-btn')) && document.querySelectorAll('.composer-toolbar button, .capy-home-toolbar button').length > 0`,
        {
          label: 'fresh reload main card, sidebar footer and unified model picker ready',
        },
      );
      await applyThemeAndVerify(ctx, 'light');

      // 1. Verify single-pane default and abolished legacy split/composer-mode elements
      const checkMinimalComposer = () => `(() => {
          const toolbarBtns = Array.from(
            document.querySelectorAll('.composer-toolbar button, .capy-home-toolbar button'),
          ).filter((b) => !b.closest('.composer-send-group') && !b.classList.contains('capy-home-send-btn'));
          const modelBtn = document.querySelector('.composer-model-unified-btn');
          const placeholder = document.querySelector('.composer-input-wrap .composer-placeholder');
          return {
            hasSideCard: Boolean(document.querySelector('.capy-side-card')),
            hasBridge: Boolean(document.querySelector('.bridge-panel')),
            hasLegacySplitCrew: Boolean(document.querySelector('.capy-split-crew-card')),
            hasDrawerBackdrop: Boolean(document.querySelector('.capy-drawer-backdrop')),
            composerModeBtnCount: document.querySelectorAll('.composer-mode-btn').length,
            leftToolbarBtnCount: toolbarBtns.length,
            hasPlusBtn: Boolean(document.querySelector('.composer-plus-btn')),
            hasModelBtn: Boolean(modelBtn),
            modelLabel: (modelBtn?.textContent || '').replace(/\\s+/g, ' ').trim(),
            placeholderText: (placeholder?.textContent || '').trim(),
          };
        })()`;

      const initialPaneState = await ctx.evaluate(checkMinimalComposer());
      ctx.assert.equal(initialPaneState.hasSideCard, false, 'Expected no right side card open on initial load');
      ctx.assert.equal(initialPaneState.hasBridge, false, 'Expected no bridge panel open on initial load');
      ctx.assert.equal(initialPaneState.hasLegacySplitCrew, false, 'Legacy .capy-split-crew-card must not exist');
      ctx.assert.equal(initialPaneState.hasDrawerBackdrop, false, 'Expected no drawer backdrop on initial load');
      ctx.assert.equal(initialPaneState.composerModeBtnCount, 0, '.composer-mode-btn must be removed from composer toolbar');
      ctx.assert.equal(initialPaneState.leftToolbarBtnCount, 2, `Expected ONLY + and Model buttons in left composer toolbar, got ${initialPaneState.leftToolbarBtnCount}`);
      ctx.assert.equal(initialPaneState.hasPlusBtn && initialPaneState.hasModelBtn, true, 'Missing + or model button in composer toolbar');
      ctx.assert.equal(/\)\s*Neon\b/i.test(initialPaneState.modelLabel) || /\bNeon\s+Neon\b/i.test(initialPaneState.modelLabel), false, `Duplicate Neon in model label: "${initialPaneState.modelLabel}"`);
      ctx.assert.ok(initialPaneState.placeholderText.includes('问点什么'), `Expected Capy placeholder "问点什么", got "${initialPaneState.placeholderText}"`);

      // Clicking a crew row must open in main pane rather than popping open a right split pane; then open 核心架构师 ChatPane
      const hasCrewRow = await ctx.evaluate('Boolean(document.querySelector(".capy-crew-row"))');
      if (hasCrewRow) {
        await ctx.clickSelector('.capy-crew-row', 'select sidebar crew row');
        await new Promise((r) => setTimeout(r, 150));
        const hasSplitAfterCrewClick = await ctx.evaluate('Boolean(document.querySelector(".capy-side-card"))');
        ctx.assert.equal(hasSplitAfterCrewClick, false, 'Clicking crew row must not auto-open right split pane');
      }
      await ctx.clickByText('.capy-captain-row', '核心架构师', 'open 核心架构师 main view');
      await ctx.waitFor('Boolean(document.querySelector(".composer-card .composer-toolbar .composer-model-unified-btn"))', {
        label: 'captain ChatPane composer toolbar ready',
      });
      const chatPaneState = await ctx.evaluate(checkMinimalComposer());
      ctx.assert.equal(chatPaneState.composerModeBtnCount, 0, '.composer-mode-btn must be removed from ChatPane composer');
      ctx.assert.equal(chatPaneState.leftToolbarBtnCount, 2, `Expected ONLY + and Model buttons in ChatPane composer toolbar, got ${chatPaneState.leftToolbarBtnCount}`);
      ctx.assert.equal(/\)\s*Neon\b/i.test(chatPaneState.modelLabel) || /\bNeon\s+Neon\b/i.test(chatPaneState.modelLabel), false, `Duplicate Neon in ChatPane model label: "${chatPaneState.modelLabel}"`);
      ctx.assert.ok(chatPaneState.placeholderText.includes('问点什么'), `Expected ChatPane placeholder "问点什么", got "${chatPaneState.placeholderText}"`);

      // 2. Verify permission mode switch via pane header ··· menu -> triggers clean top-right Toast
      await ctx.evaluate('document.querySelectorAll(".toast-card button[aria-label=\\"关闭通知\\"]").forEach((b) => b.click())');
      await ctx.clickSelector('.capy-main-card button[aria-label="更多操作"]', 'open pane header more menu');
      await ctx.waitFor('Boolean(document.querySelector(".capy-header-menu [role=\\"menuitemradio\\"]"))', {
        label: 'header menu with permission mode radio items open',
      });
      await ctx.clickByText('.capy-header-menu [role="menuitemradio"]', '全自动', 'switch mode to auto via header menu');

      const toastCheck = await ctx.waitFor(
        `(() => {
          const vp = document.querySelector('.toast-viewport-bottom');
          const card = document.querySelector('.toast-card');
          if (!vp || !card) return null;
          const vpR = vp.getBoundingClientRect();
          const style = window.getComputedStyle(card);
          return {
            vpTop: Math.round(vpR.top),
            vpBottom: Math.round(vpR.bottom),
            vh: window.innerHeight,
            toastIconCount: card.querySelectorAll('.toast-icon').length,
            borderLeftWidth: style.borderLeftWidth,
            borderTopWidth: style.borderTopWidth,
          };
        })()`,
        { label: 'bottom-center clean toast verification' },
      );
      ctx.assert.equal(toastCheck.toastIconCount, 0, 'Toast card must render zero status icons');
      ctx.assert.ok(toastCheck.vpBottom <= toastCheck.vh && toastCheck.vpTop > toastCheck.vh * 0.5, `Expected bottom-center .toast-viewport-bottom, got top=${toastCheck.vpTop} bottom=${toastCheck.vpBottom} vh=${toastCheck.vh}`);
      ctx.assert.equal(toastCheck.borderLeftWidth, toastCheck.borderTopWidth, `Expected uniform toast border, got left=${toastCheck.borderLeftWidth} top=${toastCheck.borderTopWidth}`);
      await ctx.evaluate('document.querySelectorAll(".toast-card button[aria-label=\\"关闭通知\\"]").forEach((b) => b.click())');

      // 2b. Dual-pane 320px + 288px ModelEffortPopover verification
      await ctx.clickSelector('.composer-model-unified-btn', 'open dual-pane ModelEffortPopover');
      const modelPickerInfo = await ctx.waitFor(
        `(() => {
          const pop = document.querySelector('.capy-model-popover');
          const flyout = pop?.querySelector('.capy-model-detail-flyout');
          const search = pop?.querySelector('input[placeholder="Search models"]');
          const groupToggle = pop?.querySelector('.capy-model-sort-btn[aria-label="分组方式"]');
          const listbox = pop?.querySelector('[role="listbox"]');
          if (!pop || !flyout || !search || !groupToggle || !listbox) return null;
          const popR = pop.getBoundingClientRect();
          const flyR = flyout.getBoundingClientRect();
          const popWidth = Math.round(popR.width);
          const flyoutWidth = Math.round(flyR.width);
          if (popWidth < 319 || flyoutWidth < 287) return null;
          const slider = flyout.querySelector('[role="slider"]');
          const options = listbox.querySelectorAll('[role="option"]');
          return {
            popWidth,
            flyoutWidth,
            hasSlider: Boolean(slider),
            optionCount: options.length,
            groupLabel: (groupToggle.textContent || '').trim(),
          };
        })()`,
        { label: 'dual-pane ModelEffortPopover mounted with 320px list + 288px flyout' },
      );
      ctx.assert.ok(modelPickerInfo.popWidth >= 316 && modelPickerInfo.popWidth <= 324, `Expected 320px .capy-model-popover, got ${modelPickerInfo.popWidth}px`);
      ctx.assert.ok(modelPickerInfo.flyoutWidth >= 284 && modelPickerInfo.flyoutWidth <= 292, `Expected 288px .capy-model-detail-flyout, got ${modelPickerInfo.flyoutWidth}px`);
      ctx.assert.equal(modelPickerInfo.hasSlider, true, 'Expected role="slider" reasoning effort control in detail flyout');
      ctx.assert.ok(modelPickerInfo.optionCount >= 3, `Expected >=3 model options in listbox, got ${modelPickerInfo.optionCount}`);
      await ctx.clickSelector('.capy-model-sort-btn[aria-label="分组方式"]', 'toggle model sort grouping mode');
      await ctx.clickSelector('.capy-model-sort-btn[aria-label="分组方式"]', 'restore model grouping mode');
      await ctx.captureScreenshot('full-model-picker-1280x720.png', '双栏 320px+288px 模型与推理强度选择器 1280×720');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".capy-model-popover")', {
        label: 'ModelEffortPopover closed via Escape',
      });

      // Restore accept-edits via header ··· menu
      await ctx.clickSelector('.capy-main-card button[aria-label="更多操作"]', 'reopen header menu to restore mode');
      await ctx.waitFor('Boolean(document.querySelector(".capy-header-menu [role=\\"menuitemradio\\"]"))', {
        label: 'header menu reopened',
      });
      await ctx.clickByText('.capy-header-menu [role="menuitemradio"]', '自动允许编辑', 'restore accept-edits');
      await ctx.waitFor(
        `!document.querySelector('.capy-header-menu')`,
        { label: 'header menu closed after restoring mode' },
      );
      await ctx.evaluate('document.querySelectorAll(".toast-card button[aria-label=\\"关闭通知\\"]").forEach((b) => b.click())');

      // 3. Verify WorkspacePickerPopover from .composer-env-link
      await ctx.clickSelector('button.composer-env-link', 'open workspace picker popover');
      const wsPopInfo = await ctx.waitFor(
        `(() => {
          const pop = document.querySelector('.ws-picker-popover[role="dialog"]');
          const input = pop?.querySelector('.ws-picker-input');
          const browse = pop?.querySelector('.ws-picker-browse-btn');
          if (!pop || !input || !browse) return null;
          const r = pop.getBoundingClientRect();
          return {
            left: r.left,
            top: r.top,
            right: r.right,
            bottom: r.bottom,
            vw: window.innerWidth,
            vh: window.innerHeight,
          };
        })()`,
        { label: 'workspace picker popover visible with input and browse button' },
      );
      ctx.assert.ok(
        wsPopInfo.left >= 0 && wsPopInfo.right <= wsPopInfo.vw && wsPopInfo.top >= 0 && wsPopInfo.bottom <= wsPopInfo.vh,
        `Workspace picker popover clipped outside viewport: ${JSON.stringify(wsPopInfo)}`,
      );
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".ws-picker-popover")', {
        label: 'workspace picker popover closed via Escape',
      });

      ctx.assertZeroErrors('v6-ux-fixes');
      return { initialPaneState, toastCheck, wsPopInfo };
    },
  },
  {
    id: 'v7-capy-polish',
    title: 'Capy 1:1 parity: 224px window tab, 900x760 tiled split, neutral file links, zero-height hover rail, minimap & zero backdrop-filter',
    suites: ['full'],
    status: 'active',
    async run(ctx) {
      await ensureRichWorkspaceSeeded(ctx);
      if (typeof ctx.restartServerWithSeed === 'function' && ctx.state.seededCaptainId) {
        const cap1Id = ctx.state.seededCaptainId;
        const looseListMarkdown = [
          '核心目录与构建验证摘要如下：',
          '',
          '1. **目录结构与核心模块**：',
          '',
          '   - 梳理仓库顶层目录与核心模块职责边界，查阅 [README.md](file:///C:/AI/agy-captain/README.md) 与 [Capy Spec](https://example.com)。',
          '',
          '2. **仓库与开发现状**：',
          '',
          '   - 检查工作区状态、行内 `inline-code` 高度与近期提交重点。',
          '',
          '3. **构建、测试与验收体系**：',
          '',
          '   - 汇总日常构建、单元测试、打包与 CDP 实机验收流程。',
          '',
          '接下来要深入查看哪个模块或运行实机验收？',
        ].join('\n');

        await ctx.restartServerWithSeed(async (dataDir) => {
          const statePath = path.join(dataDir, 'state.json');
          const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
          const jsonlPath = path.join(dataDir, 'sessions', `${cap1Id}.jsonl`);
          const now = new Date().toISOString();
          let nextSeq = (st.latestSeq || 0) + 1;
          const extraEvents = [
            {
              seq: nextSeq++,
              id: 'evt_v7_user_01',
              jamId: cap1Id,
              ts: now,
              type: 'user',
              payload: { text: '请派发调研船员并给出分步结构化摘要。' },
            },
            {
              seq: nextSeq++,
              id: 'evt_v7_asst_01',
              jamId: cap1Id,
              ts: now,
              type: 'assistant',
              payload: {
                turnId: 'turn_v7_01',
                model: 'gemini-4-neon-high',
                durationMs: 920,
                blocks: [
                  {
                    type: 'tool_use',
                    toolCallId: 'tc_v7_dispatch',
                    toolName: 'mcp_captain_dispatch_crew',
                    args: { role: 'explorer', title: '调研内核模块' },
                    state: 'DONE',
                    durationMs: 120,
                    output: 'CREW-1 已派发',
                  },
                  {
                    type: 'tool_use',
                    toolCallId: 'tc_v7_task',
                    toolName: 'mcp_captain_task_create',
                    args: { title: '梳理仓库目录' },
                    state: 'DONE',
                    durationMs: 85,
                    output: 'TSK-2 已创建',
                  },
                  { type: 'text', text: looseListMarkdown },
                ],
              },
            },
          ];
          fs.appendFileSync(
            jsonlPath,
            extraEvents.map((e) => JSON.stringify(e)).join('\n') + '\n',
            'utf8',
          );
          st.latestSeq = nextSeq - 1;
          fs.writeFileSync(statePath, JSON.stringify(st, null, 2), 'utf8');
        });
      }

      await ctx.setViewport(1280, 720);
      await ctx.cdp.send('Page.navigate', { url: ctx.endpoint.url }, ctx.sessionId);
      await ctx.waitFor(
        `Boolean(document.querySelector('.capy-captain-row') && document.body.textContent.includes('核心架构师'))`,
        { label: 'v7 seeded captain ready' },
      );
      await applyThemeAndVerify(ctx, 'light');
      await ctx.clickByText('.capy-captain-row', '核心架构师', 'open 核心架构师 transcript');
      await ctx.waitFor('Boolean(document.querySelector(".msg-rail-host .capy-msg-rail"))', {
        label: 'transcript rendered with zero-height hover message rail',
      });
      await ctx.evaluate(
        `(() => {
          const scroller = document.querySelector('.transcript-scroll');
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
        })()`,
      );
      await ctx.waitFor(
        `document.body.textContent.includes('构建、测试与验收体系') && Boolean(document.querySelector('.md-file-link'))`,
        { label: 'loose ordered list & neutral .md-file-link visible in viewport' },
      );

      // 1. Verify full 224px single WindowTab & flex: 1 track
      const winTabMetrics = await ctx.evaluate(`(() => {
        const tabsWrap = document.querySelector('.capy-win-tabs');
        const singleTab = document.querySelector('.capy-win-tab:not(.is-pinned)');
        const trackTabs = document.querySelectorAll('.capy-win-tab');
        if (!tabsWrap || !singleTab) return null;
        const wrapCs = getComputedStyle(tabsWrap);
        const tabRect = singleTab.getBoundingClientRect();
        return {
          tabCount: trackTabs.length,
          flexGrow: wrapCs.flexGrow,
          width: Math.round(tabRect.width),
          height: Math.round(tabRect.height),
        };
      })()`);
      ctx.assert.ok(winTabMetrics, 'WindowTabBar elements missing');
      ctx.assert.equal(winTabMetrics.flexGrow, '1', `Expected .capy-win-tabs flexGrow="1", got "${winTabMetrics.flexGrow}"`);
      if (winTabMetrics.tabCount === 1) {
        ctx.assert.ok(
          winTabMetrics.width >= 220 && winTabMetrics.width <= 228,
          `Expected active single .capy-win-tab width ~224px, got ${winTabMetrics.width}px`,
        );
      }
      ctx.assert.equal(winTabMetrics.height, 28, `Expected .capy-win-tab height 28px, got ${winTabMetrics.height}px`);

      // 2. Expand steps and verify Chinese tool labels, <8 step search hidden, <6 minimap hidden,
      //    zero .capy-msg-actions-row, zero-height unhovered .capy-msg-rail, neutral .md-file-link, tight .md-body
      await ctx.clickSelector('.capy-activity-trigger:not(:disabled)', 'expand 2 tool steps');
      const stepLabels = await ctx.waitFor(
        `(() => {
          const titles = Array.from(document.querySelectorAll('.capy-step-title')).map((el) => (el.textContent || '').trim());
          return titles.length >= 2 ? titles : null;
        })()`,
        { label: 'localized tool step headers visible' },
      );
      for (const title of stepLabels) {
        ctx.assert.ok(!title.includes('mcp_captain_'), `Raw internal tool name leaked: ${title}`);
      }
      ctx.assert.ok(
        stepLabels.some((t) => t.includes('派发船员')) && stepLabels.some((t) => t.includes('创建任务')),
        `Expected Chinese tool labels for dispatch_crew and task_create, got: ${JSON.stringify(stepLabels)}`,
      );

      await new Promise((r) => setTimeout(r, 180));
      await ctx.evaluate(`(() => {
        const scroller = document.querySelector('.transcript-scroll');
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight;
          scroller.dispatchEvent(new Event('scroll'));
        }
      })()`);
      await new Promise((r) => setTimeout(r, 140));
      await ctx.evaluate(`(() => {
        const scroller = document.querySelector('.transcript-scroll');
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight;
          scroller.dispatchEvent(new Event('scroll'));
        }
      })()`);
      await ctx.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

      // 2b. Verify 896px alignment, $cost pill, 0 diff button & grounded .composer-shell (footer outside below)
      const alignAndFooter = await ctx.evaluate(`(() => {
        const tCol = document.querySelector('.transcript-col');
        const cInner = document.querySelector('.composer-inner');
        const shell = document.querySelector('.composer-shell');
        const footer = document.querySelector('.composer-area .composer-meta-footer');
        const costBtn = document.querySelector('.capy-main-card .capy-header-cost-btn');
        const diffBtns = document.querySelectorAll('.capy-diff-toggle-btn').length;
        if (!tCol || !cInner || !shell || !footer || !costBtn) return null;
        const shellR = shell.getBoundingClientRect();
        const footerR = footer.getBoundingClientRect();
        return {
          transcriptMaxW: getComputedStyle(tCol).maxWidth,
          composerMaxW: getComputedStyle(cInner).maxWidth,
          footerOutsideShell: !shell.contains(footer) && footerR.top >= shellR.bottom - 2,
          costText: (costBtn.textContent || '').trim(),
          diffBtns,
        };
      })()`);
      ctx.assert.ok(alignAndFooter, 'Missing 896px alignment or header cost pill nodes');
      ctx.assert.equal(alignAndFooter.transcriptMaxW, '896px', `Expected .transcript-col max-width 896px, got ${alignAndFooter.transcriptMaxW}`);
      ctx.assert.equal(alignAndFooter.composerMaxW, '896px', `Expected .composer-inner max-width 896px, got ${alignAndFooter.composerMaxW}`);
      ctx.assert.equal(alignAndFooter.footerOutsideShell, true, `Expected .composer-meta-footer outside below .composer-shell: ${JSON.stringify(alignAndFooter)}`);
      ctx.assert.ok(alignAndFooter.costText.startsWith('$'), `Expected $0.00 cost pill in header, got "${alignAndFooter.costText}"`);
      ctx.assert.equal(alignAndFooter.diffBtns, 0, 'Deprecated .capy-diff-toggle-btn must be removed from main header');

      // Attach a small test image in ChatPane to assert .composer-shell.is-grounded while .composer-meta-footer stays outside below
      await ctx.evaluate(`(async () => {
        const input = document.querySelector('.composer-card input[type="file"]');
        if (!input) throw new Error('Missing ChatPane file input');
        const canvas = document.createElement('canvas');
        canvas.width = 40;
        canvas.height = 40;
        const g = canvas.getContext('2d');
        g.fillStyle = '#3b5bdb';
        g.fillRect(0, 0, 40, 40);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const file = new File([blob], 'ground-check.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      const groundedState = await ctx.waitFor(
        `(() => {
          const shell = document.querySelector('.composer-shell.is-grounded');
          const chip = shell?.querySelector('.composer-attach-chip');
          const footer = document.querySelector('.composer-area .composer-meta-footer');
          if (!shell || !chip || !footer) return null;
          const sr = shell.getBoundingClientRect();
          const fr = footer.getBoundingClientRect();
          return { grounded: true, footerOutside: !shell.contains(footer) && fr.top >= sr.bottom - 2 };
        })()`,
        { label: '.composer-shell.is-grounded activates above external footer' },
      );
      ctx.assert.equal(groundedState.footerOutside, true, 'Footer must stay outside below .composer-shell.is-grounded');
      await ctx.clickSelector('.composer-card .composer-attach-remove', 'remove ground-check attachment');
      await ctx.waitFor('!document.querySelector(".composer-card .composer-attach-chip")', {
        label: 'ground-check attachment removed',
      });

      const chatMetrics = await ctx.evaluate(
        `(() => {
          const hasStepSearch = Boolean(document.querySelector('.capy-exec-search-input'));
          const hasMinimap = Boolean(document.querySelector('.chat-minimap'));
          const legacyActionsRows = document.querySelectorAll('.capy-msg-actions-row').length;
          const scroller = document.querySelector('.transcript-scroll');
          const sr = scroller ? scroller.getBoundingClientRect() : { top: 85, bottom: 560, left: 260, right: 1200 };

          const railChecks = [];
          let targetHostRect = null;
          for (const host of document.querySelectorAll('.msg-rail-host')) {
            const rail = host.querySelector('.capy-msg-rail');
            const track = host.querySelector('.capy-msg-rail-track');
            const body = host.querySelector('.md-body, .user-capsule');
            if (!rail || !track || !body) continue;
            const hr = host.getBoundingClientRect();
            const br = body.getBoundingClientRect();
            const rr = rail.getBoundingClientRect();
            const hCs = getComputedStyle(host);
            const tCs = getComputedStyle(track);
            const rCs = getComputedStyle(rail);
            const hostPadBottom = Number.parseFloat(hCs.paddingBottom) || 0;
            if (br.width > 0 && br.height > 0) {
              railChecks.push({
                trackPosition: tCs.position,
                unhoveredOpacity: rCs.opacity,
                railHeight: Math.round(rr.height),
                extraBottomPx: Math.round(hr.bottom - br.bottom - hostPadBottom),
              });
              if ((body.textContent || '').includes('构建、测试与验收体系')) {
                const visTop = Math.max(sr.top + 8, br.top + 8);
                const visBottom = Math.min(sr.bottom - 8, br.bottom - 8);
                targetHostRect = {
                  x: Math.round(br.left + Math.min(120, br.width / 2)),
                  y: Math.round((visTop + visBottom) / 2),
                };
              }
            }
          }

          const proses = Array.from(document.querySelectorAll('.md-body'));
          const targetProse = proses.find((p) => (p.textContent || '').includes('构建、测试与验收体系'));
          const olNumbers = [];
          let proseFontSize = '';
          let pMarginBottom = '';
          let lastChildMarginBottom = '';
          let listItemPMarginBottom = '';
          let nestedUlMarginTop = '';
          if (targetProse) {
            proseFontSize = getComputedStyle(targetProse).fontSize;
            const firstP = targetProse.querySelector(':scope > p');
            if (firstP) pMarginBottom = getComputedStyle(firstP).marginBottom;
            const lastChild = targetProse.querySelector(':scope > :last-child');
            if (lastChild) lastChildMarginBottom = getComputedStyle(lastChild).marginBottom;
            const liP = targetProse.querySelector('li > p');
            if (liP) listItemPMarginBottom = getComputedStyle(liP).marginBottom;
            const nestedUl = targetProse.querySelector('li > ul, li > ol');
            if (nestedUl) nestedUlMarginTop = getComputedStyle(nestedUl).marginTop;
            const topOls = Array.from(targetProse.querySelectorAll('ol')).filter(
              (el) => !el.parentElement?.closest('ol, ul'),
            );
            for (const ol of topOls) {
              let start = Number(ol.getAttribute('start') || '1');
              for (const li of ol.querySelectorAll(':scope > li')) {
                olNumbers.push(start++);
              }
            }
          }

          const fileLink = document.querySelector('.md-file-link');
          const fileLinkCs = fileLink ? getComputedStyle(fileLink) : null;
          const backdropFilters = [];
          for (const el of document.querySelectorAll('*')) {
            const cs = getComputedStyle(el);
            const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
            if (bf && bf !== 'none') {
              backdropFilters.push({ tag: el.tagName, cls: String(el.className || ''), bf });
              if (backdropFilters.length >= 5) break;
            }
          }

          return {
            hasStepSearch,
            hasMinimap,
            legacyActionsRows,
            railChecks,
            targetHostRect,
            olNumbers,
            proseFontSize,
            pMarginBottom,
            lastChildMarginBottom,
            listItemPMarginBottom,
            nestedUlMarginTop,
            fileLink: fileLinkCs
              ? {
                  display: fileLinkCs.display,
                  backgroundColor: fileLinkCs.backgroundColor,
                  color: fileLinkCs.color,
                }
              : null,
            backdropFilters,
          };
        })()`,
      );
      ctx.assert.equal(chatMetrics.hasStepSearch, false, 'Step search input must be hidden for < 8 steps');
      ctx.assert.equal(chatMetrics.hasMinimap, true, 'Chat minimap must render when minimapEntries.length > 0');
      ctx.assert.equal(chatMetrics.legacyActionsRows, 0, 'Legacy static .capy-msg-actions-row must be abolished');
      ctx.assert.ok(chatMetrics.railChecks.length >= 2, `Expected >=2 .msg-rail-host items, got ${chatMetrics.railChecks.length}`);
      for (const rc of chatMetrics.railChecks) {
        ctx.assert.equal(rc.trackPosition, 'absolute', 'Message rail track must be position:absolute with zero flow height');
        ctx.assert.equal(rc.unhoveredOpacity, '0', 'Message rail must stay opacity:0 when unhovered');
        ctx.assert.equal(rc.railHeight, 28, `Expected Capy message rail height 28px, got ${rc.railHeight}px`);
        ctx.assert.ok(rc.extraBottomPx <= 2, `Message rail reserved extra vertical height below message: ${rc.extraBottomPx}px`);
      }
      ctx.assert.deepEqual(chatMetrics.olNumbers, [1, 2, 3], `Expected continuous loose <ol> numbering [1,2,3], got ${JSON.stringify(chatMetrics.olNumbers)}`);
      ctx.assert.equal(chatMetrics.proseFontSize, '13px', `Expected .md-body font-size 13px, got ${chatMetrics.proseFontSize}`);
      ctx.assert.equal(chatMetrics.pMarginBottom, '9.75px', `Expected .md-body > p margin-bottom 9.75px (0.75em at 13px), got ${chatMetrics.pMarginBottom}`);
      ctx.assert.equal(chatMetrics.lastChildMarginBottom, '0px', `Expected .md-body > :last-child margin-bottom 0px, got ${chatMetrics.lastChildMarginBottom}`);
      if (chatMetrics.listItemPMarginBottom) {
        ctx.assert.equal(chatMetrics.listItemPMarginBottom, '0px', `Expected .md-body li > p margin-bottom 0px, got ${chatMetrics.listItemPMarginBottom}`);
      }
      ctx.assert.ok(chatMetrics.fileLink, 'Expected .md-file-link rendered in transcript');
      ctx.assert.equal(chatMetrics.fileLink.display, 'inline', `Expected .md-file-link display="inline", got "${chatMetrics.fileLink.display}"`);
      ctx.assert.equal(chatMetrics.backdropFilters.length, 0, `Forbidden backdrop-filter detected: ${JSON.stringify(chatMetrics.backdropFilters)}`);

      // Verify neutral non-blue .md-file-link color via browser computed sRGB conversion
      const fileLinkRgb = await ctx.evaluate(`(() => {
        const el = document.querySelector('.md-file-link');
        if (!el) return null;
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const probe = canvas.getContext('2d');
        const toRgb = (cssColor) => {
          if (!probe || !cssColor || cssColor === 'transparent' || cssColor === 'rgba(0, 0, 0, 0)') return null;
          probe.clearRect(0, 0, 1, 1);
          probe.fillStyle = cssColor;
          probe.fillRect(0, 0, 1, 1);
          const px = probe.getImageData(0, 0, 1, 1).data;
          return px[3] === 0 ? null : [px[0], px[1], px[2]];
        };
        const cs = getComputedStyle(el);
        return { bg: toRgb(cs.backgroundColor), fg: toRgb(cs.color), rawBg: cs.backgroundColor, rawFg: cs.color };
      })()`);
      if (fileLinkRgb?.bg) {
        const bgSpread = Math.max(...fileLinkRgb.bg) - Math.min(...fileLinkRgb.bg);
        ctx.assert.ok(bgSpread <= 20, `Expected neutral .md-file-link background (not bright blue pill), got ${fileLinkRgb.rawBg} -> ${JSON.stringify(fileLinkRgb.bg)}`);
      }
      if (fileLinkRgb?.fg) {
        const fgSpread = Math.max(...fileLinkRgb.fg) - Math.min(...fileLinkRgb.fg);
        ctx.assert.ok(fgSpread <= 24, `Expected neutral .md-file-link unhovered text color, got ${fileLinkRgb.rawFg} -> ${JSON.stringify(fileLinkRgb.fg)}`);
      }

      // Hover over target .msg-rail-host -> verify .capy-msg-rail reveals at opacity: 1
      ctx.assert.ok(chatMetrics.targetHostRect, 'Target .msg-rail-host coordinates missing');
      await ctx.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: chatMetrics.targetHostRect.x, y: chatMetrics.targetHostRect.y },
        ctx.sessionId,
      );
      const hoveredRail = await ctx.waitFor(
        `(() => {
          const proses = Array.from(document.querySelectorAll('.md-body'));
          const targetProse = proses.find((p) => (p.textContent || '').includes('构建、测试与验收体系'));
          const host = targetProse?.closest('.msg-rail-host');
          const rail = host?.querySelector('.capy-msg-rail');
          if (!rail) return null;
          const cs = getComputedStyle(rail);
          return cs.opacity === '1' ? { opacity: cs.opacity, height: Math.round(rail.getBoundingClientRect().height) } : null;
        })()`,
        { label: '.capy-msg-rail visible at opacity 1 on hover' },
      );
      ctx.assert.equal(hoveredRail.height, 28);
      await ctx.captureScreenshot('full-v7-chat-light-1280x720.png', '浅色对话与悬停消息操作栏 1280×720');
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 }, ctx.sessionId);

      await applyThemeAndVerify(ctx, 'dark');
      await ctx.captureScreenshot('full-v7-chat-dark-1280x720.png', '深色对话视图 1280×720');
      await applyThemeAndVerify(ctx, 'light');

      // 3. Minimap verification: >980px wide visible unhovered (in-view stays 8px; hovered/hinted expands to 24px + tooltip),
      //    768..980px auto-hide until hover, <768px display:none
      await ctx.clickByText('.capy-captain-row', '前端渲染官', 'switch to 前端渲染官 for minimap breakpoints check');
      await ctx.waitFor(
        `document.body.textContent.includes('验证 Minimap 与排版密度第 6 轮提问') && document.querySelectorAll('.chat-minimap .capy-minimap-tick-bar').length >= 6`,
        {
          label: '前端渲染官 transcript hydrated & >=6 minimap ticks mounted',
        },
      );
      const minimapWide = await ctx.evaluate(`(() => {
        const nav = document.querySelector('.chat-minimap');
        const rail = document.querySelector('.chat-minimap-rail');
        const activeBar = document.querySelector('.capy-minimap-tick[data-in-view="true"] .capy-minimap-tick-bar');
        const hoverTick = document.querySelector('.capy-minimap-tick:not([data-in-view="true"])') || document.querySelector('.capy-minimap-tick');
        const hoverBar = hoverTick?.querySelector('.capy-minimap-tick-bar');
        if (!nav || !rail || !hoverTick || !hoverBar) return null;
        const navCs = getComputedStyle(nav);
        const tickR = hoverTick.getBoundingClientRect();
        return {
          display: navCs.display,
          opacity: navCs.opacity,
          pointerEvents: navCs.pointerEvents,
          activeBarWidth: activeBar ? Math.round(activeBar.getBoundingClientRect().width) : null,
          hoverBarWidthBefore: Math.round(hoverBar.getBoundingClientRect().width),
          hoverX: Math.round(tickR.left + Math.max(4, tickR.width / 2)),
          hoverY: Math.round(tickR.top + tickR.height / 2),
        };
      })()`);
      ctx.assert.ok(minimapWide, 'Minimap nodes missing on wide viewport');
      ctx.assert.notEqual(minimapWide.display, 'none', 'Minimap should render at 1280px');
      ctx.assert.equal(minimapWide.opacity, '1', 'Wide (>980px) minimap must stay visible unhovered at opacity:1');
      ctx.assert.equal(minimapWide.pointerEvents, 'none', 'Minimap outer container must be pointer-events:none');
      if (minimapWide.activeBarWidth !== null) {
        ctx.assert.ok(minimapWide.activeBarWidth <= 11, `[data-in-view="true"] tick must stay ~8px unhinted, got ${minimapWide.activeBarWidth}px`);
      }

      await ctx.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: minimapWide.hoverX, y: minimapWide.hoverY },
        ctx.sessionId,
      );
      const minimapHovered = await ctx.waitFor(
        `(() => {
          const hinted = document.querySelector('.capy-minimap-tick[data-hinted="true"]');
          const bar = hinted?.querySelector('.capy-minimap-tick-bar');
          const tip = document.querySelector('.capy-minimap-tooltip');
          if (!hinted || !bar || !tip) return null;
          const barWidth = Math.round(bar.getBoundingClientRect().width);
          return barWidth >= 20 ? { barWidth, tipText: (tip.textContent || '').trim() } : null;
        })()`,
        { label: 'hovered minimap tick gets data-hinted="true", 24px bar & tooltip' },
      );
      ctx.assert.ok(minimapHovered.barWidth >= 20, `Expected hinted minimap tick ~24px, got ${minimapHovered.barWidth}px`);
      await ctx.captureScreenshot('full-minimap-hover-1280x720.png', '悬停微缩刻度条 data-hinted=true 展开 24px 与提示浮窗 1280×720');
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 }, ctx.sessionId);

      // Medium breakpoint (1100x720 -> .pane-body ~848px in 768..980px): opacity:0 unhovered -> opacity:1 on hover
      await ctx.setViewport(1100, 720);
      const minimapMedUnhovered = await ctx.waitFor(
        `(() => {
          const nav = document.querySelector('.chat-minimap');
          const rail = document.querySelector('.chat-minimap-rail');
          if (!nav || !rail) return null;
          const op = getComputedStyle(nav).opacity;
          const rr = rail.getBoundingClientRect();
          return op === '0' ? { opacity: op, hoverX: Math.round(rr.left + rr.width / 2), hoverY: Math.round(rr.top + rr.height / 2) } : null;
        })()`,
        { label: '768..980px minimap hides at opacity:0 when unhovered' },
      );
      await ctx.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x: minimapMedUnhovered.hoverX, y: minimapMedUnhovered.hoverY },
        ctx.sessionId,
      );
      await ctx.waitFor(
        `getComputedStyle(document.querySelector('.chat-minimap')).opacity === '1'`,
        { label: '768..980px minimap reveals at opacity:1 on hover' },
      );
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8 }, ctx.sessionId);

      // Narrow breakpoint (620x760 -> <768px): display:none
      await ctx.setViewport(620, 760);
      const minimapNarrowDisplay = await ctx.waitFor(
        `(() => {
          const nav = document.querySelector('.chat-minimap');
          return nav ? getComputedStyle(nav).display : 'missing';
        })()`,
        { label: 'chat-minimap display:none at <768px' },
      );
      ctx.assert.equal(minimapNarrowDisplay, 'none', `Expected .chat-minimap display:none at 620x760, got "${minimapNarrowDisplay}"`);
      await ctx.setViewport(1280, 720);

      // 4. Mandatory Half-Screen (900x760) Side-by-Side Tiled Split Test + Overview Sections & Crew Tab
      await ctx.clickByText('.capy-captain-row', '核心架构师', 'return to 核心架构师 for 900x760 split');
      await ctx.setViewport(900, 760);
      const toggleBeforeOpen = await ctx.waitFor(
        `(() => {
          const btn = document.querySelector('button.capy-bridge-toggle[aria-label="展开右侧面板"]');
          if (!btn) return null;
          return {
            overlayDots: btn.querySelectorAll('.dot-grid, .capy-bridge-crew-dot, .capy-bridge-alert-dot').length,
          };
        })()`,
        { label: 'right panel collapsed toggle button without overlay dots' },
      );
      ctx.assert.equal(toggleBeforeOpen.overlayDots, 0, 'Right panel toggle button must not overlay status dots');

      await ctx.clickSelector('button[aria-label="展开右侧面板"]', 'open right panel at 900x760 half-screen');
      await ctx.waitFor('Boolean(document.querySelector(".capy-side-card.bridge-panel .capy-side-header"))', {
        label: 'unified right panel open with 44px header at 900x760',
      });

      const splitMetrics = await ctx.evaluate(`(() => {
        const main = document.querySelector('.capy-main-card');
        const side = document.querySelector('.capy-side-card.bridge-panel');
        const mainHeader = main?.querySelector('.capy-card-header');
        const sideHeader = side?.querySelector('.capy-side-header');
        const sideTabs = Array.from(document.querySelectorAll('.capy-side-header [role="tablist"] [role="tab"]')).map((el) =>
          (el.textContent || '').trim(),
        );
        const overviewSectionTitles = Array.from(side?.querySelectorAll('.capy-rp-section-title') || []).map((el) =>
          (el.textContent || '').trim(),
        );
        const sectionHeadExtraBtns = Array.from(side?.querySelectorAll('.capy-rp-section-head button') || []).filter(
          (b) => !b.classList.contains('capy-rp-section-bar') && !b.classList.contains('capy-rp-drive-open-btn'),
        ).length;
        const driveThumbSheets = side?.querySelectorAll('.capy-drive-thumb-sheet').length || 0;
        const nonTransparentSectionBars = Array.from(side?.querySelectorAll('.capy-rp-section-bar') || [])
          .filter((b) => getComputedStyle(b).backgroundColor !== 'rgba(0, 0, 0, 0)')
          .map((b) => ({ text: (b.textContent || '').trim(), bg: getComputedStyle(b).backgroundColor }));
        if (!main || !side || !mainHeader || !sideHeader) return null;
        const mr = main.getBoundingClientRect();
        const sr = side.getBoundingClientRect();
        const mhr = mainHeader.getBoundingClientRect();
        const shr = sideHeader.getBoundingClientRect();
        return {
          isDrawer: side.classList.contains('is-drawer'),
          backdropCount: document.querySelectorAll('.capy-drawer-backdrop').length,
          legacySplitCrewCount: document.querySelectorAll('.capy-split-crew-card').length,
          overflowX: document.documentElement.scrollWidth - window.innerWidth,
          mainWidth: Math.round(mr.width),
          sideWidth: Math.round(sr.width),
          mainRight: Math.round(mr.right),
          sideLeft: Math.round(sr.left),
          topDiff: Math.round(Math.abs(mr.top - sr.top)),
          mainHeaderHeight: Math.round(mhr.height),
          sideHeaderHeight: Math.round(shr.height),
          sideTabs,
          overviewSectionTitles,
          sectionHeadExtraBtns,
          driveThumbSheets,
          nonTransparentSectionBars,
          hasPlusBtn: Boolean(side.querySelector('button[aria-label="打开右侧面板标签页"]')),
        };
      })()`);
      ctx.assert.ok(splitMetrics, 'Split panes missing at 900x760');
      ctx.assert.equal(splitMetrics.isDrawer, false, '900x760 half-screen MUST NOT render right panel as .is-drawer');
      ctx.assert.equal(splitMetrics.backdropCount, 0, '900x760 half-screen MUST NOT render .capy-drawer-backdrop over chat');
      ctx.assert.equal(splitMetrics.legacySplitCrewCount, 0, 'Legacy .capy-split-crew-card must be absent');
      ctx.assert.ok(splitMetrics.overflowX <= 1, `Horizontal overflow at 900x760 split: ${splitMetrics.overflowX}px`);
      ctx.assert.ok(splitMetrics.mainWidth >= 260 && splitMetrics.sideWidth >= 260, `Expected both panes >= 260px at 900x760, got ${JSON.stringify(splitMetrics)}`);
      ctx.assert.ok(splitMetrics.mainRight <= splitMetrics.sideLeft + 8 && splitMetrics.topDiff <= 2, `Expected side-by-side split layout at 900x760, got ${JSON.stringify(splitMetrics)}`);
      ctx.assert.equal(splitMetrics.mainHeaderHeight, 44, `Expected left pane header 44px, got ${splitMetrics.mainHeaderHeight}px`);
      ctx.assert.equal(splitMetrics.sideHeaderHeight, 44, `Expected right pane header 44px, got ${splitMetrics.sideHeaderHeight}px`);
      ctx.assert.equal(splitMetrics.sideTabs.length, 1, `Expected default right panel tab [概览] only, got ${JSON.stringify(splitMetrics.sideTabs)}`);
      ctx.assert.ok(splitMetrics.sideTabs[0].includes('概览'), `Expected default right tab to be 概览, got ${splitMetrics.sideTabs[0]}`);
      ctx.assert.equal(splitMetrics.sectionHeadExtraBtns, 0, 'Overview section headers must not show redundant 全部/+ buttons');
      ctx.assert.equal(
        splitMetrics.nonTransparentSectionBars.length,
        0,
        `Overview .capy-rp-section-bar must have transparent resting bg (matching state-rightpanel.png), got ${JSON.stringify(splitMetrics.nonTransparentSectionBars)}`,
      );
      ctx.assert.ok(splitMetrics.driveThumbSheets >= 1, `Expected .capy-drive-thumb-sheet document thumbnails in Drive section, got ${splitMetrics.driveThumbSheets}`);
      ctx.assert.equal(splitMetrics.hasPlusBtn, true, 'Missing + button in right pane header');
      await ctx.captureScreenshot('full-halfscreen-split-900x760.png', '半屏 900×760 平铺双栏分屏 概览标签页');

      // Click a crew row inside 概览 -> opens crew tab inside the SAME unified right panel .capy-side-header [role="tablist"]
      const hasOverviewCrewRow = await ctx.evaluate(
        `Array.from(document.querySelectorAll('.capy-side-card .capy-rp-row.is-clickable')).some((el) => (el.textContent || '').includes('OpenUI 与 Mermaid 联调船员'))`,
      );
      if (hasOverviewCrewRow) {
        await ctx.clickByText('.capy-side-card .capy-rp-row.is-clickable', 'OpenUI 与 Mermaid 联调船员', 'open crew tab from right overview');
        await ctx.waitFor(
          `document.querySelectorAll(".capy-side-header [role=\\"tablist\\"] [role=\\"tab\\"]").length >= 2 && Boolean(document.querySelector(".capy-side-header [role=\\"tablist\\"] [role=\\"tab\\"].is-crew.active")) && Boolean(document.querySelector(".capy-side-card .composer-meta-footer"))`,
          {
            label: 'crew tab added and active alongside 概览 in unified right panel',
          },
        );
        const crewTabSplit = await ctx.evaluate(`({
          isDrawer: Boolean(document.querySelector('.capy-side-card.is-drawer')),
          backdropCount: document.querySelectorAll('.capy-drawer-backdrop').length,
          tabs: Array.from(document.querySelectorAll('.capy-side-header [role="tablist"] [role="tab"]')).map((el) => (el.textContent || '').trim()),
          tabCodePrefixCount: document.querySelectorAll('.capy-side-header .capy-pane-tab-code').length,
          legacyHeroOrChipsCount: document.querySelectorAll('.captain-empty-hero, .starter-chip').length,
          sideFooterBadgeCount: document.querySelectorAll('.capy-side-card .composer-meta-footer .badge').length,
          sideHeaderArchiveBtnCount: document.querySelectorAll('.capy-side-header button[aria-label="归档船员"]').length,
          hasChatPane: Boolean(document.querySelector('.capy-side-card .chat-pane .composer-card')),
          hasEnvLink: Boolean(document.querySelector('.capy-side-card .composer-meta-footer .composer-env-link')),
        })`);
        ctx.assert.equal(crewTabSplit.isDrawer, false, 'Opening crew tab at 900x760 must stay tiled side-by-side');
        ctx.assert.equal(crewTabSplit.backdropCount, 0, 'Opening crew tab at 900x760 must have 0 backdrops');
        ctx.assert.equal(crewTabSplit.tabCodePrefixCount, 0, 'Crew tab must not render redundant .capy-pane-tab-code prefix');
        ctx.assert.equal(crewTabSplit.legacyHeroOrChipsCount, 0, 'Legacy .captain-empty-hero and .starter-chip must be removed');
        ctx.assert.equal(crewTabSplit.sideFooterBadgeCount, 0, 'Right crew pane .composer-meta-footer must have 0 .badge elements');
        ctx.assert.equal(crewTabSplit.sideHeaderArchiveBtnCount, 0, 'Right pane header must have 0 standalone 归档船员 buttons');
        ctx.assert.equal(crewTabSplit.hasChatPane, true, 'Crew pane must render .chat-pane and composer card');
        ctx.assert.equal(crewTabSplit.hasEnvLink, true, 'Empty crew pane must render quiet .composer-env-link in footer');
        await ctx.captureScreenshot('full-halfscreen-crew-tab-900x760.png', '半屏 900×760 右栏 概览+船员标签页');
      }

      // Truly narrow viewport (< 768px) uses drawer fallback
      await ctx.setViewport(620, 760);
      await ctx.waitFor('Boolean(document.querySelector(".capy-side-card.is-drawer") && document.querySelector(".capy-drawer-backdrop"))', {
        label: '<768px narrow viewport falls back to drawer + backdrop',
      });
      await ctx.setViewport(1280, 720);
      await ctx.clickSelector('.capy-side-card button[aria-label="收起右侧面板"]', 'close right panel cleanly');
      await ctx.waitFor('!document.querySelector(".capy-side-card")', { label: 'right panel closed' });

      // 5. Modal drag-selection safety: mousedown inside .modal-card + mouseup on backdrop keeps modal open
      await ctx.clickSelector('button[aria-label="新建船长"]', 'open NewCaptainModal for drag safety test');
      const cardRect = await ctx.waitFor(
        `(() => {
          const card = document.querySelector('.modal-card');
          const backdrop = document.querySelector('.modal-backdrop');
          if (!card || !backdrop) return null;
          const r = card.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 36) };
        })()`,
        { label: 'NewCaptainModal card and backdrop ready' },
      );
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cardRect.x, y: cardRect.y, button: 'left', clickCount: 1 }, ctx.sessionId);
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 8, y: 8, button: 'left' }, ctx.sessionId);
      await ctx.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 8, y: 8, button: 'left', clickCount: 1 }, ctx.sessionId);
      await new Promise((r) => setTimeout(r, 120));
      const modalStillOpen = await ctx.evaluate('Boolean(document.querySelector(".modal-card"))');
      ctx.assert.equal(modalStillOpen, true, 'Modal must stay open when pointer starts inside .modal-card and releases on backdrop');
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".modal-card")', { label: 'NewCaptainModal closed via Escape' });

      // 6. WindowTabBar + add button -> Home canvas minimalism -> bottom .composer-env-link shared popover -> Settings
      await ctx.clickSelector('button.capy-win-tab-add[aria-label="新建会话标签"]', 'go home via WindowTabBar + button');
      const homeMetrics = await ctx.waitFor(
        `(() => {
          const comp = document.querySelector('.capy-home-composer');
          const envBtn = document.querySelector('.composer-meta-footer.capy-composer-bottom-bar button.composer-env-link');
          const modelBtn = comp?.querySelector('.composer-model-unified-btn');
          const placeholder = comp?.querySelector('.composer-placeholder');
          if (!comp || !envBtn || !modelBtn || !placeholder) return null;
          const compR = comp.getBoundingClientRect();
          const envR = envBtn.getBoundingClientRect();
          const clippedShortLabels = Array.from(
            document.querySelectorAll('.composer-picker-label, .capy-pane-tab-title, .capy-pane-tab-label, .capy-win-tab-label, .capy-model-detail-name, .lightbox-title'),
          )
            .filter((el) => el.getBoundingClientRect().width > 0 && el.scrollWidth <= el.clientWidth + 1)
            .filter((el) => {
              const cs = getComputedStyle(el);
              return cs.maskImage !== 'none' || cs.webkitMaskImage !== 'none';
            })
            .map((el) => ({ cls: el.className, text: (el.textContent || '').trim(), mask: getComputedStyle(el).webkitMaskImage }));
          return {
            legacyCtxRow: document.querySelectorAll('.capy-home-context-row').length,
            legacyCtxBtn: document.querySelectorAll('.capy-home-ctx-btn').length,
            legacyQuickRow: document.querySelectorAll('.capy-home-quick-row').length,
            composerModeBtn: document.querySelectorAll('.composer-mode-btn').length,
            envBelowComposer: envR.top >= compR.bottom - 2,
            modelLabel: (modelBtn.textContent || '').replace(/\\s+/g, ' ').trim(),
            placeholderText: (placeholder.textContent || '').trim(),
            clippedShortLabels,
          };
        })()`,
        { label: 'Home composer stage with bottom env bar ready' },
      );
      ctx.assert.equal(homeMetrics.legacyCtxRow, 0, 'Legacy .capy-home-context-row must be removed');
      ctx.assert.equal(homeMetrics.legacyCtxBtn, 0, 'Legacy .capy-home-ctx-btn must be removed');
      ctx.assert.equal(homeMetrics.legacyQuickRow, 0, 'Legacy .capy-home-quick-row must be removed');
      ctx.assert.equal(homeMetrics.composerModeBtn, 0, 'Legacy .composer-mode-btn must be absent on Home');
      ctx.assert.equal(homeMetrics.envBelowComposer, true, 'Home env bar must sit below .capy-home-composer');
      ctx.assert.ok(homeMetrics.placeholderText.includes('问点什么'), `Expected Home placeholder "问点什么", got "${homeMetrics.placeholderText}"`);
      ctx.assert.equal(/\)\s*Neon\b/i.test(homeMetrics.modelLabel) || /\bNeon\s+Neon\b/i.test(homeMetrics.modelLabel), false, `Duplicate Neon in Home model label: "${homeMetrics.modelLabel}"`);
      ctx.assert.equal(
        homeMetrics.clippedShortLabels.length,
        0,
        `Non-overflowing short labels must not apply .mask-fade-r gradient clipping: ${JSON.stringify(homeMetrics.clippedShortLabels)}`,
      );
      await ctx.captureScreenshot('full-home-light-1280x720.png', '首页新建会话极简输入框 1280×720');

      // Verify Home image attachment chip wires onPreviewImage -> ImageLightbox (#41 / #46)
      const homeAttachOk = await ctx.evaluate(`(async () => {
        const input = document.querySelector('.capy-home-composer input[type="file"]');
        if (!input) return false;
        const canvas = document.createElement('canvas');
        canvas.width = 48;
        canvas.height = 48;
        const g = canvas.getContext('2d');
        g.fillStyle = '#3b5bdb';
        g.fillRect(0, 0, 48, 48);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
        const file = new File([blob], 'home-preview-check.png', { type: 'image/png' });
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      ctx.assert.equal(homeAttachOk, true, 'Home composer hidden image input should accept file');
      await ctx.clickSelector('.capy-home-composer .composer-attach-chip button[aria-label^="预览图片 "]', 'open Home image attachment lightbox');
      await ctx.waitFor('Boolean(document.querySelector(".lightbox-overlay[role=\\"dialog\\"]"))', {
        label: 'Home image attachment opened ImageLightbox',
      });
      await ctx.pressKey('Escape', 'Escape', 0, 27);
      await ctx.waitFor('!document.querySelector(".lightbox-overlay")', { label: 'Home ImageLightbox closed via Escape' });
      await ctx.clickSelector('.capy-home-composer .composer-attach-remove', 'remove test Home attachment chip');

      await ctx.clickSelector('.composer-meta-footer.capy-composer-bottom-bar button.composer-env-link', 'open Home env menu');
      await ctx.waitFor('Boolean(document.querySelector(".ws-picker-popover[role=\\"dialog\\"]"))', {
        label: 'Home shared WorkspacePickerPopover open',
      });
      await ctx.clickByText('.ws-picker-popover .ws-picker-runtime-actions button', '环境设置', 'deep-link to runtime settings from Home env popover');
      const activeSettingsTitle = await ctx.waitFor(
        `(() => {
          const nav = document.querySelector('.capy-settings-nav-item.is-active');
          const pageTitle = document.querySelector('.capy-settings-page .capy-settings-page-title');
          return nav && pageTitle ? (nav.textContent || '').trim() : null;
        })()`,
        { label: 'runtime section active and SettingsView rendered' },
      );
      ctx.assert.ok(activeSettingsTitle.includes('运行环境与节点'), `Expected runtime settings section active, got ${activeSettingsTitle}`);
      await ctx.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      await ctx.captureScreenshot('full-settings-light-1280x720.png', '设置运行环境页 1280×720');

      await ctx.clickByText('.capy-settings-nav-item', '模型与编排', 'switch to models settings section');
      await ctx.clickByText('.capy-settings-page button', '添加自定义模型', 'open custom model form to inspect .capy-settings-subrow');
      const modelSubrowCheck = await ctx.waitFor(
        `(() => {
          const row = document.querySelector('.capy-custom-model-form label.capy-settings-row.capy-settings-subrow.is-clickable');
          if (!row) return null;
          const desc = row.querySelector('.capy-settings-row-desc')?.textContent || '';
          return {
            display: getComputedStyle(row).display,
            hasNewCopy: desc.includes('低 / 中等 / 高 / 最高'),
          };
        })()`,
        { label: 'ModelsSection custom model form .capy-settings-row.capy-settings-subrow' },
      );
      ctx.assert.equal(modelSubrowCheck.display, 'flex', `Expected flex layout on ModelsSection subrow, got ${modelSubrowCheck.display}`);
      ctx.assert.equal(modelSubrowCheck.hasNewCopy, true, 'Expected updated "低 / 中等 / 高 / 最高" copy in ModelsSection');
      await ctx.clickByText('.capy-custom-model-form button', '取消', 'close custom model form');

      await ctx.clickByText('.capy-settings-nav-item', '舰队与调度', 'switch to fleet settings section');
      await ctx.clickSelector('.capy-crew-collapse-btn', 'expand per-role crew overrides in Fleet settings');
      const fleetCardNesting = await ctx.evaluate(`(() => {
        const page = document.querySelector('.capy-settings-page');
        const panelBg = page ? getComputedStyle(page).backgroundColor : '';
        const items = Array.from(
          document.querySelectorAll('.capy-settings-group .capy-crew-collapse-btn, .capy-settings-group .capy-crew-role-row, .capy-settings-group .capy-info-callout'),
        );
        const bgs = items.map((el) => ({ cls: el.className, bg: getComputedStyle(el).backgroundColor }));
        const nestedCount = bgs.filter((x) => x.bg === panelBg && x.bg !== 'rgba(0, 0, 0, 0)').length;
        return { count: items.length, panelBg, nestedCount, bgs };
      })()`);
      ctx.assert.ok(fleetCardNesting.count >= 2, `Expected >=2 Fleet subrows/collapse controls, got ${fleetCardNesting.count}`);
      ctx.assert.equal(fleetCardNesting.nestedCount, 0, `Fleet sub-elements inside white .capy-settings-group must not nest gray var(--panel) cards: ${JSON.stringify(fleetCardNesting)}`);
      await ctx.setInputValue('input[aria-label="Worktree 存储根目录"]', 'C:\\Worktrees', 'set worktreeBaseDir input');
      const dirtyBannerCount = await ctx.evaluate('document.querySelectorAll(".capy-settings-dirty-banner").length');
      ctx.assert.equal(dirtyBannerCount, 0, 'Settings Fleet section must auto-save without legacy .capy-settings-dirty-banner');
      await ctx.setInputValue('input[aria-label="Worktree 存储根目录"]', '', 'restore worktreeBaseDir input');

      await ctx.clickSelector('.settings-sidebar-back-btn', 'exit single-layer settings');
      await ctx.waitFor('Boolean(document.querySelector(".capy-captain-row"))', {
        label: 'sidebar captain list restored after exiting settings',
      });

      ctx.assertZeroErrors('v7-capy-polish');
      return {
        winTabMetrics,
        alignAndFooter,
        groundedState,
        stepLabels,
        olNumbers: chatMetrics.olNumbers,
        minimapWide,
        minimapHovered,
        splitMetrics,
        homeMetrics,
        activeSettingsTitle,
      };
    },
  },
];

function selectScenarios(opts) {
  const inSuite = SCENARIOS.filter((s) => s.suites.includes(opts.suite));
  if (!opts.scenarios) return inSuite;
  const matched = SCENARIOS.filter((s) => opts.scenarios.has(s.id));
  const missing = [...opts.scenarios].filter((id) => !SCENARIOS.some((s) => s.id === id));
  assert.equal(missing.length, 0, `Unknown scenario ID(s): ${missing.join(', ')}`);
  return matched;
}

export async function runUiVerification(opts) {
  const browser = await detectBrowser(opts.browser);
  log(`Browser driver: ${browser.kind} (${browser.browserPath}) via ${browser.driver}`);

  let bundleCheck = null;
  if (!opts.skipBundleCheck) {
    bundleCheck = verifyUiBundle(opts.bundle);
    if (bundleCheck.mode === 'multi-file') {
      log(
        `Bundle check passed (multi-file): initial entry ${bundleCheck.initialEntryBytes} bytes (${bundleCheck.initialEntryMib} MiB < 2.5 MiB; index.html + ${bundleCheck.entryAssetRefs.length} entry ref(s)), total dist/ui ${bundleCheck.totalBytes} bytes (${bundleCheck.totalMib} MiB), ${bundleCheck.jsChunks} JS chunk(s), ${bundleCheck.cssAssets} CSS asset(s), ${bundleCheck.totalFiles} file(s), zero external script/link tags`,
      );
    } else {
      log(
        `Bundle check passed (single-file): ${bundleCheck.bytes} bytes (${bundleCheck.mib} MiB < 5 MiB), zero external script/link tags`,
      );
    }
  }

  const selectedScenarios = selectScenarios(opts);
  if (opts.dryRun) {
    if (!opts.url) {
      assert.ok(fs.existsSync(opts.exe), `Desktop executable not found for --dry-run: ${opts.exe}`);
    }
    log(
      `Dry-run passed: suite=${opts.suite}, scenarios=${selectedScenarios.map((s) => `${s.id}(${s.status})`).join(', ')}, target=${opts.url || opts.exe}`,
    );
    return {
      dryRun: true,
      browser,
      bundleCheck,
      scenarios: selectedScenarios.map((s) => ({ id: s.id, status: s.status })),
      screenshots: [],
    };
  }

  const tempRoot = createOwnedTempRoot();
  let serverChild = null;
  let browserChild = null;
  let cdp = null;
  let cleaningPromise = null;

  const cleanup = async () => {
    if (cleaningPromise) return cleaningPromise;
    cleaningPromise = (async () => {
      const gracefulBrowserClose =
        cdp && cdp.ws.readyState === WebSocket.OPEN ? () => cdp.send('Browser.close') : null;
      await stopChildProcess(browserChild, gracefulBrowserClose);
      if (cdp) cdp.close();
      await stopChildProcess(serverChild);
      await cleanupOwnedTempRoot(tempRoot.runRoot);
    })();
    return cleaningPromise;
  };

  const makeSignalHandler = (signal, exitCode) => () => {
    log(`Received ${signal}, cleaning up owned subprocesses and temporary directory...`);
    cleanup()
      .catch((err) => {
        console.error(`[verify-ui] Cleanup error on ${signal}:`, err);
      })
      .finally(() => {
        process.exit(exitCode);
      });
  };

  const onSigInt = makeSignalHandler('SIGINT', 130);
  const onSigTerm = makeSignalHandler('SIGTERM', 143);
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  try {
    let endpoint;
    if (opts.url) {
      endpoint = { url: opts.url, port: Number(new URL(opts.url).port) || 80, token: null };
      log(`Using existing URL: ${endpoint.url}`);
    } else {
      const started = await spawnHeadlessServer(opts.exe, tempRoot.dataDir, opts.timeoutMs);
      serverChild = started.child;
      endpoint = started.endpoint;
      log(`Headless server listening at ${endpoint.url}`);
    }

    const browserStarted = await spawnHeadlessBrowser(
      browser.browserPath,
      tempRoot.browserProfileDir,
      opts.timeoutMs,
    );
    browserChild = browserStarted.child;

    cdp = new CdpClient(browserStarted.wsUrl, opts.timeoutMs);
    await cdp.open();
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);

    const restartServerWithSeed = opts.url
      ? null
      : async (seedFn) => {
          await stopChildProcess(serverChild);
          serverChild = null;
          await seedFn(tempRoot.dataDir);
          const restarted = await spawnHeadlessServer(opts.exe, tempRoot.dataDir, opts.timeoutMs);
          serverChild = restarted.child;
          endpoint = restarted.endpoint;
          ctx.endpoint = endpoint;
          log(`Headless server restarted with seeded fixtures at ${endpoint.url}`);
          return endpoint;
        };

    const ctx = createPageContext({
      cdp,
      sessionId,
      screenshotDir: opts.screenshotDir,
      endpoint,
      opts,
      restartServerWithSeed,
    });

    const results = [];
    for (const scenario of selectedScenarios) {
      if (scenario.status !== 'active' || typeof scenario.run !== 'function') {
        if (opts.strictFull) {
          throw new Error(`Reserved scenario "${scenario.id}" is not implemented (${scenario.pendingWave || 'future wave'})`);
        }
        log(`[SKIPPED/RESERVED] ${scenario.id} (${scenario.pendingWave || 'future wave'}): ${scenario.title}`);
        results.push({ id: scenario.id, status: 'reserved' });
        continue;
      }
      log(`[RUN] ${scenario.id} — ${scenario.title}`);
      const detail = await scenario.run(ctx);
      results.push({ id: scenario.id, status: 'passed', detail });
      log(`[PASS] ${scenario.id}`);
    }

    ctx.assertZeroErrors('final-suite-check');

    for (const shot of ctx.screenshots) {
      log(`Screenshot: ${shot.path} | ${shot.description} (${shot.bytes} bytes)`);
    }
    log(
      `Verification complete (suite=${opts.suite}): ${results.filter((r) => r.status === 'passed').length} passed, ${results.filter((r) => r.status === 'reserved').length} reserved, 0 console.error, 0 uncaught exceptions.`,
    );

    return {
      dryRun: false,
      browser,
      bundleCheck,
      results,
      screenshots: ctx.screenshots,
      consoleErrors: ctx.consoleErrors,
      uncaughtExceptions: ctx.uncaughtExceptions,
    };
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    await cleanup();
    log(`Cleaned temporary root: ${tempRoot.runRoot} (exists=${fs.existsSync(tempRoot.runRoot)})`);
  }
}

const isCliEntry =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[verify-ui] Argument error: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  runUiVerification(opts).catch((err) => {
    console.error('[verify-ui] FAILED:', err);
    process.exit(1);
  });
}
