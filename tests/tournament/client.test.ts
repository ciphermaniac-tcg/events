/**
 * The browser side of tournaments: the API client sends what the functions
 * expect and surfaces their error text, and the TOM file link reads a file
 * only when TOM has saved it, writes results back, and remembers the file.
 */

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
  answerRequest,
  ApiError,
  askStaff,
  call,
  createFromTdf,
  createSwiss,
  deleteTournament,
  exportData,
  fetchDataHolds,
  fetchDeckChecks,
  fetchDecklists,
  fetchHistory,
  fetchManage,
  fetchOpenList,
  fetchPenaltyNotes,
  fetchProfile,
  fetchProfilePreferences,
  fetchPublished,
  fetchSession,
  fetchStaff,
  fetchView,
  identifyPlayer,
  joinStaff,
  leaveEvent,
  linkUrl,
  listTournaments,
  lookupPlayer,
  lookUpRegistration,
  preloadManage,
  preloadPublished,
  recordDeckCheck,
  recordPenaltyNote,
  releaseReporter,
  removeDeckCheck,
  removePenaltyNote,
  removeStaff,
  reportAsPlayer,
  rotateStaffToken,
  saveCheckIn,
  saveHandle,
  saveProfile,
  saveProfileLinks,
  saveSettings,
  sendCommand,
  setDeck,
  setProfileName,
  setPublicProfile,
  signInUrl,
  signOut,
  STALLED_MS,
  submitRegistration,
  syncTournament,
  withdrawRegistration
} from '../../src/lib/tournament/api.ts';
import {
  canLinkFiles,
  ensurePermission,
  forgetHandle,
  onWritten,
  pickTdf,
  readIfChanged,
  recallHandle,
  rememberHandle,
  type TdfHandle,
  writeFile
} from '../../src/lib/tournament/tomLink.ts';
import { emptyTournament } from '../../shared/tournament/create.ts';

interface Sent {
  url: string;
  method: string;
  body: unknown;
}

const realFetch = globalThis.fetch;
let sent: Sent[] = [];

test('profile preferences read and save profile links', async () => {
  answer(200, { links: {} });
  assert.deepEqual(await fetchProfilePreferences(), { links: {} });
  await saveProfileLinks({ metafy: 'https://metafy.gg/@reese' });
  assert.deepEqual(sent, [
    { url: '/api/me/profile', method: 'GET', body: undefined },
    { url: '/api/me/profile', method: 'PUT', body: { links: { metafy: 'https://metafy.gg/@reese' } } }
  ]);
});

test('deck checks are read, recorded and removed by the event', async () => {
  answer(200, { entries: [], checkers: [] });
  await fetchDeckChecks('ABC');
  const check = { playerId: 'p1', round: 2, result: 'fail' as const, notes: 'Four Iono', replaces: null };
  await recordDeckCheck('ABC', { ...check, checkerId: 'u1' });
  await removeDeckCheck('ABC', 'e 1');
  assert.deepEqual(sent, [
    { url: '/api/tournaments/ABC/deck-checks', method: 'GET', body: undefined },
    { url: '/api/tournaments/ABC/deck-checks', method: 'POST', body: { ...check, checkerId: 'u1' } },
    { url: '/api/tournaments/ABC/deck-checks?id=e+1', method: 'DELETE', body: undefined }
  ]);
});

test('penalty notes are read, recorded and removed by the event', async () => {
  answer(200, { entries: [], judges: [] });
  await fetchPenaltyNotes('ABC');
  const note = { playerId: 'p1', round: 2, penalty: 'warning' as const, notes: 'Extra card drawn', replaces: null };
  await recordPenaltyNote('ABC', { ...note, judgeName: 'Sam' });
  await removePenaltyNote('ABC', 'n 1');
  assert.deepEqual(sent, [
    { url: '/api/tournaments/ABC/penalty-notes', method: 'GET', body: undefined },
    { url: '/api/tournaments/ABC/penalty-notes', method: 'POST', body: { ...note, judgeName: 'Sam' } },
    { url: '/api/tournaments/ABC/penalty-notes?id=n+1', method: 'DELETE', body: undefined }
  ]);
});

function answer(status: number, body: unknown) {
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    sent.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined });
    return status === 204 ? new Response(null, { status }) : Response.json(body, { status });
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  sent = [];
});

