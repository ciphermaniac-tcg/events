import { mock } from 'node:test';

import { CODE_ALPHABET } from '../../shared/tournament/eventCode.ts';

/**
 * Makes the next event code drawn from `crypto.getRandomValues` spell `code`;
 * every other draw stays random. Restore the returned mock when done.
 */
export function drawCode(code: string) {
  const draws = [...code].map(char =>
    Math.floor(((CODE_ALPHABET.indexOf(char) + 0.5) / CODE_ALPHABET.length) * 0x1_0000_0000)
  );
  const random = crypto.getRandomValues.bind(crypto);
  return mock.method(crypto, 'getRandomValues', <T extends ArrayBufferView<ArrayBuffer>>(array: T): T => {
    if (array instanceof Uint32Array && array.length === 1 && draws.length > 0) {
      array.set([draws.shift()!]);
      return array;
    }
    return random(array);
  });
}
