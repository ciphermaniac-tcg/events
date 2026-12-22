import { defineConfig, type Plugin, type Rolldown } from 'vite';
import solid from 'vite-plugin-solid';
import { resolve } from 'node:path';
import { withoutColumnRoles } from './scripts/withoutColumnRoles';

/**
 * Where index.html's early read of an event goes: where the app reads it (src/lib/constants.ts), taken
 * from the env Vite resolves for the app, `.env` files included, so a fixture build never asks production.
 */
function eventsDataOrigin(): Plugin {
  let origin = '';
  return {
    name: 'events-data-origin',
    configResolved({ env }) {
      origin = String(env.VITE_EVENTS_DATA_ORIGIN || env.VITE_DATA_ORIGIN || 'https://events-data.ciphermaniac.com');
    },
    transformIndexHtml: html => html.replace('%EVENTS_DATA_ORIGIN%', origin)
  };
}

/** The pages index.html asks for by address, and the modules each opens on. */
const FIRST_PAGES = { home: ['HostIndex'], t: ['PublicEvent'], host: ['ManageEvent', 'RoundPanel'] };
/** What only a tap on that page opens: asked for behind the rest, so the tables don't wait for it. */
const TAPPED: Partial<Record<string, string>> = { t: 'PlayerSheet' };

/** A chunk's own files and those of every chunk it imports, styles first. */
function chunkFiles(bundle: Rolldown.OutputBundle, name: string, seen = new Set<string>()): Set<string> {
  const chunk = bundle[name];
  if (chunk?.type === 'chunk' && !seen.has(name)) {
    chunk.viteMetadata?.importedCss.forEach(file => seen.add(file));
    seen.add(name);
    chunk.imports.forEach(file => chunkFiles(bundle, file, seen));
  }
  return seen;
}

/**
 * Names in index.html the files each of those pages needs beyond the shell, so a page's code is asked for
 * beside the shell's rather than after it has arrived and run. Its script asks for the stylesheet too, in
 * place of Vite's tag, which would hold the first paint. Drops the file's comments, which every visitor
 * would download.
 */
function pageFiles(): Plugin {
  return {
    name: 'page-files',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle = {}, chunk }) {
        let sheet = '';
        const chunks = Object.values(bundle).filter(file => file.type === 'chunk');
        const shell = chunkFiles(bundle, chunk?.fileName ?? '');
        const filesOf = (page: string) =>
          chunks
            .filter(file => file.facadeModuleId?.endsWith(`/tournaments/${page}.tsx`))
            .flatMap(file => [...chunkFiles(bundle, file.fileName)]);
        return Object.entries(FIRST_PAGES)
          .reduce((out, [page, modules]) => {
            const files = new Set(modules.flatMap(filesOf).filter(file => !shell.has(file)));
            const late = filesOf(TAPPED[page] ?? '').filter(file => !shell.has(file) && !files.has(file));
            return out.replace(`%FILES_${page}%`, [...files, ...(late.length ? ['+', ...late] : [])].join(' '));
          }, html)
          .replace(/\s*<link rel="stylesheet"[^>]*href="\/([^"]+)">/, (_, file: string) => {
            sheet = file;
            return '';
          })
          .replace('%STYLESHEET%', () => sheet)
          .replace(/\s*<!--[\s\S]*?-->/g, '');
      }
    }
  };
}

/**
 * Ciphermaniac frontend — Vite + Solid.
 *
 * Output goes to `dist/` so Cloudflare Pages can serve it (see wrangler.toml).
 * Static assets that should be served verbatim live in `static/` (Vite's publicDir).
 * The `functions/` directory is untouched — Pages picks it up alongside the static build.
 */
