import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { splashHTML, THEME_BOOT_SCRIPT } from './design/splash.ts';

/**
 * Two targets:
 * - default (`npm run build` → dist/): the Claude artifact. No service worker, no manifest, online play via
 *   the platform `room` capability.
 * - `--mode web` (`npm run build:web` → dist-web/): the standalone site (GitHub Pages) and the desktop app.
 *   Adds the web app manifest, icons and a generated service worker; online play over WebRTC (PeerJS).
 * Relative base: both builds work from any served sub-path.
 */
export default defineConfig(({ mode }) => {
  const web = mode === 'web';
  return {
    base: './',
    build: {
      target: 'es2022',
      assetsInlineLimit: 0,
      outDir: web ? 'dist-web' : 'dist',
      // the desktop app's invitation toast window (round 7) is a second, tiny page
      rollupOptions: web ? { input: { index: 'index.html', toast: 'toast.html' } } : undefined,
    },
    plugins: web ? [splash(web), selfHostedFonts(), webApp()] : [splash(web)],
    // build-time constant: the bundler drops the other target's code (P2P / PWA in the artifact build)
    define: { __KHOD_STANDALONE__: JSON.stringify(web) },
  };
});

/**
 * Launch animation (round 7, design/splash.ts): the overlay markup + its CSS go right after <body>, so the mark is
 * in the first frame, before any script. Standalone builds also get a tiny blocking script that applies a forced
 * light / dark theme before the first paint (the Claude artifact does without: the splash follows the OS theme).
 */
function splash(web: boolean): Plugin {
  return {
    name: 'khod-splash',
    transformIndexHtml(html, ctx) {
      if (!/(^|[\\/])index\.html$/.test(ctx.filename ?? ctx.path)) return html;
      let out = html.replace(/<body>/, '<body>' + splashHTML());
      if (web) out = out.replace('</title>', '</title>\n    <script src="./theme-boot.js"></script>');
      return out;
    },
    generateBundle() {
      if (web) this.emitFile({ type: 'asset', fileName: 'theme-boot.js', source: THEME_BOOT_SCRIPT + '\n' });
    },
  };
}

const WEB_DIR = 'web';
/** engine files: their own SW cache, named by a hash of their contents (kept across deploys of the app) */
const ENGINE_FILES = ['engine/engine-worker.js', 'engine/stockfish-18-lite-single.js', 'engine/stockfish-18-lite-single.wasm'];

function webApp(): Plugin {
  return {
    name: 'khod-web-app',
    transformIndexHtml() {
      return [
        { tag: 'link', attrs: { rel: 'manifest', href: './manifest.webmanifest' }, injectTo: 'head' },
        { tag: 'meta', attrs: { name: 'theme-color', content: '#11744f' }, injectTo: 'head' },
        { tag: 'link', attrs: { rel: 'apple-touch-icon', href: './icons/apple-touch-icon.png' }, injectTo: 'head' },
      ];
    },
    generateBundle(_opts, bundle) {
      const statics: string[] = ['manifest.webmanifest', 'theme-boot.js'];
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: readFileSync(join(WEB_DIR, 'manifest.webmanifest')) });
      for (const f of readdirSync(join(WEB_DIR, 'icons'))) {
        this.emitFile({ type: 'asset', fileName: `icons/${f}`, source: readFileSync(join(WEB_DIR, 'icons', f)) });
        statics.push(`icons/${f}`);
      }
      // all woff2 subsets (~340 KB) are precached so the app looks the same offline; the .woff fallbacks are not
      const built = Object.keys(bundle).filter((f) => !/\.(map|woff|ttf)$/.test(f));
      const files = ['./', ...new Set([...built, ...statics, 'favicon.svg'])].filter((f) => f !== 'index.html');
      const version = createHash('sha256').update(files.join('\n')).update(readFileSync(join(WEB_DIR, 'sw.js'))).digest('hex').slice(0, 12);
      const engineHash = createHash('sha256');
      for (const f of ENGINE_FILES) engineHash.update(f).update(readFileSync(join('public', f)));
      const sw = readFileSync(join(WEB_DIR, 'sw.js'), 'utf8')
        .replace('__VERSION__', version)
        .replace('__ENGINE_VERSION__', engineHash.digest('hex').slice(0, 12))
        .replace('__PRECACHE__', JSON.stringify(files, null, 1))
        .replace('__ENGINE_FILES__', JSON.stringify(ENGINE_FILES));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: sw });
    },
  };
}

/**
 * The artifact loads Onest / JetBrains Mono from Google Fonts; the standalone build bundles them
 * (@fontsource, SIL OFL) so the site and the desktop app make no third-party requests.
 */
function selfHostedFonts(): Plugin {
  return {
    name: 'khod-self-hosted-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (!id.replace(/\\/g, '/').endsWith('design/tokens.css')) return null;
      const imports = ['onest/400', 'onest/500', 'onest/600', 'onest/700', 'jetbrains-mono/400', 'jetbrains-mono/600']
        .map((f) => `@import '@fontsource/${f}.css';`)
        .join('\n');
      const out = code.replace(/@import url\('https:\/\/fonts\.googleapis\.com[^)]*\);/, imports);
      if (out === code) this.warn('Google Fonts @import not found in tokens.css');
      return { code: out, map: null };
    },
  };
}
