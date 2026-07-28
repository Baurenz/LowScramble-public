import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import type { Plugin } from 'vite';

/**
 * `process.cwd()` is the package directory: every script that loads this config
 * (`electron-vite dev|build|preview`, `electron-builder`) is run by npm from `apps/desktop`,
 * including via the root `npm run desktop` workspace script. Deliberately not `import.meta.dirname`
 * — Vite may evaluate a bundled copy of this file from a temp location.
 */
const projectRoot = process.cwd();

/**
 * Content-Security-Policy for the renderer, injected into `index.html` at transform time.
 *
 * Production is a hard lockdown: no network at all from the renderer (`connect-src 'none'`) — every
 * daemon call goes through the preload bridge into the MAIN process, which is the only place that
 * is allowed to talk to the control API. `style-src 'unsafe-inline'` is unavoidable: React and the
 * Radix primitives set inline `style` attributes for positioning/animation.
 *
 * Dev additionally allows the Vite dev server + React Fast Refresh (`'unsafe-eval'`, ws:).
 */
function cspPlugin(isDev: boolean): Plugin {
  const devServer = 'http://localhost:* ws://localhost:* http://127.0.0.1:* ws://127.0.0.1:*';
  const policy = isDev
    ? [
        `default-src 'self'`,
        `script-src 'self' 'unsafe-inline' 'unsafe-eval'`,
        `style-src 'self' 'unsafe-inline'`,
        `img-src 'self' data: blob:`,
        `font-src 'self' data:`,
        `connect-src 'self' ${devServer}`,
        `object-src 'none'`,
        `frame-src 'none'`,
        // `frame-ancestors` is deliberately absent here: it is ignored when delivered via <meta>
        // (Chromium logs a warning). The main process sets it as a real response header instead.
        `base-uri 'none'`,
        `form-action 'none'`,
      ]
    : [
        `default-src 'none'`,
        `script-src 'self'`,
        `style-src 'self' 'unsafe-inline'`,
        `img-src 'self' data:`,
        `font-src 'self' data:`,
        `connect-src 'none'`,
        `object-src 'none'`,
        `frame-src 'none'`,
        // `frame-ancestors` is deliberately absent here: it is ignored when delivered via <meta>
        // (Chromium logs a warning). The main process sets it as a real response header instead.
        `base-uri 'none'`,
        `form-action 'none'`,
      ];
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy.join('; ')}" />`;
  return {
    name: 'lowscramble-csp',
    transformIndexHtml(html: string) {
      return html.replace('<!--CSP-->', meta);
    },
  };
}

export default defineConfig(({ mode }) => {
  const isDev = mode !== 'production';
  return {
    main: {
      // Workspace packages are BUNDLED into the main chunk (so a packaged app does not need the
      // monorepo's node_modules layout); real third-party deps stay external.
      plugins: [externalizeDepsPlugin({ exclude: ['@lowscramble/core', '@lowscramble/ipc'] })],
      build: {
        outDir: 'out/main',
        minify: false,
        sourcemap: isDev,
        rollupOptions: {
          input: { index: resolve(projectRoot, 'electron/main.ts') },
          // Native/optional module, loaded lazily by core's OsKeychainStore. Must never be bundled.
          external: ['@napi-rs/keyring'],
        },
      },
    },
    preload: {
      build: {
        outDir: 'out/preload',
        minify: false,
        sourcemap: isDev,
        rollupOptions: {
          input: { index: resolve(projectRoot, 'electron/preload.ts') },
          // A `sandbox: true` preload CANNOT be an ES module — Electron loads it through the
          // sandboxed CommonJS shim. Force cjs output and a `.cjs` extension (this package is
          // `"type": "module"`, so a bare `.js` would be interpreted as ESM and fail to load).
          output: { format: 'cjs' as const, entryFileNames: 'index.cjs' },
        },
      },
    },
    renderer: {
      root: projectRoot,
      // Relative base so the production bundle loads correctly over `file://`.
      base: './',
      plugins: [react(), tailwindcss(), cspPlugin(isDev)],
      resolve: {
        alias: { '@': resolve(projectRoot, 'src') },
      },
      build: {
        outDir: 'out/renderer',
        emptyOutDir: true,
        sourcemap: isDev,
        rollupOptions: { input: { index: resolve(projectRoot, 'index.html') } },
      },
    },
  };
});
