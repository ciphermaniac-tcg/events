import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { withoutColumnRoles } from '../scripts/withoutColumnRoles';

/**
 * The demo at demo.events.ciphermaniac.com: the site, built with its server
 * running in the browser (server/index.ts). Published event pages are read
 * from the in-browser bucket at /demo-data; nothing reaches the real API.
 */
const repo = resolve(import.meta.dirname, '..');
const outDir = resolve(repo, 'dist-demo');

/**
 * The demo's own _headers, in place of the site's: a policy that lets the page
 * talk to itself and to the public card data, and nothing else (no sign-in
 * providers, no API), lets sql.js compile its WebAssembly, and keeps the demo
 * out of search. The inline scripts are hashed from the page as built.
 */
function demoHeaders(): Plugin {
  return {
    name: 'demo-headers',
    apply: 'build',
    closeBundle() {
      const page = readFileSync(resolve(outDir, 'index.html'), 'utf8');
      const hashes = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map(([, script = '']) => `'sha256-${createHash('sha256').update(script).digest('base64')}'`)
        .join(' ');
      const policy = [
        "default-src 'self'",
        `script-src 'self' 'wasm-unsafe-eval' ${hashes}`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https:",
        "font-src 'self'",
        "connect-src 'self' https://r2.ciphermaniac.com",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'self'"
      ].join('; ');
      writeFileSync(
        resolve(outDir, '_headers'),
        [
          '/*',
          '  Strict-Transport-Security: max-age=31536000',
          `  Content-Security-Policy: ${policy}`,
          '  X-Content-Type-Options: nosniff',
          '  Referrer-Policy: strict-origin-when-cross-origin',
          '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
          '  X-Robots-Tag: noindex',
          '/assets/*',
          '  Cache-Control: public, max-age=31536000, immutable',
          ''
        ].join('\n')
      );
    }
  };
}

/** Puts the site's own recovery script (see index.html) in the demo's page, so the two never differ. */
function siteRecovery(): Plugin {
  const site = readFileSync(resolve(repo, 'index.html'), 'utf8');
  const script = /<script>\s*\(function \(\) \{\s*var lost[\s\S]*?<\/script>/.exec(site)?.[0];
  if (!script) {
    throw new Error('index.html has no recovery script');
  }
  return {
    name: 'site-recovery',
    transformIndexHtml: { order: 'pre', handler: html => html.replace('<!-- recovery -->', () => script) }
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [solid(), siteRecovery(), demoHeaders(), withoutColumnRoles()],
  publicDir: resolve(repo, 'static'),
  define: {
    'import.meta.env.VITE_EVENTS_DATA_ORIGIN': JSON.stringify('/demo-data')
  },
  resolve: { alias: { '~': resolve(repo, 'src') } },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false
  },
  server: {
    host: '127.0.0.1',
    port: 5195,
    strictPort: true,
    allowedHosts: ['botan.tail843dce.ts.net'],
    fs: { allow: [repo] }
  }
});
