import type { LogEntry } from '@/types'

/** PostgREST caps a single response at 1000 rows and truncates *silently* —
 *  no error, no indication. Any query over log_entries can exceed that, so it
 *  must page explicitly or progress calculations quietly go wrong. */
const PAGE_SIZE = 1000

interface FetchOptions {
  /** ISO timestamp; filters on logged_at when provided */
  since?: string
  /** ISO timestamp; only rows logged before it */
  before?: string
  /** ISO timestamp; only rows written (inserted_at) at or after it */
  insertedSince?: string
  /** Select by family (through the task) instead of by task ids — so logs
   *  can be fetched in parallel with the tasks, without waiting for their ids */
  familyId?: string
  /** Columns to select — defaults to everything */
  columns?: string
}

export async function fetchLogRows(
  supabase: any,
  taskIds: string[],
  { since, before, insertedSince, familyId, columns = '*' }: FetchOptions = {},
): Promise<any[]> {
  if (taskIds.length === 0 && !familyId) return []

  const rows: any[] = []
  // Keyset paging: each page continues after the last row of the previous one,
  // instead of OFFSET — which makes the database re-read and discard every
  // earlier row, so each page got slower than the last. Needs id and
  // logged_at in the selected columns; falls back to OFFSET otherwise.
  const canKeyset = columns === '*' || (/\bid\b/.test(columns) && /\blogged_at\b/.test(columns))
  let last: { logged_at: string; id: string } | null = null
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = familyId
      ? supabase.from('log_entries').select(`${columns}, tasks!inner(family_id)`).eq('tasks.family_id', familyId)
      : supabase.from('log_entries').select(columns).in('task_id', taskIds)
    if (since) query = query.gte('logged_at', since)
    if (before) query = query.lt('logged_at', before)
    if (insertedSince) query = query.gte('inserted_at', insertedSince)
    if (canKeyset && last) {
      query = query.or(
        `logged_at.lt."${last.logged_at}",and(logged_at.eq."${last.logged_at}",id.lt.${last.id})`,
      )
    }

    // Deterministic order so paging can't skip or repeat rows
    query = query
      .order('logged_at', { ascending: false })
      .order('id', { ascending: false })
    const { data, error } = await (canKeyset
      ? query.limit(PAGE_SIZE)
      : query.range(from, from + PAGE_SIZE - 1))

    if (error || !data) break
    rows.push(...data)
    if (data.length < PAGE_SIZE) break
    last = data[data.length - 1]
  }
  return rows
}

export function mapLogRow(l: any): LogEntry {
  return {
    id: l.id,
    taskId: l.task_id,
    memberId: l.member_id,
    loggedBy: l.logged_by,
    loggedAt: l.logged_at,
    executionTime: l.execution_time,
    cadenceVersionId: l.cadence_version_id,
    completed: l.completed,
    durationMinutes: l.duration_minutes,
    durationSeconds: l.duration_seconds,
    notes: l.notes,
    tags: [],
  }
}

/** Convenience wrapper returning mapped LogEntry objects. */
export async function fetchLogs(
  supabase: any,
  taskIds: string[],
  options?: FetchOptions,
): Promise<LogEntry[]> {
  return (await fetchLogRows(supabase, taskIds, options)).map(mapLogRow)
}

/** Index logs by task id in a single pass */
export function groupByTask<T extends { taskId: string }>(logs: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const l of logs) {
    const list = map.get(l.taskId)
    if (list) list.push(l)
    else map.set(l.taskId, [l])
  }
  return map
}

// ─── Daily summary ──────────────────────────────────────────────────────────
// Logs recorded before the summary cutoff (midnight Israel time, ~72h ago,
// rebuilt nightly) are read as per-day counts from log_daily_summary instead
// of row by row. See supabase/migrations/log_daily_summary.sql.

/** [task_id, member_id, logged_day, exec_day, total, completed, heat, done,
 *  minutes, progress_minutes?] — progress_minutes only from get_family_bundle */
export type SummaryRow =
  [string, string, string, string, number, number, number, number, number, number?]

/** Local noon of a YYYY-MM-DD day — safely inside that day in any nearby zone */
function noonOf(day: string): string {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(y, m - 1, d, 12).toISOString()
}

/** Turn one summary row back into log entries that aggregate exactly like
 *  the originals: same count, completions, "done" executions, heatmap
 *  executions and total minutes, on the same logged/performed days. Notes,
 *  exact times and per-entry durations are not part of the summary. */
