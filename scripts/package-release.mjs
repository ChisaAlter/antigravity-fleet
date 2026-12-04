import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const ALL_TARGETS = ['windows-amd64', 'darwin-arm64', 'darwin-amd64'];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseArgs(argv) {
  let targets = [...ALL_TARGETS];
  let skipUi = false;
  let outDir = path.join(REPO_ROOT, 'dist', 'release');

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-ui') {
      skipUi = true;
    } else if (arg.startsWith('--targets=')) {
      targets = arg
        .slice('--targets='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--targets' && i + 1 < argv.length) {
      i += 1;
      targets = argv[i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--out-dir=')) {
      outDir = path.resolve(REPO_ROOT, arg.slice('--out-dir='.length));
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      i += 1;
      outDir = path.resolve(REPO_ROOT, argv[i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (targets.length === 0) {
    throw new Error('At least one target must be specified via --targets');
  }
  const uniqueTargets = [];
  const seen = new Set();
  for (const t of targets) {
    if (!ALL_TARGETS.includes(t)) {
      throw new Error(`Unsupported target "${t}". Valid targets: ${ALL_TARGETS.join(', ')}`);
    }
    if (!seen.has(t)) {
      seen.add(t);
      uniqueTargets.push(t);
    }
  }
  return { targets: uniqueTargets, skipUi, outDir };
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function runNpmBuildUi() {
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm run build:ui'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
  } else {
    execFileSync('npm', ['run', 'build:ui'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
  }
}

function runBuildPiHost() {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-pi-host.mjs')], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
}

function collectDirManifest(rootDir) {
  const map = new Map();
  if (!fs.existsSync(rootDir)) {
    return map;
  }
  const walk = (dirPath) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
        if (rel === '.gitkeep') {
          continue;
        }
        map.set(rel, sha256File(fullPath));
      }
    }
  };
  walk(rootDir);
  return map;
}

function manifestsEqual(left, right) {
  if (left.size !== right.size) {
    return false;
  }
  for (const [rel, hash] of left.entries()) {
    if (right.get(rel) !== hash) {
      return false;
    }
  }
  return true;
}

function syncEmbeddedUi(distUiDir, embedDir) {
  const distUiHtml = path.join(distUiDir, 'index.html');
  if (!fs.existsSync(distUiHtml)) {
    throw new Error(`Missing built UI bundle at ${distUiHtml}`);
  }
  fs.mkdirSync(embedDir, { recursive: true });
  const srcManifest = collectDirManifest(distUiDir);
  if (srcManifest.size === 0 || !srcManifest.has('index.html')) {
    throw new Error(`Frontend build directory ${distUiDir} is empty or missing index.html`);
  }
  const dstManifest = collectDirManifest(embedDir);
  if (manifestsEqual(srcManifest, dstManifest)) {
    console.log(`  ui_embed/ is already up to date (${srcManifest.size} files).`);
    return;
  }

  const resolvedEmbedRoot = path.resolve(embedDir);
  for (const oldRel of dstManifest.keys()) {
    if (!srcManifest.has(oldRel)) {
      const oldFull = path.resolve(resolvedEmbedRoot, ...oldRel.split('/'));
      if (oldFull.startsWith(resolvedEmbedRoot + path.sep)) {
        fs.rmSync(oldFull, { force: true });
      }
    }
  }

  let copiedCount = 0;
  for (const [rel, hash] of srcManifest.entries()) {
    if (dstManifest.get(rel) === hash) {
      continue;
    }
    const srcFile = path.join(distUiDir, ...rel.split('/'));
    const dstFile = path.join(resolvedEmbedRoot, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dstFile), { recursive: true });
    fs.copyFileSync(srcFile, dstFile);
    copiedCount += 1;
  }

  const pruneEmptyDirs = (dirPath) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const sub = path.join(dirPath, entry.name);
        pruneEmptyDirs(sub);
        if (fs.readdirSync(sub).length === 0) {
          fs.rmdirSync(sub);
        }
      }
    }
  };
  pruneEmptyDirs(resolvedEmbedRoot);
  console.log(`  Synced dist/ui/ -> desktop/cmd/captain-desktop/ui_embed/ (${srcManifest.size} total files, ${copiedCount} updated).`);
}

