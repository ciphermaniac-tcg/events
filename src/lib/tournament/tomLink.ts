/**
 * Linking the .tdf TOM saves to, so the site follows the event without anyone
 * re-uploading it.
 *
 * Chromium browsers (Chrome, Edge: what a TOM laptop runs) can hold a handle
 * to a file on disk through the File System Access API. The organizer picks
 * the file once; the page then hears of each save as it lands where the
 * browser can tell (see onWritten), checks the modified time every couple of
 * seconds besides and, when TOM has saved, reads and parses the file locally
 * and sends the parsed event up. The handle is kept in IndexedDB so a reload only has to ask
 * the browser for permission again, not for the file.
 *
 * The same handle can be written: results entered on the site go into the
 * file for TOM to open. TOM keeps its own copy in memory and saves over the
 * file, so the organizer has to reopen the event in TOM after a write.
 *
 * Firefox has no such handle, but a file picked there reads as it is on disk
 * now, not as it was when picked, so the page follows it all the same: it
 * reads the whole file on each look and counts a change of text as a save.
 * That link lasts only as long as the page, and cannot write the file: after a
 * reload the page knows only the file's name, and asks for it again.
 *
 * Other browsers (Safari) keep a picked file as it was, so there the
 * organizer uploads the file each time.
 */

import { msg, t } from '../i18n';

interface PermissionDescriptor {
  mode: 'read' | 'readwrite';
}

/** The parts of FileSystemFileHandle this uses; TypeScript's DOM types lack the permission calls. */
export interface TdfHandle {
  name: string;
  getFile: () => Promise<DiskFile>;
  createWritable?: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }>;
  queryPermission?: (descriptor: PermissionDescriptor) => Promise<PermissionState>;
  requestPermission?: (descriptor: PermissionDescriptor) => Promise<PermissionState>;
}

type FilePicker = (options: {
  types: { description: string; accept: Record<string, string[]> }[];
  excludeAcceptedTypesOption?: boolean;
}) => Promise<TdfHandle[]>;

/** A picked file as Firefox holds it, whose modified time stands still: a change of text gets a new one. */
function liveFile(file: File): TdfHandle {
  // The first read is of a save made before the pick, at the time the file had then.
  let seen: { text: string; lastModified: number } | null = null;
  return {
    name: file.name,
    getFile: async () => {
      const text = await file.text();
      if (text !== seen?.text) {
        seen = { text, lastModified: seen ? Math.max(Date.now(), seen.lastModified + 1) : file.lastModified };
      }
      return { text: async () => text, lastModified: seen.lastModified, size: text.length };
    }
  };
}

/** A cancelled pick never settles, which is all a cancel needs: nothing happens. */
const pickLiveFile: FilePicker = () =>
  new Promise(resolve => {
    const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.tdf' });
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      resolve(file ? [liveFile(file)] : []);
    });
    input.click();
  });

function picker(): FilePicker | null {
  const candidate = (window as unknown as { showOpenFilePicker?: FilePicker }).showOpenFilePicker;
  if (typeof candidate === 'function') {
    return candidate.bind(window);
  }
  return navigator.userAgent.includes('Firefox/') ? pickLiveFile : null;
}

export function canLinkFiles(): boolean {
  return typeof window !== 'undefined' && picker() !== null;
}

/** Asks the organizer for the .tdf. Throws AbortError when they cancel. */
export async function pickTdf(): Promise<TdfHandle> {
  const open = picker();
  if (!open) {
    throw new Error(msg('This browser cannot link files'));
  }
  const [handle] = await open({
    types: [{ description: t('TOM tournament'), accept: { 'application/xml': ['.tdf'] } }],
    excludeAcceptedTypesOption: true
  });
  if (!handle) {
    throw new Error(msg('No file picked'));
  }
  return handle;
}

/**
 * Whether the page may use the handle for `mode`, asking if it must. Asking
 * needs a click in progress, so call this from one.
 */
export async function ensurePermission(handle: TdfHandle, mode: 'read' | 'readwrite', ask: boolean): Promise<boolean> {
  const state = (await handle.queryPermission?.({ mode })) ?? 'granted';
  if (state === 'granted' || !ask) {
    return state === 'granted';
  }
  return (await handle.requestPermission?.({ mode })) === 'granted';
}

export interface FileRead {
  text: string;
  lastModified: number;
  size: number;
  /** What this browser had last written into the file when it was read. */
  written?: OwnWrite | null;
}

/** Missing where the page is not served securely. */
const navigatorLocks = () => navigator.locks as LockManager | undefined;

/** Keeps a read of the file from landing between a write of this browser's, in any tab, and the note of it. */
async function withFile<T>(code: string, mode: LockMode, run: () => Promise<T>): Promise<T> {
  const locks = navigatorLocks();
  return locks ? locks.request(writeKey(code), { mode }, run) : run();
}

type FileObserver = new (changed: () => void) => {
  observe: (handle: TdfHandle) => Promise<void>;
  disconnect: () => void;
};

/**
 * Calls `changed` as soon as a program has written the file, where the browser
 * can tell (Chromium from 133), until the returned stop is called. Elsewhere,
 * or if the browser will not watch this file, the page's beat finds the save.
 * Meanwhile the page holds a lock, which Edge and Chrome take as a reason not
 * to put a page hidden behind TOM to sleep.
 */
export function onWritten(handle: TdfHandle, changed: () => void): () => void {
  const Observer = (globalThis as { FileSystemObserver?: FileObserver }).FileSystemObserver;
  const observer = Observer && new Observer(changed);
  observer?.observe(handle).catch(() => undefined);
  let release = () => {};
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  void navigatorLocks()?.request('cm-tdf', { mode: 'shared' }, () => held);
  return () => {
    observer?.disconnect();
    release();
  };
}