test('an export asks for its parts and saves under the name the server gives, or a default', async () => {
  globalThis.fetch = (async (url: string) => {
    sent.push({ url, method: 'GET', body: undefined });
    const named = url.endsWith('account');
    return new Response('# Data', {
      headers: named ? { 'Content-Disposition': 'attachment; filename="mine.md"' } : {}
    });
  }) as typeof fetch;
  const named = await exportData(['profile', 'account']);
  assert.equal(named.name, 'mine.md');
  assert.equal(await named.file.text(), '# Data');
  assert.equal((await exportData(['events'])).name, 'ciphermaniac.md');
  assert.deepEqual(
    sent.map(entry => entry.url),
    ['/api/me/data?parts=profile,account', '/api/me/data?parts=events']
  );
});

test('a read is given up once nothing arrives for 15 s, not for being slow, and can be asked again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () =>
    new Promise<void>(resolve => {
      setImmediate(resolve);
    });
  for (const read of [() => fetchView('ABC', 3), () => fetchManage('ABC', 3), () => fetchPublished('ABC')]) {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            body = controller;
            init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          }
        })
      )) as typeof fetch;
    const send = async (text: string) => {
      t.mock.timers.tick(STALLED_MS - 1);
      body.enqueue(new TextEncoder().encode(text));
      await settle();
    };
    const slow = read();
    await settle();
    await send('{"version"');
    await send(':');
    await send('4}');
    body.close();
    assert.deepEqual(await slow, { version: 4 }, 'three quarters of a minute, but always moving');
    const stalled = assert.rejects(read(), { name: 'TimeoutError' });
    await settle();
    await send('{"version"');
    t.mock.timers.tick(STALLED_MS);
    await stalled;
  }
});

test('API calls preserve an explicit caller abort signal', async () => {
  const controller = new AbortController();
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    assert.equal(init.signal, controller.signal);
    return Response.json({ ok: true });
  }) as typeof fetch;
  await call('/api/me', { signal: controller.signal });
});

test('a caller’s own abort is reported as theirs, however long the call waited', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  globalThis.fetch = ((_url: string, init: RequestInit = {}) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    })) as typeof fetch;
  const read = assert.rejects(call('/api/me', { signal: controller.signal }), /their own/);
  t.mock.timers.tick(STALLED_MS);
  controller.abort(new Error('their own'));
  await read;
});

test('an answer’s head counts as progress: its body has the full wait from there', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = () =>
    new Promise<void>(resolve => {
      setImmediate(resolve);
    });
  let head: (response: Response) => void = () => undefined;
  let body!: ReadableStreamDefaultController<Uint8Array>;
  globalThis.fetch = ((_url: string, init: RequestInit = {}) =>
    new Promise(resolve => {
      init.signal?.addEventListener('abort', () => body.error(new Error('aborted')));
      head = resolve;
    })) as typeof fetch;
  const read = fetchView('ABC', 3);
  t.mock.timers.tick(STALLED_MS - 1);
  head(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
        }
      })
    )
  );
  await settle();
  t.mock.timers.tick(STALLED_MS - 1);
  body.enqueue(new TextEncoder().encode('{"version":4}'));
  body.close();
  assert.deepEqual(await read, { version: 4 });
});

