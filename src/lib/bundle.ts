import type { LogEntry } from '@/types'
import { expandSummaryRow, type SummaryRow } from '@/lib/logs'

export interface FamilyBundle {
  /** Raw rows, in the same shape the screens read from direct queries */
  family: any
  members: any[]
  tasks: any[]
  /** Logs since the requested time, rebuilt from per-day counts */
  logs: LogEntry[]
}

/**
 * Everything the home and statistics screens need, in one call to Supabase
 * (see supabase/migrations/family_bundle.sql). Returns null if the function
 * isn't installed or the call fails, so screens can fall back to their
 * individual queries.
 */
/** Set once the function turns out not to be installed, so the screens stop
 *  paying a failed round trip on every load */
let unavailable = false

export async function fetchFamilyBundle(
  supabase: any,
  familyId: string,
  logSince: string,
  archived = false,
): Promise<FamilyBundle | null> {
  if (unavailable) return null
  const { data, error } = await supabase.rpc('get_family_bundle', {
    p_family_id: familyId,
    p_log_since: logSince,
    p_archived: archived,
  })
  if (error || !data) {
    // PGRST202: function not found
    if (error?.code === 'PGRST202') unavailable = true
    return null
  }
  return {
    family: data.family,
    members: data.members ?? [],
    tasks: data.tasks ?? [],
    logs: ((data.log_days ?? []) as SummaryRow[]).flatMap(expandSummaryRow),
  }
}