/** How long a read may take before the link gives up on it and reads again. */
export const READ_TIMEOUT_MS = 15_000;

type DiskFile = Pick<File, 'text' | 'lastModified' | 'size'>;

export async function contents(file: DiskFile): Promise<FileRead> {
  return { text: await file.text(), lastModified: file.lastModified, size: file.size };
}

const readFile = (handle: TdfHandle, last: FileRead | null, code: string): Promise<FileRead | null> =>
  withFile(code, 'shared', async () => {
    const file = await handle.getFile();
    // TOM saves twice as it pairs a round, and a USB stick keeps time in steps of two seconds.
    return file.lastModified === last?.lastModified && file.size === last.size
      ? null
      : { ...(await contents(file)), written: recallWrite(code) };
  });

/**
 * The file's text, or null when it has not changed since `last` was read. A
 * read that never finishes (the file held by another program, a drive gone
 * quiet) fails after READ_TIMEOUT_MS instead of holding the link forever.
 */
export async function readIfChanged(handle: TdfHandle, last: FileRead | null, code: string): Promise<FileRead | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg('Reading the file took too long'))), READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readFile(handle, last, code), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The time the file has with the `text` just written, or 0, which no save is at, once TOM has saved over it. Asked
 * again for some seconds where the file cannot be read: a write not remembered would pass for a save of TOM's.
 */
async function writtenAt(handle: TdfHandle, text: string, tries = 20): Promise<number> {
  try {
    const file = await handle.getFile();
    return (await file.text()) === text ? file.lastModified : 0;
  } catch (err) {
    if (tries === 0) {
      throw err;
    }
    await new Promise(resolve => {
      setTimeout(resolve, 250);
    });
    return writtenAt(handle, text, tries - 1);
  }
}

/**
 * Writes `text` into the file, if it is `still` linked once no other tab is
 * at it, and remembers the `results` it holds; whether it did.
 */
export const writeFile = (
  handle: TdfHandle,
  text: string,
  { code, results, still }: { code: string; results: string[]; still: () => boolean }
): Promise<boolean> =>
  withFile(code, 'exclusive', async () => {
    if (!still()) {
      return false;
    }
    const writable = await handle.createWritable?.();
    if (!writable) {
      throw new Error('Read-only file');
    }
    await writable.write(text);
    await writable.close();
    rememberWrite(code, { at: await writtenAt(handle, text), results });
    return true;
  });

// ---------- remembering a write ----------

/**
 * What this browser last wrote into an event's file: the modified time the
 * write left, which is no save of TOM's, and the results it held, by
 * pod:round:table. Kept in localStorage, so a reload, or a second tab on the
 * same file, does not send the write up as if TOM had saved it.
 */
export interface OwnWrite {
  at: number;
  results: string[];
}

const writeKey = (code: string) => `cm-tdf-write:${code}`;

const isOwnWrite = (value: unknown): value is OwnWrite =>
  typeof (value as OwnWrite | null)?.at === 'number' && Array.isArray((value as OwnWrite).results);

function recall(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

/** Keeps `value`, or with null forgets it; a browser that cannot store it remembers nothing. */
function remember(key: string, value: unknown) {
  try {
    if (value) {
      localStorage.setItem(key, JSON.stringify(value));
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Storage refused: a write is still in the file, and a reload checks the file only for being older.
  }
}

export function recallWrite(code: string): OwnWrite | null {
  const value = recall(writeKey(code));
  return isOwnWrite(value) ? value : null;
}

export const rememberWrite = (code: string, write: OwnWrite | null) => remember(writeKey(code), write);

const conflictKey = (code: string) => `cm-tdf-conflict:${code}`;

/**
 * Whether another copy was synced over the file's and the organizer has not
 * said which stands: kept like a write, so a reload asks too.
 */
export const inConflict = (code: string) => recall(conflictKey(code)) !== null;

export const rememberConflict = (code: string, conflict: true | null) => remember(conflictKey(code), conflict);

// ---------- remembering the handle ----------

const DB_NAME = 'ciphermaniac-tournaments';
const STORE = 'tdf-handles';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'));
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = run(transaction.objectStore(STORE));
    // Closing waits for the transaction. A failed request aborts it, so the abort carries every failure, a late commit's too.
    db.close();
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB unavailable'));
  });
}

/** Handles linked since the page loaded, Firefox's among them, which IndexedDB cannot keep. */
const held: Partial<Record<string, TdfHandle>> = {};

export async function rememberHandle(code: string, handle: TdfHandle): Promise<void> {
  held[code] = handle;
  // A handle the browser cannot keep leaves its name, for the console to ask for the file again after a reload.
  await withStore('readwrite', store => store.put(handle, code)).catch(async () => {
    // Unless it was unlinked meanwhile.
    if (held[code] === handle) {
      await withStore('readwrite', store => store.put({ name: handle.name }, code));
    }
  });
}

/** What is left of a handle the browser could not keep: the file's name, and no way to read it. */
const gone = {
  getFile: () => Promise.reject(new DOMException('', 'NotFoundError'))
};

export async function recallHandle(code: string): Promise<TdfHandle | null> {
  try {
    const kept = held[code] ?? ((await withStore('readonly', store => store.get(code))) as TdfHandle | undefined);
    return kept ? ('getFile' in kept ? kept : { ...(kept as { name: string }), ...gone }) : null;
  } catch {
    return null;
  }
}

export async function forgetHandle(code: string): Promise<void> {
  delete held[code];
  await withStore('readwrite', store => store.delete(code));
}
