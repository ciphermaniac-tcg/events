import { sentryPagesPlugin } from '@sentry/cloudflare';

import { type SentryEnv, sentryOptions } from '../lib/sentry';

/** Pages' static _headers do not cover Functions responses. */
interface MiddlewareContext {
  request: Request;
  next: () => Promise<Response>;
  waitUntil: (promise: Promise<unknown>) => void;
}

/** The one route the scheduled sweep calls at the Pages address, with its token (.github/workflows/tournament-idle.yml). */
const SWEEP_PATH = '/api/tournaments/idle';

/**
 * Whether a request came in at a Pages address (*.pages.dev), which serves
 * the same Functions and bindings as the site's own domain but without its
 * bot and firewall rules. Only the sweep is answered there.
 */
export function offDomain(url: URL): boolean {
  return url.hostname.replace(/\.$/, '').endsWith('.pages.dev') && url.pathname !== SWEEP_PATH;
}

/**
 * The route's answer. A change keeps running when the phone that asked for it
 * drops off: Cloudflare otherwise cancels it between two steps, such as a
 * saved round and the published copy the players' pages read.
 */
function answered({ request, next, waitUntil }: MiddlewareContext): Promise<Response> {
  const answer = next();
  if (request.method !== 'GET') {
    waitUntil(answer.catch(() => undefined));
  }
  return answer;
}

export async function securityHeaders(context: MiddlewareContext): Promise<Response> {
  const response = offDomain(new URL(context.request.url))
    ? new Response('Not found', { status: 404 })
    : await answered(context);
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('Strict-Transport-Security', 'max-age=31536000');
  headers.set('X-Frame-Options', 'SAMEORIGIN');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

const report = sentryPagesPlugin((context: { env: SentryEnv }) => sentryOptions(context.env)) as (
  context: MiddlewareContext
) => Promise<Response>;

/** Sentry runs only for a request that throws: around every one, it added about half again to the CPU time. */
async function reportErrors(context: MiddlewareContext): Promise<Response> {
  try {
    return await context.next();
  } catch (error) {
    return report({ ...context, next: () => Promise.reject(error) });
  }
}

/** Reporting first, so it sees every error the routes throw. */
export const onRequest = [reportErrors, securityHeaders];
