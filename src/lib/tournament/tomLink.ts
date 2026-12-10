/**
 * Linking the .tdf TOM saves to, so the site follows the event without anyone
 * re-uploading it.
 *
 * Chromium browsers (Chrome, Edge: what a TOM laptop runs) can hold a handle
 * to a file on disk through the File System Access API. The organizer picks
 * the file once; the page then checks its modified time every couple of
 * seconds and, when TOM has saved, reads and parses it locally and sends the
 * parsed event up. The handle is kept in IndexedDB so a reload only has to ask
 * the browser for permission again, not for the file.
 *
 * The same handle can be written: results entered on the site go into the
 * file for TOM to open. TOM keeps its own copy in memory and saves over the
 * file, so the organizer has to reopen the event in TOM after a write.
 *
 * Firefox has no such handle, but a file picked there reads as it is on disk
 * now, not as it was when picked, so the page follows it all the same: it
 * reads the whole file on each look and counts a change of text as a save.
 * That link lasts only as long as the page, and cannot write the file.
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
  getFile: () => Promise<File>;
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
  let seen = { text: '', lastModified: 0 };
  return {
    name: file.name,
    getFile: async () => {
      const text = await file.text();
      if (text !== seen.text) {
        seen = { text, lastModified: Math.max(Date.now(), seen.lastModified + 1) };
      }
      return new File([text], file.name, { lastModified: seen.lastModified });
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
}

/** How long a read may take before the link gives up on it and reads again. */
export const READ_TIMEOUT_MS = 15_000;

async function readFile(handle: TdfHandle, lastModified: number): Promise<FileRead | null> {
  const file = await handle.getFile();
  if (file.lastModified === lastModified) {
    return null;
  }
  return { text: await file.text(), lastModified: file.lastModified };
}

/**
 * The file's text, or null when it has not changed since `lastModified`. A
 * read that never finishes (the file held by another program, a drive gone
 * quiet) fails after READ_TIMEOUT_MS instead of holding the link forever.
 */
export async function readIfChanged(handle: TdfHandle, lastModified: number): Promise<FileRead | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg('Reading the file took too long'))), READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readFile(handle, lastModified), late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function writeFile(handle: TdfHandle, text: string): Promise<void> {
  const writable = await handle.createWritable?.();
  if (!writable) {
    throw new Error('Read-only file');
  }
  await writable.write(text);
  await writable.close();
}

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

export function recallWrite(code: string): OwnWrite | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(writeKey(code)) ?? 'null');
    return isOwnWrite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Remembers a write, or with null forgets it; a browser that cannot store it remembers nothing. */
export function rememberWrite(code: string, write: OwnWrite | null) {
  try {
    if (write) {
      localStorage.setItem(writeKey(code), JSON.stringify(write));
    } else {
      localStorage.removeItem(writeKey(code));
    }
  } catch {
    // Storage refused: the write is still in the file, only not remembered.
  }
}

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
  await withStore('readwrite', store => store.put(handle, code));
}

export async function recallHandle(code: string): Promise<TdfHandle | null> {
  try {
    return held[code] ?? ((await withStore('readonly', store => store.get(code))) as TdfHandle | undefined) ?? null;
  } catch {
    return null;
  }
}

export async function forgetHandle(code: string): Promise<void> {
  delete held[code];
  await withStore('readwrite', store => store.delete(code));
}