test('every call goes to its endpoint with its body', async () => {
  answer(200, { ok: true });
  const profile = { popId: '1', firstName: 'A', lastName: 'B', birthDate: '02/27/2000' };
  const t = emptyTournament({ name: 'X' });
  await fetchSession();
  await saveProfile(profile);
  await listTournaments();
  await createSwiss({ name: 'Cup', roundTime: 30 });
  await createFromTdf(t, 'store-1');
  await fetchView('ABC', 3);
  await fetchManage('ABC');
  await fetchManage('ABC', 4);
  await sendCommand('ABC', { type: 'pairRound', pod: 'mixed' });
  await syncTournament('ABC', t, 'rev');
  await setDeck('ABC', '1', 'Gardevoir ex');
  await saveSettings('ABC', { decklists: 'open' });
  await joinStaff('ABC', 'tok');
  await rotateStaffToken('ABC');
  await fetchDecklists('ABC');
  await submitRegistration('ABC', { deck: 'deck', mode: 'digital', profile, token: 'kept' });
  await lookUpRegistration('ABC', profile, { token: 'tok' });
  await lookUpRegistration('ABC', { popId: '', firstName: 'Ann', lastName: 'Lee' }, { token: 'tok' });
  await lookUpRegistration('ABC', profile, { birthYear: '1990' });
  await saveCheckIn('ABC', { playerId: '1', mark: 'paid', on: true });
  await fetchStaff('ABC');
  await removeStaff('ABC', 'u-1');
  await releaseReporter('ABC', 'p-1');
  await fetchOpenList('ABC', 'k 1');
  await fetchDataHolds();
  assert.deepEqual(
    sent.map(s => `${s.method} ${s.url}`),
    [
      'GET /api/me',
      'PUT /api/me',
      'GET /api/tournaments',
      'POST /api/tournaments',
      'POST /api/tournaments',
      'GET /api/tournaments/ABC?since=3',
      'GET /api/tournaments/ABC/manage',
      'GET /api/tournaments/ABC/manage?since=4',
      'POST /api/tournaments/ABC/commands',
      'PUT /api/tournaments/ABC/sync',
      'PUT /api/tournaments/ABC/decks',
      'PUT /api/tournaments/ABC/settings',
      'POST /api/tournaments/ABC/staff',
      'POST /api/tournaments/ABC/staff',
      'GET /api/tournaments/ABC/decklists',
      'PUT /api/tournaments/ABC/decklists',
      'GET /api/tournaments/ABC/decklists?popId=1&firstName=A&lastName=B&token=tok',
      'GET /api/tournaments/ABC/decklists?popId=&firstName=Ann&lastName=Lee&token=tok',
      'GET /api/tournaments/ABC/decklists?popId=1&firstName=A&lastName=B&birthYear=1990',
      'PUT /api/tournaments/ABC/checkins',
      'GET /api/tournaments/ABC/staff',
      'DELETE /api/tournaments/ABC/staff?user=u-1',
      'DELETE /api/tournaments/ABC/report?player=p-1',
      'GET /api/tournaments/ABC/lists?player=k+1',
      'GET /api/me/data?holds'
    ]
  );
  const decklist = sent[15]?.body as { localTime: string };
  assert.match(decklist.localTime, /^\d{2}\/\d{2}\/\d{4} /, 'a list can add its submitter, so it carries the clock');
  const command = sent[8]?.body as { localTime: string };
  assert.match(command.localTime, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/, 'stamped with the venue clock');
  assert.deepEqual(sent[3]?.body, { mode: 'swiss', name: 'Cup', roundTime: 30 });
});

test('a player identifies and reports through one endpoint, carrying no clock since nothing settles there', async () => {
  answer(200, { key: '4' });
  await identifyPlayer('ABC', { lastName: 'Oak' });
  const match = { pod: 'masters' as const, round: 2, table: 5, opponent: '7', version: 1 };
  await reportAsPlayer('ABC', { popId: '12' }, { result: 'win', match, tap: 1 }, 'seat-token');
  assert.deepEqual(
    sent.map(s => `${s.method} ${s.url}`),
    ['POST /api/tournaments/ABC/report', 'POST /api/tournaments/ABC/report']
  );
  const identified = sent[0]?.body as { lastName: string; localTime?: string };
  assert.equal(identified.lastName, 'Oak');
  assert.equal(identified.localTime, undefined);
  const reported = sent[1]?.body as {
    popId: string;
    result: string;
    match: unknown;
    localTime?: string;
    reportToken: string;
  };
  assert.deepEqual([reported.popId, reported.result, reported.reportToken], ['12', 'win', 'seat-token']);
  assert.deepEqual(reported.match, match, 'names the match the page showed, opponent and all');
  const devices = sent.map(s => (s.body as { device?: string }).device);
  assert.ok(devices.every(Boolean), 'each carries a device ID (a fresh one each here, with no storage to keep it)');
  assert.equal(reported.localTime, undefined);
});

