/**
 * The design package's column roles left out of both builds, and a build that
 * stops when the package words them another way: kept, they have Chrome
 * restyle the whole page for each result that comes in, and nobody would see.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Plugin } from 'vite';
import { withoutColumnRoles } from '../../scripts/withoutColumnRoles.ts';
import demo from '../../demo/vite.config.ts';
import site from '../../vite.config.ts';

const FILE = '/node_modules/@ciphermaniac/design/src/styles/primitives.css';
const CSS = readFileSync(new URL(`../..${FILE}`, import.meta.url), 'utf8');
const build = () => {
  const plugin = withoutColumnRoles();
  return {
    read: plugin.transform as (css: string, id: string) => string | null,
    end: plugin.generateBundle as () => void
  };
};

test('the roles go, every other rule stays, and the build goes on', () => {
  const { read, end } = build();
  const left = read(CSS, FILE) ?? '';
  assert.ok(!left.includes(':has(.col-name)'));
  const rules = (css: string) => css.match(/\{/g)?.length;
  assert.equal(rules(left), (rules(CSS) ?? 0) - 4);
  assert.ok(left.includes('.data tbody th {') && left.includes('.data .col-secondary {'));
  assert.equal(read(CSS, '/src/styles/base.css'), null);
  assert.doesNotThrow(end);
});

test('the site and the demo both leave them out', () => {
  for (const config of [site, demo]) {
    assert.ok((config.plugins as Plugin[]).some(plugin => plugin.name === 'without-column-roles'));
  }
});

test('the build stops when the package words them another way, or keeps them elsewhere', () => {
  const changed: Record<string, string> = {
    gone: CSS.replaceAll(':has(.col-name)', ':has(.col-title)'),
    'without :where': CSS.replaceAll(':where(:has(.col-name))', ':has(.col-name)'),
    'one more': `${CSS}\n.table-wrap .data:where(:has(.col-name)) tr {\n  color: red;\n}\n`,
    'sharing a rule with another selector': CSS.replace(
      '\n.data:where(:has(.col-name)) :is(th, td) {',
      '\n.data caption,\n.data:where(:has(.col-name)) :is(th, td) {'
    )
  };
  for (const [how, css] of Object.entries(changed)) {
    assert.notEqual(css, CSS, how);
    assert.throws(() => build().read(css, FILE), /column roles/, how);
  }
  assert.throws(build().end, /column roles/, 'never read');
});
