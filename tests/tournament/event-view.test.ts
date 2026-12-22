/**
 * How an event's public page holds its event. The module makes a solid
 * resource, which needs the browser build of solid-js, so it runs in a child.
 */

import test from 'node:test';

import { passesUnderBrowserBuild } from '../__utils__/browserBuild.ts';

test('an event page holds its event under the browser build of solid-js', () => {
  passesUnderBrowserBuild('tests/tournament/event-view.browser.ts');
});