test('a player asks staff from the reporting endpoint, and staff answer at the requests endpoint', async () => {
  answer(200, { key: '4' });
  await askStaff('ABC', { popId: '12' }, { request: 'drop' }, 'seat-token');
  await askStaff('ABC', { popId: '12' }, { request: 'drop', cancel: true, id: 'r1' }, 'seat-token');
  await answerRequest('ABC', { id: 'r1', status: 'declined' });
  assert.deepEqual(
    sent.map(s => `${s.method} ${s.url}`),
    ['POST /api/tournaments/ABC/report', 'POST /api/tournaments/ABC/report', 'PUT /api/tournaments/ABC/requests']
  );
  assert.deepEqual(
    sent.slice(0, 2).map(s => {
      const { popId, request, cancel, reportToken } = s.body as Record<string, unknown>;
      return { popId, request, cancel, reportToken };
    }),
    [
      { popId: '12', request: 'drop', cancel: undefined, reportToken: 'seat-token' },
      { popId: '12', request: 'drop', cancel: true, reportToken: 'seat-token' }
    ]
  );
  const answered = sent[2]?.body as { id: string; status: string; localTime: string };
  assert.deepEqual([answered.id, answered.status], ['r1', 'declined']);
  assert.match(answered.localTime, /^\d{2}\/\d{2}\/\d{4} /, 'a confirmed drop is stamped with the venue clock');
});

test('an error that says more than a message keeps the rest', async () => {
  answer(404, { error: 'More than one player has that last name', ambiguous: true });
  await assert.rejects(identifyPlayer('ABC', { lastName: 'Oak' }), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.body?.ambiguous, true);
    return true;
  });
});

test('reads the published view from the data origin, and a missing one as null', async () => {
  answer(200, { code: 'ABC', version: 3 });
  assert.deepEqual(await fetchPublished('ABC'), { code: 'ABC', version: 3 });
  assert.match(sent[0]?.url ?? '', /\/tournaments\/v1\/ABC\.json$/);
  answer(404, { error: 'missing' });
  assert.equal(await fetchPublished('ABC'), null);
});

test('a copy published before registration was a setting registers players exactly while it takes lists', async () => {
  const settingsOf = async (settings: object) => {
    answer(200, { code: 'ABC', version: 3, settings });
    return ((await fetchPublished('ABC')) as { settings: object } | null)?.settings;
  };
  assert.deepEqual(await settingsOf({ decklists: 'closed' }), { decklists: 'closed', registration: true });
  assert.deepEqual(await settingsOf({ decklists: 'off' }), { decklists: 'off', registration: false });
  assert.deepEqual(await settingsOf({ decklists: 'open', registration: false }), {
    decklists: 'open',
    registration: false
  });
});

test('the read the page started is asked for by the URL the app would read, not by its code alone', async () => {
  answer(200, { code: 'ABC', version: 3 });
  const asked: string[] = [];
  Object.assign(globalThis, {
    cmE: (url: string) => {
      asked.push(url);
      return null;
    }
  });
  try {
    await fetchPublished('ABC');
  } finally {
    delete (globalThis as { cmE?: unknown }).cmE;
  }
  assert.deepEqual(asked, [sent[0]?.url]);
});

test('the session the page asked for before this code loaded is taken, and a change is never answered with a read', async () => {
  answer(200, { user: null, providers: ['late'] });
  const asked: string[] = [];
  Object.assign(globalThis, {
    cmE: (url: string) => {
      asked.push(url);
      return Promise.resolve(Response.json({ user: null, providers: ['early'] }));
    }
  });
  try {
    assert.deepEqual(await fetchSession(), { user: null, providers: ['early'] });
    assert.equal(sent.length, 0);
    await signOut();
  } finally {
    delete (globalThis as { cmE?: unknown }).cmE;
  }
  assert.deepEqual(asked, ['/api/me']);
  assert.equal(sent.length, 1);
});

test('a published view asked for ahead of its page is read once, and only for that event', async () => {
  answer(200, { code: 'ABC', version: 3 });
  preloadPublished('ABC');
  assert.deepEqual(await fetchPublished('ABC'), { code: 'ABC', version: 3 });
  assert.equal(sent.length, 1, 'the page takes the read already under way');
  await fetchPublished('ABC');
  assert.equal(sent.length, 2, 'and reads afresh from then on');
  preloadPublished('XYZ');
  await fetchPublished('ABC');
  assert.match(sent.at(-1)?.url ?? '', /ABC\.json$/, 'another event is not answered with this one');
  await fetchPublished('XYZ');
  globalThis.fetch = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
  preloadPublished('ABC');
  assert.equal(await fetchPublished('ABC'), null, 'a read that failed ahead of the page is an unreadable file');
});

