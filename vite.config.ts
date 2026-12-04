import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const KATEX_LEGACY_FONT_URL_RE =
  /,?\s*url\([^)]*?KaTeX_[^)]*?\.(?:woff|ttf)(?:\?[^)]*)?\)\s*format\(["'](?:woff|truetype)["']\)/gi;

function stripLegacyKatexFontUrls(css: string): string {
  return css
    .replace(KATEX_LEGACY_FONT_URL_RE, '')
    .replace(/src:\s*,/g, 'src:');
}

function pruneKatexLegacyFontsPlugin(): Plugin {
  return {
    name: 'prune-katex-legacy-fonts',
    enforce: 'pre',
    transform(code, id) {
      const normalized = id.replace(/\\/g, '/');
      if (normalized.includes('/katex/') && normalized.endsWith('.css')) {
        const next = stripLegacyKatexFontUrls(code);
        if (next !== code) {
          return { code: next, map: null };
        }
      }
      return null;
    },
    generateBundle(_options, bundle) {
      for (const [fileName, item] of Object.entries(bundle)) {
        if (item.type !== 'asset') continue;
        if (/KaTeX_.*\.(?:woff|ttf)$/i.test(fileName)) {
          delete bundle[fileName];
        } else if (fileName.endsWith('.css')) {
          const raw =
            typeof item.source === 'string'
              ? item.source
              : Buffer.from(item.source).toString('utf8');
          const cleaned = stripLegacyKatexFontUrls(raw);
          if (cleaned !== raw) {
            item.source = cleaned;
          }
        }
      }
    },
  };
}

export default defineConfig({
  base: '/',
  plugins: [react(), pruneKatexLegacyFontsPlugin()],
  resolve: {
    dedupe: ['react', 'react-dom', 'katex'],
  },
  build: {
    outDir: 'dist/ui',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        entryFileNames: 'assets/entry-[name]-[hash].js',
        chunkFileNames: 'assets/chunk-[name]-[hash].js',
        assetFileNames: 'assets/asset-[name]-[hash][extname]',
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (
            normalized.includes('/node_modules/react/') ||
            normalized.includes('/node_modules/react-dom/') ||
            normalized.includes('/node_modules/scheduler/') ||
            normalized.includes('vite/preload-helper')
          ) {
            return 'vendor-react';
          }
          if (normalized.includes('/node_modules/lucide-react/')) {
            return 'lucide-icons';
          }
          return undefined;
        },
      },
    },
  },
});
