import { Show } from 'solid-js';
import { t, timeOfDay, tx } from '../../lib/i18n';
import { EMPTY_LIVE_DATA, LIVE_FAILURE_LABELS, type LiveData, liveDataStale } from '../../lib/tournament/liveData';
import { dayLabel } from '../../lib/tournament/history';
import { createNow } from './now';

/** When something last happened: a time today, a date before that. */
export function dayOrTime(at: number): string {
  const date = new Date(at);
  return date.toDateString() === new Date().toDateString() ? timeOfDay(date) : dayLabel(date);
}

/**
 * Quiet context alongside the last readable event; never replaces its
 * pairings. Without `onRetry`, for a screen the room reads, it offers no Retry.
 */
export function LiveDataStatus(props: { data?: LiveData; onRetry?: () => unknown }) {
  const now = createNow();
  const data = () => props.data ?? EMPTY_LIVE_DATA;
  const label = () => (data().failure ? t(LIVE_FAILURE_LABELS[data().failure!]) : t('Updates delayed'));
  const time = () => (data().checkedAt ? dayOrTime(data().checkedAt!) : '—');
  return (
    <Show when={liveDataStale(data(), now())}>
      <div class='tm-live-data' role='status'>
        <span>{label()}</span>
        <span>{tx('Last checked {time}', { time: <time>{time()}</time> })}</span>
        <Show when={props.onRetry}>
          {retry => (
            <button type='button' class='btn btn-secondary' onClick={() => retry()()}>
              {t('Retry')}
            </button>
          )}
        </Show>
      </div>
    </Show>
  );
}