test('an event asked for again while its read is fresh is read once, and a stale read is not taken', async t => {
  answer(200, { code: 'ABC', version: 3 });
  const now = t.mock.method(Date, 'now', () => 1_000);
  preloadPublished('ABC');
  preloadPublished('ABC');
  preloadManage('ABC');
  preloadManage('ABC');
  assert.equal(sent.length, 2, 'one read of each');
  await fetchPublished('ABC');
  await fetchManage('ABC');
  assert.equal(sent.length, 2);
  preloadPublished('ABC');
  preloadManage('ABC');
  await fetchPublished('XYZ');
  await fetchManage('XYZ');
  assert.equal(sent.length, 6, 'another event is read beside them');
  now.mock.mockImplementation(() => 16_000);
  await fetchPublished('ABC');
  await fetchManage('ABC');
  assert.equal(sent.length, 8, 'a page opened long after they answered reads afresh');
});

test('a read started ahead is taken however long it is under way', async t => {
  const now = t.mock.method(Date, 'now', () => 1_000);
  let release = () => {};
  globalThis.fetch = (() =>
    new Promise<Response>(resolve => {
      release = () => resolve(Response.json({ code: 'ABC', version: 3 }));
    })) as unknown as typeof fetch;
  preloadPublished('ABC');
  now.mock.mockImplementation(() => 60_000);
  const read = fetchPublished('ABC');
  release();
  assert.deepEqual(await read, { code: 'ABC', version: 3 });
});

test('a console copy asked for ahead of its page is read once, and only for that event', async () => {
  answer(200, { code: 'ABC', version: 3 });
  preloadManage('ABC');
  assert.deepEqual(await fetchManage('ABC'), { code: 'ABC', version: 3 });
  assert.equal(sent.length, 1, 'the console takes the read already under way');
  await fetchManage('ABC');
  assert.equal(sent.length, 2, 'and reads afresh from then on');
  preloadManage('ABC');
  await fetchManage('ABC', 3);
  assert.equal(sent.at(-1)?.url, '/api/tournaments/ABC/manage?since=3', 'a look for changes is never answered early');
  preloadManage('XYZ');
  await fetchManage('ABC');
  assert.equal(sent.at(-1)?.url, '/api/tournaments/ABC/manage', 'another event is not answered with this one');
  await fetchManage('XYZ');
  answer(401, { error: 'Sign in to run this event' });
  preloadManage('ABC');
  await assert.rejects(fetchManage('ABC'), (error: unknown) => error instanceof ApiError && error.status === 401);
});

test('History is the account’s own, and a finished event’s copy may come from the browser’s cache', async () => {
  answer(200, { entries: [] });
  assert.deepEqual(await fetchHistory(), { entries: [] });
  assert.equal(sent[0]?.url, '/api/history');
  const caches: (RequestCache | undefined)[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    caches.push(init.cache);
    return Response.json({ code: 'ABC' });
  }) as typeof fetch;
  await fetchPublished('ABC', 'default');
  await fetchPublished('ABC');
  assert.deepEqual(caches, ['default', 'no-cache']);
});

test('a 204 answers null', async () => {
  answer(204, null);
  assert.equal(await fetchView('ABC', 3), null);
  assert.equal(await signOut(), null);
  assert.equal(await deleteTournament('ABC'), null);
  assert.equal(
    await withdrawRegistration('ABC', { popId: '12', firstName: 'A', lastName: 'B' }, { token: 'kept' }),
    null
  );
  assert.equal(
    sent.at(-1)?.url,
    '/api/tournaments/ABC/decklists?popId=12&firstName=A&lastName=B&token=kept',
    'withdrawn by who sent it, with the token of the device that sent it'
  );
  await withdrawRegistration('ABC', { popId: '12', firstName: 'A', lastName: 'B' }, { birthYear: '1990' });
  assert.equal(sent.at(-1)?.url, '/api/tournaments/ABC/decklists?popId=12&firstName=A&lastName=B&birthYear=1990');
});

