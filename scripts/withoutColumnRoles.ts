import type { Plugin } from 'vite';

const RULES = /[^{}/*]*:has\(\.col-name\)[^{}]*\{[^{}]*\}/g;
const ROLE = /^\s*(?:\.table-wrap )?\.data:where\(:has\(\.col-name\)\) /;

/**
 * Leaves out the design package's column roles (`.col-name`), which no table here uses. Some end in a cell with no
 * class or tag of its own (`tr > :first-child`), and one such :has() rule has Chrome restyle the whole page for
 * every row put in: 2,400 elements a poll at a 256-player event, 4,000 in its console. Nothing on the page shows
 * when they come back, so the build stops unless it finds the four rules it knows.
 */
export function withoutColumnRoles(): Plugin {
  let found = false;
  const check = (known: boolean) => {
    if (!known) {
      throw new Error('The design package’s column roles are not the rules scripts/withoutColumnRoles.ts leaves out.');
    }
  };
  return {
    name: 'without-column-roles',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/design/src/styles/primitives.css')) {
        return null;
      }
      const rules = code.match(RULES) ?? [];
      check(rules.length === 4 && rules.every(rule => rule.split(',\n').every(selector => ROLE.test(selector))));
      found = true;
      return code.replace(RULES, '');
    },
    generateBundle: () => check(found)
  };
}