export default defineConfig({
  plugins: [solid(), eventsDataOrigin(), pageFiles(), withoutColumnRoles()],
  publicDir: 'static',
  // Only the production deploy sets it. Unset, the build drops every Sentry call (src/lib/errorReport.ts).
  define: { 'globalThis.SENTRY_DSN': JSON.stringify(process?.env?.SENTRY_FRONTEND_DSN ?? '') },
  build: {
    outDir: 'dist',
    manifest: true,
    emptyOutDir: true,
    target: 'es2022',
    minify: 'terser',
    terserOptions: { compress: { passes: 3 } },
    // Maps for Sentry only: no file points at them, and the deploy uploads then deletes them.
    sourcemap: 'hidden',
    rollupOptions: {
      output: {
        // Keep entry + chunk filenames predictable so cache busting is by hash only. Chunks and assets drop the
        // name: their paths repeat in every chunk's preload list, and the manifest still maps each to its source.
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[hash].js',
        assetFileNames: 'assets/[hash][extname]',
        // Base36 renamed every file once, so no browser keeps the app shell cached under an old chunk URL.
        hashCharacters: 'base36',
        codeSplitting: {
          groups: [
            {
              // Share the shell, controls and event helpers so route chunks do not repeat their wrappers. The TOM
              // file reader, writer and file link stay out: only organizer pages load them, the download on demand. So
              // does the Clerk sign-in client, which only the sign-in box uses, and the zoned event times and
              // players' requests, which only the event page and the Players tab show, setup's drafts, and what a
              // dropped player's return does, which only the Players tab asks.
              // The format picker too: it carries every past format's archetypes, for setup and settings alone.
              // And staff.ts, the words only the organizer's pages put to results, reports and an ending.
              // Stores, the tab-to-tab change word, TOM's save beat and the live data status stay out as well:
              // the shell uses none of them. Nor the next-step workflow and share.ts, which keeps the parts of a
              // polled event that did not change: only the organizer's and event pages use them. Nor a correction's
              // preview, nor the linked .tdf's read beat, sending and revisions, which only the console uses, nor
              // whether a correction can pair the next round again, which only the correction dialog asks. Nor the
              // row that leads back to the event someone is at, which only a signed-in or following device loads.
              // Nor what a first visit never opens: the design system's combo box and tips, settings' controls, the
              // rules for brackets, decklists, corrections, pods, seeds and staff records, and an event's
              // reads, kept copies and sample schedule. Nor what only staff read of a player now and of marks still to come.
              // The rest of the folder stays, as splitting it costs more in total than it saves up front: each
              // export the shell loses renames the ones before it in every route's imports, so a cut that removes
              // as many exports as it adds is the one that stays cheap.
              name: 'tournament',
              priority: 1,
              test: /(?:src[\\/]components[\\/](?!CurrentEvent|Combo|InfoTip)|src[\\/]main\.tsx$|tournaments[\\/](Field|Modal|ConfirmAction|Hero|Trail|Squares|copied|action)\.tsx?$|src[\\/]lib[\\/](media|format|concurrency)\.ts$|shared[\\/]tournament[\\/](?!tdf\.|xml\.|eventTime\.|requests\.|returns\.|lifecycleWorkflow\.|repairable\.|revision\.|tomClock\.|bracket\.|decklist\.|corrections\.|penaltyNotes\.|podding\.|seeding\.|deckChecks\.|staffRecords\.)|src[\\/]lib[\\/]tournament[\\/](?!admin|applications|clerk|exportTdf|setupDraft|staff\.|stores\.|changes\.|tomSaves\.|liveData\.|tomLink\.|share\.|corrections\.|fileTicks\.|tomDelivery\.|currentEvent\.|viewPoll\.|eventCopies\.|sampleSchedule\.|historyCopies\.|playerNow\.|awaitingMarks\.|bracket\.))/,
              includeDependenciesRecursively: true
            },
            // The Swiss engine runs in the browser only for the /host home page's sample event. Its own
            // chunk keeps it off every page that shares event helpers.
            {
              name: 'pairing',
              priority: 2,
              test: /shared[\\/]tournament[\\/](?:pairing|random)\.|src[\\/]lib[\\/]tournament[\\/]sampleEvent\./,
              includeDependenciesRecursively: false
            }
          ]
        }
      }
    }
  },
  resolve: {
    alias: {
      '~': resolve(import.meta.dirname, 'src')
    }
  },
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      // Pages Functions live at /api/*. Vite does not run them, so this
      // proxies to a LOCAL Wrangler — run `npm run dev:functions` in a second
      // terminal. Deliberately local rather than production: a dev session
      // must not reach the live database.
      '/api': {
        target: 'http://localhost:8788',
        changeOrigin: true,
        secure: false
      }
    }
  }
});
