import { createSignal } from 'solid-js';
import { errorText } from '../../lib/tournament/api';

/**
 * A choice kept on the server as it is made. `put` is the newest pick, to show
 * until it is answered; nothing after that, so one refused goes back, with
 * why in `error`. One is sent at a time, or a slow signal could land an older
 * pick last: of those made meanwhile, only the newest follows.
 */
export function createChoice<T>(save: (value: T) => Promise<unknown>) {
  const [put, setPut] = createSignal<T>();
  const [error, setError] = createSignal<string | null>(null);
  let picks = 0;
  async function choose(value: T) {
    setPut(() => value);
    picks += 1;
    if (picks > 1) {
      return;
    }
    let sent;
    do {
      sent = picks;
      setError(null);
      setError(await save(put() as T).then(() => null, errorText));
    } while (picks > sent);
    picks = 0;
    setPut(undefined);
  }
  return { put, error, choose };
}