function resolveGoBuildEnv() {
  const baseEnv = { ...process.env };
  const envScript = (process.env.CAPTAIN_GO_ENV_SCRIPT || '').trim();
  if (envScript) {
    if (!fs.existsSync(envScript)) {
      throw new Error(`CAPTAIN_GO_ENV_SCRIPT not found: ${envScript}`);
    }
    const shellExe = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
    const psScript = [
      '$ErrorActionPreference = "Stop"',
      '$target = $env:CAPTAIN_GO_ENV_TARGET',
      '. $target',
      'Get-ChildItem Env: | ForEach-Object { [pscustomobject]@{ k = $_.Name; v = $_.Value } } | ConvertTo-Json -Compress',
    ].join('; ');

    const raw = execFileSync(shellExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
      cwd: REPO_ROOT,
      env: { ...baseEnv, CAPTAIN_GO_ENV_TARGET: envScript },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(raw.trim());
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const item of entries) {
      if (item && typeof item.k === 'string' && typeof item.v === 'string') {
        baseEnv[item.k] = item.v;
      }
    }
  }
  baseEnv.CGO_ENABLED = '0';
  return baseEnv;
}

function parsePngDimensions(pngBuf, assetPath) {
  if (pngBuf.length < 24 || !pngBuf.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error(`Invalid PNG header in ${assetPath}`);
  }
  const chunkType = pngBuf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new Error(`Missing PNG IHDR chunk in ${assetPath}`);
  }
  return {
    width: pngBuf.readUInt32BE(16),
    height: pngBuf.readUInt32BE(20),
  };
}

function buildPngIco(pngBuf, width, height) {
  const wByte = width >= 256 ? 0 : width & 0xff;
  const hByte = height >= 256 ? 0 : height & 0xff;
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(1, 4); // count = 1
  header.writeUInt8(wByte, 6);
  header.writeUInt8(hByte, 7);
  header.writeUInt8(0, 8); // color palette
  header.writeUInt8(0, 9); // reserved
  header.writeUInt16LE(1, 10); // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(pngBuf.length, 14);
  header.writeUInt32LE(22, 18); // image offset
  return Buffer.concat([header, pngBuf]);
}

function buildAppleIcns(pngBuf) {
  const chunkLen = 8 + pngBuf.length;
  const totalLen = 8 + chunkLen;
  const out = Buffer.alloc(totalLen);
  out.write('icns', 0, 4, 'ascii');
  out.writeUInt32BE(totalLen, 4);
  out.write('ic08', 8, 4, 'ascii'); // 256x256 PNG icon chunk
  out.writeUInt32BE(chunkLen, 12);
  pngBuf.copy(out, 16);
  return out;
}

function buildInfoPlist(version) {
  const escapeXml = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

  const ver = escapeXml(version);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Whitehole</string>
  <key>CFBundleDisplayName</key>
  <string>Whitehole</string>
  <key>CFBundleIdentifier</key>
  <string>com.chisaalter.whitehole-desktop</string>
  <key>CFBundleExecutable</key>
  <string>captain-desktop</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${ver}</string>
  <key>CFBundleVersion</key>
  <string>${ver}</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date) {
  const year = Math.max(1980, date.getUTCFullYear());
  const dosTime =
    ((date.getUTCHours() & 0x1f) << 11) |
    ((date.getUTCMinutes() & 0x3f) << 5) |
    ((date.getUTCSeconds() >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getUTCMonth() + 1) & 0x0f) << 5) |
    (date.getUTCDate() & 0x1f);
  return { dosTime, dosDate };
}

