import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const targets = [
  {
    entryPoint: path.join(rootDir, 'src', 'server', 'index.ts'),
    outfile: path.join(rootDir, 'dist', 'server', 'index.mjs'),
    createRequireBanner: true,
  },
  {
    entryPoint: path.join(rootDir, 'src', 'server', 'ctl.ts'),
    outfile: path.join(rootDir, 'dist', 'server', 'captain-ctl.mjs'),
    createRequireBanner: false,
  },
];

async function buildTarget({ entryPoint, outfile, createRequireBanner }) {
  await fs.mkdir(path.dirname(outfile), { recursive: true });

  await esbuild.build({
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    external: ['node:sqlite'],
    ...(createRequireBanner
      ? {
          banner: {
            js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
          },
        }
      : {}),
    logLevel: 'info',
  });

  const stat = await fs.stat(outfile);
  const kb = (stat.size / 1024).toFixed(1);
  console.log(`[build-server] Built ${outfile} (${kb} KiB)`);
}

async function main() {
  for (const target of targets) {
    await buildTarget(target);
  }
}

main().catch((err) => {
  console.error('[build-server] Failed:', err);
  process.exit(1);
});
