import { getFamilyContext } from '@/lib/familyContext'
import { cacheWriteCount, lastUserId, writeCache } from '@/lib/cache'
import {
  loadStatisticsSnapshot, STATS_CACHE_KEY, STATS_PERSIST,
  loadSettingsSnapshot, SETTINGS_CACHE_KEY, SETTINGS_PERSIST,
  loadQuestionnaireSnapshot, QUESTIONNAIRE_CACHE_KEY, QUESTIONNAIRE_PERSIST,
} from '@/lib/screenData'

/**
 * Warms the cache for the other main screens once the home screen has
 * loaded, so their first visit renders straight away. Every screen still
 * refreshes itself on open, so preloaded data is never shown for longer than
 * that one background refresh.
 *
 * Runs at most once per app session, when the browser is idle, and not at
 * all on save-data or very slow connections.
 */

let scheduled = false

/** Wait at least this long after the feed has rendered, so the preload
 *  doesn't compete with the feed's own follow-up requests */
const MIN_DELAY_MS = 1500
/** …and start by this point even if the browser never goes idle */
const IDLE_TIMEOUT_MS = 4000

function slowConnection(): boolean {
  const c = (navigator as any).connection
  if (!c) return false
  return !!c.saveData || c.effectiveType === 'slow-2g' || c.effectiveType === '2g'
}

const screens = [
  { key: STATS_CACHE_KEY, persist: STATS_PERSIST, load: loadStatisticsSnapshot },
  { key: SETTINGS_CACHE_KEY, persist: SETTINGS_PERSIST, load: loadSettingsSnapshot },
  { key: QUESTIONNAIRE_CACHE_KEY, persist: QUESTIONNAIRE_PERSIST, load: loadQuestionnaireSnapshot },
]

async function run(supabase: any) {
  const ctx = await getFamilyContext(supabase)
  if (!ctx || !ctx.isApproved) return
  await Promise.all(screens.map(async ({ key, persist, load }) => {
    // If the screen itself writes newer data while this is in flight (the
    // user opened it, or saved something), keep that instead
    const before = cacheWriteCount(key, ctx.userId)
    try {
      const snap = await load(supabase, ctx)
      // (and nothing at all if the user signed out meanwhile)
      if (lastUserId() !== ctx.userId) return
      if (cacheWriteCount(key, ctx.userId) === before) writeCache(key, snap, ctx.userId, persist)
    } catch {
      /* the screen will simply load normally */
    }
  }))
}

export function schedulePreload(supabase: any) {
  if (scheduled || typeof window === 'undefined') return
  scheduled = true
  if (slowConnection()) return
  const start = () => { void run(supabase) }
  setTimeout(() => {
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(start, { timeout: IDLE_TIMEOUT_MS })
    } else {
      setTimeout(start, 0)
    }
  }, MIN_DELAY_MS)
}