test('a failure carries the server’s message and status', async () => {
  answer(403, { error: 'Only this event’s staff can do that' });
  await assert.rejects(fetchManage('ABC'), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.message, 'Only this event’s staff can do that');
    assert.equal(error.status, 403);
    return true;
  });
  globalThis.fetch = (async () => new Response('not json', { status: 500 })) as unknown as typeof fetch;
  await assert.rejects(fetchManage('ABC'), /Request failed \(500\)/);
  globalThis.fetch = (async () => new Response('not json')) as unknown as typeof fetch;
  await assert.rejects(fetchManage('ABC'), { status: 200 }, 'answered, not a lost signal');
});

test('sign-in links carry where to return and the dev name', () => {
  assert.equal(signInUrl('google', '/host'), '/api/auth/login/google?next=%2Fhost');
  assert.equal(signInUrl('dev', '/t/ABC', 'Pat'), '/api/auth/login/dev?next=%2Ft%2FABC&name=Pat');
  assert.equal(linkUrl('discord'), '/api/auth/login/discord?next=%2Fsettings&link=1');
});

test('a public profile is read by its username, and turned on and off and named on the account', async () => {
  answer(200, { name: 'Mary', handle: 'mary', avatar: null, entries: [] });
  await fetchProfile('rose.matcha');
  await setPublicProfile(true);
  await setPublicProfile(false);
  await setProfileName('handle');
  assert.deepEqual(sent, [
    { url: '/api/profiles/rose.matcha', method: 'GET', body: undefined },
    { url: '/api/me', method: 'PATCH', body: { publicProfile: true } },
    { url: '/api/me', method: 'PATCH', body: { publicProfile: false } },
    { url: '/api/me', method: 'PATCH', body: { profileName: 'handle' } }
  ]);
});

test('an account undoes its Claim at an event', async () => {
  answer(204, null);
  assert.equal(await leaveEvent('ABC'), null);
  assert.deepEqual(sent, [{ url: '/api/tournaments/ABC/claim', method: 'DELETE', body: undefined }]);
});

test('the username uses the account endpoint', async () => {
  answer(200, { user: { handle: 'rosematcha' } });
  await saveHandle('rosematcha');
  assert.deepEqual(sent, [{ url: '/api/me', method: 'PATCH', body: { handle: 'rosematcha' } }]);
});

// ---------- the TOM file link ----------

function fakeHandle(initial: string): TdfHandle & { text: string; modified: number } {
  const handle = {
    name: 'event.tdf',
    text: initial,
    modified: 1,
    getFile: async () => ({ lastModified: handle.modified, size: handle.text.length, text: async () => handle.text }),
    createWritable: async () => {
      let buffer = '';
      return {
        write: async (data: string) => {
          buffer += data;
        },
        close: async () => {
          handle.text = buffer;
          handle.modified += 1;
        }
      };
    },
    queryPermission: async () => 'prompt' as PermissionState,
    requestPermission: async () => 'granted' as PermissionState
  };
  return handle;
}

test('reads the file only when TOM has saved it, and writes it back', async () => {
  const handle = fakeHandle('<tournament/>');
  const first = await readIfChanged(handle, null, 'ABC');
  assert.deepEqual(first, { text: '<tournament/>', lastModified: 1, size: 13, written: null });
  assert.equal(await readIfChanged(handle, first, 'ABC'), null);
  await writeFile(handle, '<tournament stage="4"/>', { code: 'ABC', results: [], still: () => true });
  assert.equal((await readIfChanged(handle, first, 'ABC'))?.text, '<tournament stage="4"/>');
  // A USB stick's clock moves in steps of two seconds, and TOM saves twice as it pairs.
  handle.modified = 1;
  assert.equal((await readIfChanged(handle, first, 'ABC'))?.text, '<tournament stage="4"/>');
});