export function expandSummaryRow(row: SummaryRow): LogEntry[] {
  const [taskId, memberId, loggedDay, execDay, total, completed, heat, done, minutes, progress] = row
  const loggedAt = noonOf(loggedDay)
  const executionTime = execDay === loggedDay ? null : noonOf(execDay)
  const base = (i: number) => ({
    id: `summary:${taskId}:${memberId}:${loggedDay}:${execDay}:${i}`,
    taskId, memberId, loggedBy: '', loggedAt, executionTime,
    cadenceVersionId: '', notes: null, tags: [],
  })
  const out: LogEntry[] = []
  let i = 0
  // Completed executions
  for (let k = 0; k < completed; k++) {
    out.push({ ...base(i++), completed: true, durationMinutes: 0, durationSeconds: null } as LogEntry)
  }
  // Not completed, but with minutes recorded — each needs at least 1 minute
  const minuteRows = heat - completed
  for (let k = 0; k < minuteRows; k++) {
    out.push({ ...base(i++), completed: false, durationMinutes: 1, durationSeconds: null } as LogEntry)
  }
  // Not completed, seconds only
  for (let k = 0; k < done - heat; k++) {
    out.push({ ...base(i++), completed: false, durationMinutes: 0, durationSeconds: 1 } as LogEntry)
  }
  // Recorded as not done
  for (let k = 0; k < total - done; k++) {
    out.push({ ...base(i++), completed: false, durationMinutes: 0, durationSeconds: null } as LogEntry)
  }
  // Put the remaining minutes on the first row that already counts as done,
  // so the minutes total is exact without changing any count
  const rest = minutes - minuteRows
  if (rest !== 0 && out.length > 0) {
    out[0] = { ...out[0], durationMinutes: (out[0].durationMinutes ?? 0) + rest }
  }
  // Duration progress (seconds when timed, else minutes) — carried whole by
  // the first entry so the day's total is exact
  if (progress !== undefined) {
    for (let k = 0; k < out.length; k++) out[k] = { ...out[k], progressMinutes: k === 0 ? Number(progress) : 0 }
  }
  return out
}

/** Logs for these tasks since `since` (or all time): summary rows for days
 *  before the cutoff, full rows after it. Falls back to raw rows only if the
 *  summary isn't set up or hasn't been built yet. */
export async function fetchLogsWithSummary(
  supabase: any,
  taskIds: string[],
  { since, columns = '*' }: FetchOptions = {},
): Promise<LogEntry[]> {
  if (taskIds.length === 0) return []

  // The cutoff is normally midnight ~3 days ago; read the recent raw rows in
  // parallel with the summary from a little before that
  const guessMs = Date.now() - 5 * 86400000
  const sinceMs = since ? Date.parse(since) : -Infinity
  const recentSince = new Date(Math.max(sinceMs, guessMs)).toISOString()
  const sinceDay = since ? since.slice(0, 10) : null

  // Rows written recently but dated before the cutoff (a past execution
  // logged late) aren't in the summary if written after the last rebuild.
  // Read recent writes in parallel and keep only those.
  const withInserted = columns === '*' ? columns : `${columns}, inserted_at`
  const [summary, recent, recentWrites] = await Promise.all([
    supabase.rpc('get_log_summary', { p_task_ids: taskIds, p_since: sinceDay }),
    fetchLogRows(supabase, taskIds, { since: recentSince, columns: withInserted }),
    fetchLogRows(supabase, taskIds, {
      since, before: recentSince, insertedSince: new Date(guessMs).toISOString(), columns: withInserted,
    }),
  ])

  const cutoff: string | null = summary.error ? null : summary.data?.cutoff ?? null
  const rebuiltAt: string | null = summary.data?.rebuilt_at ?? null
  if (!cutoff || !rebuiltAt) return fetchLogs(supabase, taskIds, { since, columns })
  const cutoffMs = Date.parse(cutoff)
  const rebuiltMs = Date.parse(rebuiltAt)

  // A row is in the summary exactly when it was logged before the cutoff and
  // already existed at the rebuild; everything else is read raw
  const notSummarised = (r: any) =>
    Date.parse(r.logged_at) >= cutoffMs || Date.parse(r.inserted_at) >= rebuiltMs

  let raw: any[]
  if (cutoffMs >= Date.parse(recentSince) && rebuiltMs >= guessMs) {
    // Normal case: the two windows read above cover every unsummarised row
    raw = [...recent, ...recentWrites].filter(notSummarised)
  } else {
    // The nightly job hasn't run for a while — read the uncovered range directly
    const [after, late] = await Promise.all([
      fetchLogRows(supabase, taskIds, { since: new Date(Math.max(sinceMs, cutoffMs)).toISOString(), columns }),
      fetchLogRows(supabase, taskIds, { since, before: cutoff, insertedSince: rebuiltAt, columns }),
    ])
    raw = [...after, ...late]
  }

  const rows: SummaryRow[] = summary.data?.rows ?? []
  return [...rows.flatMap(expandSummaryRow), ...raw.map(mapLogRow)]
}
