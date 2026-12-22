import assert from 'node:assert/strict';
import test from 'node:test';
import type { Plugin } from 'vite';
import config from '../../vite.config.ts';

const plugin = (config.plugins as Plugin[]).find(p => p.name === 'page-files');
const { handler } = plugin?.transformIndexHtml as { handler: (html: string, context: object) => string };
const chunk = (fileName: string, imports: string[] = [], css: string[] = [], page?: string) => ({
  type: 'chunk',
  fileName,
  imports,
  facadeModuleId: page ? `/repo/src/pages/tournaments/${page}.tsx` : null,
  viteMetadata: { importedCss: new Set(css) }
});

test('index.html names each page’s files beyond the shell, once, takes over its stylesheet and drops its comments', () => {
  const chunks = [
    chunk('index.js', ['core.js'], ['shell.css']),
    chunk('core.js'),
    chunk('shared.js', ['core.js'], ['shared.css']),
    chunk('home.js', ['core.js'], [], 'HostIndex'),
    chunk('event.js', ['shared.js', 'core.js'], ['event.css'], 'PublicEvent'),
    chunk('sheet.js', ['shared.js'], ['sheet.css'], 'PlayerSheet'),
    chunk('console.js', ['shared.js'], [], 'ManageEvent'),
    chunk('round.js', ['shared.js'], [], 'RoundPanel')
  ];
  const bundle = Object.fromEntries(chunks.map(file => [file.fileName, file]));
  assert.equal(
    handler(
      '<!-- why --><link rel="stylesheet" crossorigin href="/shell.css">%STYLESHEET%|%FILES_home%|%FILES_t%|%FILES_host%',
      { bundle, chunk: chunks[0] }
    ),
    'shell.css|home.js|event.css event.js shared.css shared.js + sheet.css sheet.js|console.js shared.css shared.js round.js'
  );
});

test('the dev server, which has no files to name, leaves the lists empty', () => {
  assert.equal(handler('[%STYLESHEET%%FILES_home%%FILES_t%%FILES_host%]', {}), '[]');
});