test('a read in another tab waits out a write, and knows it for one', async () => {
  const handle = fakeHandle('');
  const stored = new Map<string, string>();
  let queue: Promise<unknown> = Promise.resolve();
  const replaced = ['navigator', 'localStorage'].map(
    key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const
  );
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: { request: (_name: string, _options: unknown, run: () => Promise<unknown>) => (queue = queue.then(run)) }
    }
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value)
    }
  });
  try {
    const writing = writeFile(handle, '<tournament/>', { code: 'ABC', results: ['2:1:1'], still: () => true });
    const read = await readIfChanged(handle, null, 'ABC');
    await writing;
    const onTime = handle.getFile;
    handle.getFile = () => {
      handle.getFile = onTime;
      handle.text = '<tournament stage="5"/>';
      handle.modified += 1;
      return Promise.reject(new Error('busy'));
    };
    await writeFile(handle, '<tournament/>', { code: 'ABC', results: [], still: () => true });
    const over = await readIfChanged(handle, null, 'ABC');
    assert.notEqual(over?.written?.at, over?.lastModified, 'a save over the write, before it could be read, is TOM’s');
    // A file that is there but cannot be read for a moment is asked for again.
    handle.getFile = async () => {
      const file = await onTime();
      handle.getFile = onTime;
      return { ...file, text: () => Promise.reject(new Error('locked')) };
    };
    await writeFile(handle, '<tournament/>', { code: 'ABC', results: [], still: () => true });
    const own = await readIfChanged(handle, null, 'ABC');
    assert.equal(own?.written?.at, own?.lastModified);
    const unlinked = { code: 'ABC', results: [], still: () => false };
    assert.equal(await writeFile(handle, 'late', unlinked), false, 'unlinked while it waited');
    assert.equal(handle.text, '<tournament/>');
    assert.deepEqual(read?.written, { at: read?.lastModified, results: ['2:1:1'] });
  } finally {
    for (const [key, was] of replaced) {
      if (was) {
        Object.defineProperty(globalThis, key, was);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  }
});

test('hears of a save from the browser where it can tell, and does without where it cannot', async () => {
  const handle = fakeHandle('');
  onWritten(handle, () => assert.fail('nothing to hear from'))();
  let changed = () => {};
  const calls: unknown[] = [];
  class FileSystemObserver {
    constructor(callback: () => void) {
      changed = callback;
    }
    observe(file: unknown) {
      calls.push(file);
      return Promise.reject(new Error('refused'));
    }
    disconnect() {
      calls.push('stopped');
    }
  }
  let held: Promise<unknown> | undefined;
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: (_name: string, _options: unknown, hold: () => Promise<unknown>) => (held = hold()) } }
  });
  Object.assign(globalThis, { FileSystemObserver });
  try {
    let saves = 0;
    const stop = onWritten(handle, () => (saves += 1));
    changed();
    assert.equal(saves, 1);
    stop();
    assert.deepEqual(calls, [handle, 'stopped']);
    await held;
  } finally {
    Object.defineProperty(globalThis, 'navigator', navigator);
    Reflect.deleteProperty(globalThis, 'FileSystemObserver');
  }
});

test('asks for permission only when allowed to', async () => {
  const handle = fakeHandle('');
  assert.equal(await ensurePermission(handle, 'read', false), false);
  assert.equal(await ensurePermission(handle, 'readwrite', true), true);
  const plain = { ...handle, queryPermission: undefined, requestPermission: undefined };
  assert.equal(await ensurePermission(plain, 'read', false), true);
});

test('without the File System Access API, linking is unavailable', async () => {
  assert.equal(canLinkFiles(), false);
  (globalThis as { window?: unknown }).window = {};
  try {
    assert.equal(canLinkFiles(), false);
    await assert.rejects(pickTdf(), /cannot link files/);
    const handle = fakeHandle('');
    (globalThis as { window?: unknown }).window = { showOpenFilePicker: async () => [handle] };
    assert.equal(canLinkFiles(), true);
    assert.equal(await pickTdf(), handle);
    (globalThis as { window?: unknown }).window = { showOpenFilePicker: async () => [] };
    await assert.rejects(pickTdf(), /No file picked/);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
});

test('Firefox links a picked file and follows its text, for as long as the page is open', async () => {
  const disk = { text: '<tournament/>' };
  const input = {
    files: [{ name: 'event.tdf', lastModified: 5, text: async () => disk.text }],
    listeners: new Map<string, () => void>(),
    addEventListener(type: string, listener: () => void) {
      this.listeners.set(type, listener);
    },
    click() {
      this.listeners.get('change')?.();
    }
  };
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { userAgent: 'Gecko/20100101 Firefox/146.0' }
  });
  Object.assign(globalThis, { window: {}, document: { createElement: () => input } });
  try {
    assert.equal(canLinkFiles(), true);
    const handle = await pickTdf();
    const first = await readIfChanged(handle, null, 'ABC');
    assert.equal(first?.text, '<tournament/>');
    assert.equal(first?.lastModified, 5, 'the save picked is as old as the file says');
    assert.equal(await readIfChanged(handle, first, 'ABC'), null);
    disk.text = '<tournament stage="4"/>';
    assert.equal((await readIfChanged(handle, first, 'ABC'))?.text, '<tournament stage="4"/>');
    assert.equal(handle.createWritable, undefined);
    // Read as TOM had emptied it to save, then whole again with another winner and no other difference.
    disk.text = '';
    const emptied = await readIfChanged(handle, first, 'ABC');
    assert.equal(emptied?.text, '');
    disk.text = '<tournamenT/>';
    assert.equal((await readIfChanged(handle, first, 'ABC'))?.text, '<tournamenT/>');
    // IndexedDB cannot keep it, so the page holds it until it closes.
    await assert.rejects(rememberHandle('FFX', handle));
    assert.equal(await recallHandle('FFX'), handle);
    await forgetHandle('FFX').catch(() => undefined);
    assert.equal(await recallHandle('FFX'), null);
  } finally {
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'document');
    if (navigator) {
      Object.defineProperty(globalThis, 'navigator', navigator);
    }
  }
});

