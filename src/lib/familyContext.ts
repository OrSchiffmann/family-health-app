import { getCurrentUser } from '@/lib/supabase/client'
import { readCache, setLastUserId, writeCache } from '@/lib/cache'

export interface FamilyContext {
  userId: string
  familyId: string
  isApproved: boolean
}

const KEY = 'family-context'
/** Re-validate the remembered family once per app session, not per screen */
let revalidated = false

/**
 * The signed-in user and their family. Every screen needs the family id
 * before it can query anything, which cost a round trip to family_users at
 * the start of every screen. It is now remembered after the first lookup
 * and re-checked in the background.
 *
 * Returns null when the user isn't signed in or has no family yet.
 */
export async function getFamilyContext(supabase: any): Promise<FamilyContext | null> {
  const user = await getCurrentUser(supabase)
  if (!user) return null
  setLastUserId(user.id)

  const cached = readCache<FamilyContext>(KEY, user.id)
  if (cached && cached.userId === user.id && cached.isApproved) {
    // Re-validate without blocking the screen (e.g. removed from the family)
    if (!revalidated) {
      revalidated = true
      void lookup(supabase, user.id)
    }
    return cached
  }
  return lookup(supabase, user.id)
}

async function lookup(supabase: any, userId: string): Promise<FamilyContext | null> {
  const { data: fu, error } = await supabase
    .from('family_users')
    .select('family_id, is_approved')
    .eq('user_id', userId)
    .limit(1)
    .maybeSingle()
  if (error) return readCache<FamilyContext>(KEY, userId) ?? null
  if (!fu) {
    writeCache(KEY, null, userId)
    return null
  }
  const ctx: FamilyContext = { userId, familyId: fu.family_id, isApproved: fu.is_approved !== false }
  writeCache(KEY, ctx, userId)
  return ctx
}
