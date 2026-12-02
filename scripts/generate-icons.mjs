import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const SVG_SOURCE = path.join(rootDir, 'assets', 'icon-app.svg');
const PNG_TARGET = path.join(rootDir, 'desktop', 'cmd', 'captain-desktop', 'assets', 'icon.png');

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

function findBrowser() {
  for (const p of BROWSER_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Cannot find Chrome or Edge binary to rasterize assets/icon-app.svg');
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function verifyPngContract(buf) {
  const sig = buf.subarray(0, 8);
  const expectedSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!sig.equals(expectedSig)) {
    throw new Error('Generated file is not a valid PNG');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (width !== 256 || height !== 256 || bitDepth !== 8 || colorType !== 6) {
    throw new Error(`Expected 256x256 8-bit RGBA PNG, got ${width}x${height} depth=${bitDepth} colorType=${colorType}`);
  }
  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const bpp = 4;
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    for (let x = 0; x < stride; x++) {
      const val = raw[pos++];
      const a = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp] : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 0xff;
      else if (filter === 2) recon = (val + b) & 0xff;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (val + paethPredictor(a, b, c)) & 0xff;
      pixels[y * stride + x] = recon;
    }
  }
  const cornerAlpha = pixels[3];
  const centerAlpha = pixels[(128 * width + 128) * 4 + 3];
  if (cornerAlpha !== 0) {
    throw new Error(`Corner pixel (0,0) must be transparent (alpha=0), got ${cornerAlpha}`);
  }
  if (centerAlpha !== 255) {
    throw new Error(`Center pixel (128,128) must be opaque (alpha=255), got ${centerAlpha}`);
  }
}

async function rasterizeSvgToPng(svgText, size = 256) {
  const browser = findBrowser();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-icon-gen-'));

  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0;background:transparent;">
<script>
(async () => {
  try {
    const svg = ${JSON.stringify(svgText)};
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    await new Promise((res, rej) => {
      img.onload = res;
      img.onerror = rej;
      img.src = url;
    });
    const hi = document.createElement('canvas');
    hi.width = ${size * 4};
    hi.height = ${size * 4};
    const hctx = hi.getContext('2d');
    hctx.clearRect(0, 0, hi.width, hi.height);
    hctx.drawImage(img, 0, 0, hi.width, hi.height);

    const mid = document.createElement('canvas');
    mid.width = ${size * 2};
    mid.height = ${size * 2};
    const mctx = mid.getContext('2d');
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = 'high';
    mctx.drawImage(hi, 0, 0, mid.width, mid.height);

    const out = document.createElement('canvas');
    out.width = ${size};
    out.height = ${size};
    const octx = out.getContext('2d');
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(mid, 0, 0, out.width, out.height);

    const dataUrl = out.toDataURL('image/png');
    URL.revokeObjectURL(url);
    await fetch('/png', { method: 'POST', body: dataUrl });
  } catch (err) {
    await fetch('/err', { method: 'POST', body: String(err) });
  }
})();
</script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.method === 'POST' && (req.url === '/png' || req.url === '/err')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200);
        res.end('ok');
        if (req.url === '/err') {
          rejectResult(new Error(body));
        } else {
          const base64 = body.replace(/^data:image\/png;base64,/, '');
          resolveResult(Buffer.from(base64, 'base64'));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const { port } = server.address();
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-extensions',
      `--user-data-dir=${profileDir}`,
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: 'ignore' },
  );

  const timeout = setTimeout(() => {
    rejectResult(new Error('Timed out waiting for headless browser PNG rasterization'));
  }, 15_000);

  try {
    const pngBuffer = await resultPromise;
    clearTimeout(timeout);
    return pngBuffer;
  } finally {
    clearTimeout(timeout);
    try {
      child.kill();
    } catch {
      // ignore
    }
    server.close();
    setTimeout(() => {
      fs.rm(profileDir, { recursive: true, force: true }, () => {});
    }, 200);
  }
}

async function main() {
  const svgText = fs.readFileSync(SVG_SOURCE, 'utf8');
  const pngBuffer = await rasterizeSvgToPng(svgText, 256);
  verifyPngContract(pngBuffer);
  fs.mkdirSync(path.dirname(PNG_TARGET), { recursive: true });
  fs.writeFileSync(PNG_TARGET, pngBuffer);
  console.log(`[generate-icons] Wrote ${PNG_TARGET} (${pngBuffer.length} bytes, 256x256 RGBA verified)`);
}

main().catch((err) => {
  console.error('[generate-icons] Failed:', err);
  process.exit(1);
});