/** Just enough IndexedDB for one object store keyed by string. */
function fakeIndexedDb() {
  const data = new Map<string, unknown>();
  const request = <T>(result: () => T) => {
    const req: { result?: T; error: null; onsuccess?: () => void; onerror?: () => void } = { error: null };
    queueMicrotask(() => {
      req.result = result();
      req.onsuccess?.();
    });
    return req;
  };
  const store = {
    put: (value: unknown, key: string) => request(() => data.set(key, value) && key),
    get: (key: string) => request(() => data.get(key)),
    delete: (key: string) => request(() => data.delete(key) && undefined)
  };
  const db = {
    transaction: () => {
      const transaction: { objectStore: () => typeof store; oncomplete?: () => void } = { objectStore: () => store };
      queueMicrotask(() => queueMicrotask(() => transaction.oncomplete?.()));
      return transaction;
    },
    createObjectStore: () => store,
    close: () => undefined
  };
  return {
    open: () => {
      const req: { result: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void } = {
        result: db
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }
  };
}

test('remembers a linked file per event, and forgets it', async () => {
  (globalThis as { indexedDB?: unknown }).indexedDB = fakeIndexedDb();
  try {
    const handle = fakeHandle('');
    assert.equal(await recallHandle('ABC'), null);
    await rememberHandle('ABC', handle);
    assert.equal(await recallHandle('ABC'), handle);
    await forgetHandle('ABC');
    assert.equal(await recallHandle('ABC'), null);
  } finally {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
  assert.equal(await recallHandle('ABC'), null, 'no IndexedDB reads as nothing remembered');
});

test('handle persistence rejects a transaction that aborts after its put succeeds', async () => {
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => {
      const transaction: { onabort?: () => void; error: Error; objectStore: () => unknown } = {
        error: new Error('Storage quota'),
        objectStore: () => ({ put: () => ({ result: 'ABC' }) })
      };
      const req: { result: unknown; onsuccess?: () => void } = {
        result: {
          transaction: () => {
            queueMicrotask(() => transaction.onabort?.());
            return transaction;
          },
          close: () => undefined
        }
      };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    }
  };
  try {
    await assert.rejects(rememberHandle('ABC', fakeHandle('')), /Storage quota/);
  } finally {
    delete (globalThis as { indexedDB?: unknown }).indexedDB;
  }
});

test('table lookup sends no seat claim, device credential, or reporting result', async () => {
  const sent: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Response.json({ candidates: [], view: {} });
  }) as typeof fetch;
  await lookupPlayer('ABC', { lastName: 'Perker', firstName: 'Piter' });
  assert.deepEqual(sent, [{ lookup: true, lastName: 'Perker', firstName: 'Piter' }]);
});

test('confirming a looked-up player sends the key the page chose, so the server refuses anyone else', async () => {
  const sent: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
    sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return Response.json({ key: 'k-4' });
  }) as typeof fetch;
  await identifyPlayer('ABC', { lastName: 'Parker' }, undefined, 'k-4');
  await identifyPlayer('ABC', { lastName: 'Parker' });
  assert.equal(sent[0]?.expect, 'k-4');
  assert.equal('expect' in (sent[1] ?? {}), false, 'a plain identify names no expected player');
});
