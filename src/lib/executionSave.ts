import type { LogEntry } from '@/types'
import type { createClient } from '@/lib/supabase/client'

/** Executions saved in parallel per round trip */
const SAVE_BATCH = 10

/** One "save execution" request: `times` identical executions, plus an
 *  optional photo. Built by ExecutionModal (and kid mode) from the form. */
export interface ExecutionRequest {
  taskId: string
  memberId: string
  cadenceVersionId: string
  completed: boolean
  durationMinutes: number | null
  durationSeconds: number | null
  notes: string | null
  /** Absolute ISO time the execution happened */
  executionTime: string
  tagIds: string[]
  times: number
  photo: File | null
  /** Title of the attachment row created for the photo */
  photoTitle: string
}

export interface ExecutionResult {
  /** Every execution was saved */
  ok: boolean
  /** How many executions reached the server — on a failure part way through
   *  a multi-execution save, the rest can be retried without duplicates */
  saved: number
  /** The executions were saved but the photo wasn't */
  photoFailed: boolean
}

let tempSeq = 0

/** The log entries the server will hold once `req` is saved, under temporary
 *  ids, so screens can show the new progress before the save finishes. They
 *  carry the same fields progress and streaks are computed from. */
export function buildOptimisticEntries(req: ExecutionRequest, now = new Date()): LogEntry[] {
  const batch = `${now.getTime().toString(36)}-${(tempSeq++).toString(36)}`
  return Array.from({ length: req.times }, (_, i) => ({
    id: `optimistic:${batch}:${i}`,
    taskId: req.taskId,
    memberId: req.memberId,
    loggedBy: '',
    loggedAt: now.toISOString(),
    executionTime: req.executionTime,
    cadenceVersionId: req.cadenceVersionId,
    completed: req.completed,
    durationMinutes: req.durationMinutes,
    durationSeconds: req.durationSeconds,
    notes: req.notes,
    tags: req.tagIds,
  }))
}


/** Saves the executions (in parallel batches, so 100 executions don't mean
 *  100 sequential round trips), then the photo. Never throws. */
export async function saveExecution(supabase: ReturnType<typeof createClient>, req: ExecutionRequest): Promise<ExecutionResult> {
  const logOne = async () => {
    try {
      const { error } = await supabase.rpc('log_execution', {
        p_task_id: req.taskId,
        p_member_id: req.memberId,
        p_cadence_version_id: req.cadenceVersionId,
        p_completed: req.completed,
        p_duration_minutes: req.durationMinutes,
        p_duration_seconds: req.durationSeconds,
        p_notes: req.notes,
        p_execution_time: req.executionTime,
        p_tag_ids: req.tagIds,
      })
      return !error
    } catch {
      return false
    }
  }

  let saved = 0
  for (let done = 0; done < req.times; done += SAVE_BATCH) {
    const batch = Array.from({ length: Math.min(SAVE_BATCH, req.times - done) }, logOne)
    const results = await Promise.all(batch)
    const ok = results.filter(Boolean).length
    saved += ok
    if (ok < results.length) return { ok: false, saved, photoFailed: false }
  }

  let photoFailed = false
  if (req.photo) {
    try {
      const ext = req.photo.name.split('.').pop() ?? 'jpg'
      const path = `${req.taskId}/${Date.now()}.${ext}`
      const { error: upErr } = await supabase.storage.from('log-photos').upload(path, req.photo)
      if (upErr) {
        photoFailed = true
      } else {
        const { data: { publicUrl } } = supabase.storage.from('log-photos').getPublicUrl(path)
        const { error: insErr } = await supabase.from('attachments').insert({
          task_id: req.taskId,
          type: 'image',
          url: publicUrl,
          title: req.photoTitle,
        })
        if (insErr) photoFailed = true
      }
    } catch {
      photoFailed = true
    }
  }

  return { ok: true, saved, photoFailed }
}
