/** Best-effort browser storage, with session storage and page memory when persistence is denied. */
const memory = new Map<string, string | null>();

function storage(persistent: boolean): Storage | null {
  try {
    return persistent ? localStorage : sessionStorage;
  } catch {
    return null;
  }
}

/** What storage holds now, which another tab may have written since this page last read it. */
export function readStored(persistent: boolean, key: string): string | null {
  try {
    return storage(persistent)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function write(persistent: boolean, key: string, value: string | null): boolean {
  try {
    const target = storage(persistent);
    if (!target) {
      return false;
    }
    if (value === null) {
      target.removeItem(key);
    } else {
      target.setItem(key, value);
    }
    return true;
  } catch {
    return false;
  }
}

export function readBrowserMemory(key: string, persistent = false): string | null {
  if (memory.has(key)) {
    return memory.get(key) ?? null;
  }
  const value = readStored(persistent, key) ?? (persistent ? readStored(false, key) : null);
  if (value !== null) {
    memory.set(key, value);
  }
  return value;
}

/** The JSON kept under `key`; null when there is none or it does not read. */
export function readJsonMemory<T>(key: string, persistent = false): T | null {
  try {
    return JSON.parse(readBrowserMemory(key, persistent) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

export function keepBrowserMemory(key: string, value: string | null, persistent = false): void {
  memory.set(key, value);
  const saved = write(persistent, key, value);
  if (persistent && (!saved || value === null)) {
    write(false, key, value);
  }
}

/** Every key `pattern` matches, wherever it was kept. */
export function browserMemoryKeys(pattern: RegExp): string[] {
  const kept = [...memory.keys(), ...Object.keys(storage(true) ?? {}), ...Object.keys(storage(false) ?? {})];
  return [...new Set(kept)].filter(key => pattern.test(key));
}

/** Forgets every key `pattern` matches, wherever it was kept. */
export function forgetBrowserMemory(pattern: RegExp): void {
  for (const key of browserMemoryKeys(pattern)) {
    keepBrowserMemory(key, null, true);
  }
}
