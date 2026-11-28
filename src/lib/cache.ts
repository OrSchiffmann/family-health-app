/**
 * Stale-while-revalidate cache for screen data.
 *
 * Every screen used to start from nothing: a spinner, then a chain of
 * queries. Screens now render the last data they showed straight away and
 * refresh it in the background. Entries live in memory (instant between
 * screens) and in localStorage (instant on app open), scoped to the signed-in
 * user, and are cleared on sign-out.
 *
 * Storage can be unavailable (private mode, full, blocked); every access is
 * guarded and the app simply falls back to loading normally.
 */

const PREFIX = 'fh-cache:'
const LAST_USER_KEY = 'fh-last-user'
/** Bump when the shape of cached data changes, so old entries are ignored */
const VERSION = 1

const memory = new Map<string, unknown>()
/** Counts writes per key, so a slow background load can tell whether newer
 *  data was written while it was in flight */
const writes = new Map<string, number>()

function storageKey(key: string, userId: string) {
  return `${PREFIX}v${VERSION}:${userId}:${key}`
}

/** The user the cache belongs to, known synchronously on first render */
export function lastUserId(): string | null {
  try {
    return localStorage.getItem(LAST_USER_KEY)
  } catch {
    return null
  }
}

export function setLastUserId(userId: string) {
  try {
    const prev = localStorage.getItem(LAST_USER_KEY)
    // A different account on this device: drop the previous account's data
    if (prev && prev !== userId) clearCache()
    localStorage.setItem(LAST_USER_KEY, userId)
  } catch {
    /* storage unavailable */
  }
}

export function readCache<T>(key: string, userId: string | null = lastUserId()): T | undefined {
  if (!userId) return undefined
  const k = storageKey(key, userId)
  if (memory.has(k)) return memory.get(k) as T
  try {
    const raw = localStorage.getItem(k)
    if (raw == null) return undefined
    const value = JSON.parse(raw) as T
    memory.set(k, value)
    return value
  } catch {
    return undefined
  }
}

/** `persist: false` keeps an entry in memory only — for large data that
 *  isn't worth the localStorage space */
export function writeCache(key: string, value: unknown, userId: string | null = lastUserId(), persist = true) {
  if (!userId) return
  const k = storageKey(key, userId)
  memory.set(k, value)
  writes.set(k, (writes.get(k) ?? 0) + 1)
  if (!persist) return
  try {
    localStorage.setItem(k, JSON.stringify(value))
  } catch {
    // Quota exceeded or unavailable — memory still holds it
    try { localStorage.removeItem(k) } catch { /* ignore */ }
  }
}

/** How many times `key` has been written this app session. A background
 *  loader records it before fetching and only stores its result if nothing
 *  newer (e.g. a screen's own refresh after a save) was written meanwhile. */
export function cacheWriteCount(key: string, userId: string | null = lastUserId()): number {
  if (!userId) return 0
  return writes.get(storageKey(key, userId)) ?? 0
}

export function clearCache() {
  memory.clear()
  writes.clear()
  try {
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k && (k.startsWith(PREFIX) || k === LAST_USER_KEY)) keys.push(k)
    }
    keys.forEach((k) => localStorage.removeItem(k))
  } catch {
    /* storage unavailable */
  }
}