function writeZipArchive(outZipPath, entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const now = new Date();

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const compressed = zlib.deflateRawSync(rawData, { level: 6 });
    const useDeflate = compressed.length < rawData.length;
    const payload = useDeflate ? compressed : rawData;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawData);
    const { dosTime, dosDate } = toDosTimeDate(entry.mtime || now);
    const mode = entry.mode ?? 0o644;
    const externalAttr = (((0o100000 | mode) & 0xffff) << 16) >>> 0;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra length
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, payload);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // UNIX + 2.0
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(externalAttr, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);

    centralParts.push(cdh);
    offset += lfh.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  fs.writeFileSync(outZipPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

function splitTarPath(unixPath) {
  const buf = Buffer.from(unixPath, 'utf8');
  if (buf.length <= 100) {
    return { name: unixPath, prefix: '' };
  }
  const idx = unixPath.lastIndexOf('/');
  if (idx > 0) {
    const prefix = unixPath.slice(0, idx);
    const name = unixPath.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  throw new Error(`Tar entry path exceeds USTAR limits: ${unixPath}`);
}

function writeTarOctal(buf, offset, length, value) {
  const octal = value.toString(8).padStart(length - 1, '0');
  buf.write(octal, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function writeTarGzArchive(outTgzPath, entries) {
  const blocks = [];
  const defaultMtimeSec = Math.floor(Date.now() / 1000);

  for (const entry of entries) {
    const isDir = entry.type === 'dir';
    let unixPath = entry.name.replace(/\\/g, '/');
    if (isDir && !unixPath.endsWith('/')) {
      unixPath += '/';
    }
    const { name, prefix } = splitTarPath(unixPath);
    const data = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const mode = entry.mode ?? (isDir ? 0o755 : 0o644);
    const mtimeSec = entry.mtimeSec ?? defaultMtimeSec;

    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
    writeTarOctal(header, 100, 8, mode & 0o7777);
    writeTarOctal(header, 108, 8, 0);
    writeTarOctal(header, 116, 8, 0);
    writeTarOctal(header, 124, 12, data.length);
    writeTarOctal(header, 136, 12, mtimeSec);
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header.write(isDir ? '5' : '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    writeTarOctal(header, 329, 8, 0);
    writeTarOctal(header, 337, 8, 0);
    if (prefix) {
      header.write(prefix, 345, Math.min(155, Buffer.byteLength(prefix, 'utf8')), 'utf8');
    }

    let sum = 0;
    for (let i = 0; i < 512; i += 1) {
      sum += header[i];
    }
    const chk = sum.toString(8).padStart(6, '0');
    header.write(chk, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }

  // Two 512-byte zero blocks mark end of USTAR stream.
  blocks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(blocks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 6 });
  fs.mkdirSync(path.dirname(outTgzPath), { recursive: true });
  fs.writeFileSync(outTgzPath, gzBuf);
}

function buildGoBinary({ goos, goarch, ldflags, outPath, desktopDir, goEnv }) {
  console.log(`  Building GOOS=${goos} GOARCH=${goarch} -> ${path.basename(outPath)}`);
  execFileSync('go', ['build', '-trimpath', `-ldflags=${ldflags}`, '-o', outPath, './cmd/captain-desktop'], {
    cwd: desktopDir,
    env: {
      ...goEnv,
      GOOS: goos,
      GOARCH: goarch,
      CGO_ENABLED: '0',
    },
    stdio: 'inherit',
  });
}

function safeRemoveStaging(dirPath) {
  if (!dirPath) return;
  try {
    const resolved = path.resolve(dirPath);
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to recursively remove symlinked staging root: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn(`Warning: failed to clean staging dir ${dirPath}:`, err.message);
    }
  }
}

function main() {
  const { targets, skipUi, outDir } = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const version = pkg.version || '0.1.0';

  const desktopDir = path.join(REPO_ROOT, 'desktop');
  const distUiDir = path.join(REPO_ROOT, 'dist', 'ui');
  const embedDir = path.join(desktopDir, 'cmd', 'captain-desktop', 'ui_embed');
  const iconPngPath = path.join(desktopDir, 'cmd', 'captain-desktop', 'assets', 'icon.png');
  const licensePath = path.join(REPO_ROOT, 'LICENSE');
  const readmeEnPath = path.join(REPO_ROOT, 'README.md');
  const readmeZhPath = path.join(REPO_ROOT, 'README.zh-CN.md');

  console.log(`[1/4] Preparing frontend bundle (version v${version})...`);
  if (!skipUi) {
    runNpmBuildUi();
  }
  syncEmbeddedUi(distUiDir, embedDir);
  runBuildPiHost();

  console.log('[2/4] Preparing Go toolchain environment & icon containers...');
  const goEnv = resolveGoBuildEnv();
  const iconPng = fs.readFileSync(iconPngPath);
  const { width, height } = parsePngDimensions(iconPng, iconPngPath);
  const appIco = buildPngIco(iconPng, width, height);
  const appIcns = buildAppleIcns(iconPng);
  const piHostDir = path.join(REPO_ROOT, 'dist', 'pi-host');
  const piHostBundleBuf = fs.readFileSync(path.join(piHostDir, 'pi-host.bundle.mjs'));
  const piHostPkgBuf = fs.readFileSync(path.join(piHostDir, 'package.json'));
  const licenseBuf = fs.readFileSync(licensePath);
  const readmeEnBuf = fs.readFileSync(readmeEnPath);
  const readmeZhBuf = fs.readFileSync(readmeZhPath);
  const infoPlistBuf = Buffer.from(buildInfoPlist(version), 'utf8');
  const pkgInfoBuf = Buffer.from('APPL????', 'ascii');

  fs.mkdirSync(outDir, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'whitehole-desktop-pkg-'));
  const producedFiles = [];

  try {
    console.log(`[3/4] Compiling & packaging targets: ${targets.join(', ')}...`);
    for (const target of targets) {
      if (target === 'windows-amd64') {
        const binPath = path.join(stagingRoot, 'captain-desktop-windows-amd64.exe');
        buildGoBinary({
          goos: 'windows',
          goarch: 'amd64',
          ldflags: '-s -w -H=windowsgui',
          outPath: binPath,
          desktopDir,
          goEnv,
        });
        const archiveName = `whitehole-desktop-v${version}-windows-amd64.zip`;
        const archivePath = path.join(outDir, archiveName);
        const prefix = 'whitehole-desktop-windows-amd64';
        writeZipArchive(archivePath, [
          { name: `${prefix}/captain-desktop.exe`, data: fs.readFileSync(binPath), mode: 0o755 },
          { name: `${prefix}/app.ico`, data: appIco, mode: 0o644 },
          { name: `${prefix}/pi-host/pi-host.bundle.mjs`, data: piHostBundleBuf, mode: 0o644 },
          { name: `${prefix}/pi-host/package.json`, data: piHostPkgBuf, mode: 0o644 },
          { name: `${prefix}/LICENSE`, data: licenseBuf, mode: 0o644 },
          { name: `${prefix}/README.md`, data: readmeEnBuf, mode: 0o644 },
          { name: `${prefix}/README.zh-CN.md`, data: readmeZhBuf, mode: 0o644 },
        ]);
        producedFiles.push(archivePath);
        console.log(`  Created ${archiveName}`);
        continue;
      }

      const goarch = target === 'darwin-arm64' ? 'arm64' : 'amd64';
      const binPath = path.join(stagingRoot, `captain-desktop-${target}`);
      buildGoBinary({
        goos: 'darwin',
        goarch,
        ldflags: '-s -w',
        outPath: binPath,
        desktopDir,
        goEnv,
      });
      const archiveName = `whitehole-desktop-v${version}-${target}.tar.gz`;
      const archivePath = path.join(outDir, archiveName);
      const appRoot = 'Whitehole.app';
      writeTarGzArchive(archivePath, [
        { type: 'dir', name: `${appRoot}/`, mode: 0o755 },
        { type: 'dir', name: `${appRoot}/Contents/`, mode: 0o755 },
        { type: 'dir', name: `${appRoot}/Contents/MacOS/`, mode: 0o755 },
        { type: 'dir', name: `${appRoot}/Contents/Resources/`, mode: 0o755 },
        { type: 'file', name: `${appRoot}/Contents/Info.plist`, data: infoPlistBuf, mode: 0o644 },
        { type: 'file', name: `${appRoot}/Contents/PkgInfo`, data: pkgInfoBuf, mode: 0o644 },
        {
          type: 'file',
          name: `${appRoot}/Contents/MacOS/captain-desktop`,
          data: fs.readFileSync(binPath),
          mode: 0o755,
        },
        { type: 'dir', name: `${appRoot}/Contents/MacOS/pi-host/`, mode: 0o755 },
        {
          type: 'file',
          name: `${appRoot}/Contents/MacOS/pi-host/pi-host.bundle.mjs`,
          data: piHostBundleBuf,
          mode: 0o644,
        },
        {
          type: 'file',
          name: `${appRoot}/Contents/MacOS/pi-host/package.json`,
          data: piHostPkgBuf,
          mode: 0o644,
        },
        { type: 'file', name: `${appRoot}/Contents/Resources/AppIcon.icns`, data: appIcns, mode: 0o644 },
        { type: 'file', name: 'LICENSE', data: licenseBuf, mode: 0o644 },
        { type: 'file', name: 'README.md', data: readmeEnBuf, mode: 0o644 },
        { type: 'file', name: 'README.zh-CN.md', data: readmeZhBuf, mode: 0o644 },
      ]);
      producedFiles.push(archivePath);
      console.log(`  Created ${archiveName}`);
    }

    console.log('[4/4] Writing SHA256SUMS.txt...');
    const lines = producedFiles.map((filePath) => `${sha256File(filePath)}  ${path.basename(filePath)}`);
    const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
    fs.writeFileSync(sumsPath, `${lines.join('\n')}\n`, 'utf8');
    console.log(`Release artifacts written to ${outDir}:`);
    for (const filePath of producedFiles) {
      const sizeMiB = (fs.statSync(filePath).size / (1024 * 1024)).toFixed(2);
      console.log(`  - ${path.basename(filePath)} (${sizeMiB} MiB)`);
    }
    console.log(`  - SHA256SUMS.txt`);
  } finally {
    safeRemoveStaging(stagingRoot);
  }
}

main();
