'use client'

import { useState, useEffect, useRef } from 'react'
import { createClient } from '@/lib/supabase/client'
import type { Member, TaskWithDetails } from '@/types'
import { getActiveCadence } from '@/lib/progress'
import CelebrationOverlay from '@/components/ui/CelebrationOverlay'

interface Props {
  taskId: string
  memberId: string | null
  members: Member[]
  onClose: () => void
  onSaved: () => void
}

const TIMER_KEY = 'active_timer'

/** Most executions one update can record, for any task */
const MAX_EXECUTIONS = 100
/** Executions saved in parallel per round trip */
const SAVE_BATCH = 10

export default function ExecutionModal({ taskId, memberId, members, onClose, onSaved }: Props) {
  const supabase = createClient()
  const [task, setTask] = useState<TaskWithDetails | null>(null)
  const [selectedMemberId, setSelectedMemberId] = useState(memberId ?? '')
  const [completed, setCompleted] = useState(true)
  const [notes, setNotes] = useState('')
  const [executionTime, setExecutionTime] = useState('')
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [timerMode, setTimerMode] = useState(false)
  const [manualMinutes, setManualMinutes] = useState('')
  const [timerSeconds, setTimerSeconds] = useState(0)
  const [timerRunning, setTimerRunning] = useState(false)
  const [execCount, setExecCount] = useState(1)
  /** Typed text while the count field is being edited, so it can be cleared */
  const [execCountText, setExecCountText] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [showCelebration, setShowCelebration] = useState(false)
  const [photoFile, setPhotoFile] = useState<File | null>(null)
  const [photoPreview, setPhotoPreview] = useState<string | null>(null)
  const [uploadingPhoto, setUploadingPhoto] = useState(false)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  useEffect(() => {
    async function load() {
      const { data } = await supabase
        .from('tasks')
        .select('*, categories(*), subcategories(*), cadence_versions(*), tags(*), attachments(*)')
        .eq('id', taskId)
        .single()
      if (data) {
        setTask({
          ...data,
          assignedMembers: data.assigned_members,
          categoryId: data.category_id,
          subcategoryId: data.subcategory_id,
          taskType: data.task_type,
          endDate: data.end_date,
          isArchived: data.is_archived,
          createdAt: data.created_at,
          createdBy: data.created_by,
          category: data.categories,
          subcategory: data.subcategories,
          cadenceVersions: (data.cadence_versions ?? []).map((v: any) => ({
            id: v.id,
            taskId: v.task_id,
            effectiveFrom: v.effective_from,
            targetCount: v.target_count,
            targetMinutes: v.target_minutes,
            per: v.per,
            timesPerDay: v.times_per_day ?? null,
            createdAt: v.created_at ?? null,
          })),
          mediaAttachments: data.attachments,
        })
        if (!selectedMemberId && data.assigned_members?.length > 0) {
          setSelectedMemberId(data.assigned_members[0])
        }
      }
    }
    load()

    // Restore timer from localStorage
    const saved = localStorage.getItem(TIMER_KEY)
    if (saved) {
      const { id, startedAt } = JSON.parse(saved)
      if (id === taskId) {
        const elapsed = Math.floor((Date.now() - startedAt) / 1000)
        setTimerSeconds(elapsed)
        setTimerRunning(true)
        setTimerMode(true)
      }
    }
  }, [taskId])

  useEffect(() => {
    if (timerRunning) {
      intervalRef.current = setInterval(() => setTimerSeconds((s) => s + 1), 1000)
    } else {
      if (intervalRef.current) clearInterval(intervalRef.current)
    }
    return () => { if (intervalRef.current) clearInterval(intervalRef.current) }
  }, [timerRunning])

  function startTimer() {
    localStorage.setItem(TIMER_KEY, JSON.stringify({ id: taskId, startedAt: Date.now() - timerSeconds * 1000 }))
    setTimerRunning(true)
  }

  function pauseTimer() {
    setTimerRunning(false)
    localStorage.removeItem(TIMER_KEY)
  }

  function stopTimer() {
    setTimerRunning(false)
    localStorage.removeItem(TIMER_KEY)
  }

  function formatTimer(s: number) {
    const m = Math.floor(s / 60)
    const sec = s % 60
    return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  }

  function handlePhotoSelect(file: File) {
    setPhotoFile(file)
    setPhotoPreview(URL.createObjectURL(file))
  }

  function removePhoto() {
    if (photoPreview) URL.revokeObjectURL(photoPreview)
    setPhotoFile(null)
    setPhotoPreview(null)
  }

  async function handleSubmit() {
    if (!task || !selectedMemberId) return
    setSaving(true)
    setError('')

    const cadence = getActiveCadence(task.cadenceVersions, new Date())
    if (!cadence) { setSaving(false); return }

    const useTimerSeconds = task.taskType === 'duration' && timerMode && timerSeconds > 0
    // Any done/not-done task can record several executions at once, up to
    // MAX_EXECUTIONS — independent of the task's daily target
    const times = task.taskType === 'done_not_done' && completed
      ? Math.min(Math.max(1, execCount), MAX_EXECUTIONS)
      : 1
    const logOne = () => supabase.rpc('log_execution', {
        p_task_id: taskId,
        p_member_id: selectedMemberId,
        p_cadence_version_id: cadence.id,
        p_completed: task.taskType === 'done_not_done' ? completed : true,
        p_duration_minutes: task.taskType === 'duration' && !useTimerSeconds ? parseInt(manualMinutes || '0', 10) : null,
        p_duration_seconds: useTimerSeconds ? timerSeconds : null,
        p_notes: notes || null,
        p_execution_time: executionTime || new Date().toISOString(),
        p_tag_ids: selectedTags,
      })
    let saveErr = null
    // In batches, so 100 executions don't mean 100 sequential round trips
    for (let done = 0; done < times && !saveErr; done += SAVE_BATCH) {
      const batch = Array.from({ length: Math.min(SAVE_BATCH, times - done) }, logOne)
      const results = await Promise.all(batch)
      saveErr = results.find((r) => r.error)?.error ?? null
    }

    if (!saveErr && photoFile) {
      setUploadingPhoto(true)
      const ext = photoFile.name.split('.').pop() ?? 'jpg'
      const path = `${taskId}/${Date.now()}.${ext}`
      const { error: upErr } = await supabase.storage.from('log-photos').upload(path, photoFile)
      if (!upErr) {
        const { data: { publicUrl } } = supabase.storage.from('log-photos').getPublicUrl(path)
        const member = members.find((m) => m.id === selectedMemberId)
        const when = new Date(executionTime || Date.now()).toLocaleString('he-IL', {
          day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
        })
        await supabase.from('attachments').insert({
          task_id: taskId,
          type: 'image',
          url: publicUrl,
          title: `📷 תיעוד ביצוע — ${when}${member ? ` · ${member.name}` : ''}`,
        })
      }
      setUploadingPhoto(false)
    }

    setSaving(false)
    if (saveErr) {
      setError('שגיאה בשמירת הביצוע')
    } else {
      const member = members.find((m) => m.id === selectedMemberId)
      if (member?.celebrationMode) {
        setShowCelebration(true)
      } else {
        onSaved()
      }
    }
  }

  const assignedMembers = members.filter((m) => task?.assignedMembers.includes(m.id))
  const cadence = task ? getActiveCadence(task.cadenceVersions, new Date()) : null
  const targetMinutes = cadence?.targetMinutes ?? 0

  if (showCelebration) {
    const member = members.find((m) => m.id === selectedMemberId)
    return <CelebrationOverlay memberName={member?.name ?? ''} onDone={onSaved} />
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={onClose}>
      <div
        className="w-full max-w-md bg-white rounded-t-3xl p-6 pb-8 space-y-5"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Handle */}
        <div className="w-10 h-1 bg-gray-200 rounded-full mx-auto -mt-2 mb-1" />

        <h2 className="text-lg font-bold text-gray-900">
          {task?.title ?? 'רישום ביצוע'}
        </h2>

        {/* Member selector (if multiple) */}
        {assignedMembers.length > 1 && (
          <div>
            <label className="text-sm font-medium text-gray-700 mb-2 block">מבצע</label>
            <div className="flex gap-2 flex-wrap">
              {assignedMembers.map((m) => (
                <button
                  key={m.id}
                  onClick={() => setSelectedMemberId(m.id)}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium border transition-all ${
                    selectedMemberId === m.id ? 'text-white border-transparent' : 'border-gray-200 text-gray-600'
                  }`}
                  style={selectedMemberId === m.id ? { backgroundColor: m.avatarColor } : {}}
                >
                  {m.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Done/not done */}
        {task?.taskType === 'done_not_done' && (
          <label className="flex items-center gap-3 cursor-pointer">
            <input
              type="checkbox"
              checked={completed}
              onChange={(e) => setCompleted(e.target.checked)}
              className="h-5 w-5 rounded border-gray-300 text-teal-600 accent-teal-600"
            />
            <span className="font-medium text-gray-800">בוצע</span>
          </label>
        )}

        {/* Repetition count — any done/not-done task can record several
            executions at once, up to MAX_EXECUTIONS */}
        {task?.taskType === 'done_not_done' && completed && (
          <div>
            <label className="text-sm font-medium text-gray-700 mb-2 block">
              כמה פעמים בוצע?
              {cadence?.timesPerDay
                ? <span className="text-xs text-gray-400 mr-1">(יעד: {cadence.timesPerDay} פעמים ביום)</span>
                : cadence?.targetCount
                  ? <span className="text-xs text-gray-400 mr-1">(יעד: {cadence.targetCount} {cadence.per === 'day' ? 'ביום' : cadence.per === 'week' ? 'בשבוע' : 'בחודש'})</span>
                  : null}
            </label>
            <div className="flex items-center gap-4">
              <button
                type="button"
                aria-label="פחות"
                onClick={() => { setExecCountText(null); setExecCount(c => Math.max(1, c - 1)) }}
                className="h-10 w-10 rounded-full bg-gray-100 flex items-center justify-center text-xl font-bold text-gray-600">−</button>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={MAX_EXECUTIONS}
                value={execCountText ?? String(execCount)}
                onChange={(e) => {
                  setExecCountText(e.target.value)
                  const n = parseInt(e.target.value, 10)
                  if (!isNaN(n)) setExecCount(Math.min(MAX_EXECUTIONS, Math.max(1, n)))
                }}
                onBlur={() => setExecCountText(null)}
                className="text-3xl font-bold text-teal-600 flex-1 text-center bg-transparent outline-none w-0"
              />
              <button
                type="button"
                aria-label="יותר"
                onClick={() => { setExecCountText(null); setExecCount(c => Math.min(MAX_EXECUTIONS, c + 1)) }}
                className="h-10 w-10 rounded-full bg-gray-100 flex items-center justify-center text-xl font-bold text-gray-600">+</button>
            </div>
            {execCount >= MAX_EXECUTIONS && (
              <p className="text-xs text-gray-400 text-center mt-1">ניתן לרשום עד {MAX_EXECUTIONS} ביצועים בכל עדכון</p>
            )}
          </div>
        )}

        {/* Duration */}
        {task?.taskType === 'duration' && (
          <div className="space-y-3">
            {/* Mode toggle */}
            <div className="flex rounded-xl border border-gray-200 p-0.5 gap-0.5">
              {['טיימר', 'ידני'].map((label, i) => (
                <button
                  key={i}
                  onClick={() => setTimerMode(i === 0)}
                  className={`flex-1 rounded-lg py-2 text-sm font-medium transition-all ${
                    timerMode === (i === 0) ? 'bg-teal-600 text-white shadow-sm' : 'text-gray-500'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {timerMode ? (
              <div className="text-center space-y-3">
                <div className="text-5xl font-mono font-bold text-gray-900 tabular-nums">
                  {formatTimer(timerSeconds)}
                </div>
                {targetMinutes > 0 && (
                  <p className="text-xs text-gray-400">יעד: {targetMinutes} דקות</p>
                )}
                <div className="flex gap-2 justify-center">
                  {!timerRunning ? (
                    <button onClick={startTimer} className="rounded-full bg-teal-600 text-white px-6 py-2.5 text-sm font-semibold">
                      {timerSeconds === 0 ? 'התחל' : 'המשך'}
                    </button>
                  ) : (
                    <button onClick={pauseTimer} className="rounded-full bg-amber-500 text-white px-6 py-2.5 text-sm font-semibold">
                      השהה
                    </button>
                  )}
                  {timerSeconds > 0 && (
                    <button onClick={stopTimer} className="rounded-full border border-gray-200 text-gray-600 px-6 py-2.5 text-sm font-semibold">
                      עצור
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div>
                <label className="text-sm font-medium text-gray-700 mb-1.5 block">דקות</label>
                <input
                  type="number"
                  min={1}
                  value={manualMinutes}
                  onChange={(e) => setManualMinutes(e.target.value)}
                  placeholder="הכנס מספר דקות"
                  className="w-full rounded-xl border border-gray-200 px-4 py-3 text-base outline-none focus:ring-2 focus:ring-teal-500"
                />
              </div>
            )}
          </div>
        )}

        {/* When */}
        <div>
          <label className="text-sm font-medium text-gray-700 mb-1.5 block">מתי בוצע? (אופציונלי)</label>
          <input
            type="datetime-local"
            value={executionTime}
            onChange={(e) => setExecutionTime(e.target.value)}
            className="w-full rounded-xl border border-gray-200 px-4 py-3 text-sm outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        {/* Notes */}
        <div>
          <label className="text-sm font-medium text-gray-700 mb-1.5 block">הערות (אופציונלי)</label>
          <textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={2}
            placeholder="הערות לביצוע..."
            className="w-full rounded-xl border border-gray-200 px-4 py-3 text-sm resize-none outline-none focus:ring-2 focus:ring-teal-500"
          />
        </div>

        {/* Tags */}
        {task?.tags && task.tags.length > 0 && (
          <div>
            <label className="text-sm font-medium text-gray-700 mb-2 block">תגיות</label>
            <div className="flex gap-2 flex-wrap">
              {task.tags.map((tag) => (
                <button
                  key={tag.id}
                  onClick={() =>
                    setSelectedTags((prev) =>
                      prev.includes(tag.id) ? prev.filter((t) => t !== tag.id) : [...prev, tag.id]
                    )
                  }
                  className={`rounded-full px-3 py-1 text-xs font-medium border transition-all ${
                    selectedTags.includes(tag.id)
                      ? 'bg-teal-600 border-teal-600 text-white'
                      : 'border-gray-200 text-gray-600'
                  }`}
                >
                  {tag.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Photo */}
        <div>
          <label className="text-sm font-medium text-gray-700 mb-1.5 block">תיעוד בתמונה (אופציונלי)</label>
          {photoPreview ? (
            <div className="relative w-fit">
              <img src={photoPreview} alt="תצוגה מקדימה" className="h-28 w-28 rounded-2xl object-cover border border-gray-200" />
              <button
                onClick={removePhoto}
                className="absolute -top-2 -right-2 h-6 w-6 rounded-full bg-gray-900 text-white flex items-center justify-center text-xs"
              >✕</button>
            </div>
          ) : (
            <label className="flex items-center gap-2 rounded-xl border-2 border-dashed border-gray-200 px-4 py-3 text-sm text-gray-500 cursor-pointer w-fit">
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0zM18.75 10.5h.008v.008h-.008V10.5z" />
              </svg>
              צלמי או העלי תמונה
              <input type="file" accept="image/*" capture="environment" className="sr-only"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) handlePhotoSelect(f) }} />
            </label>
          )}
        </div>

        {error && <p className="text-sm text-red-500 text-center">{error}</p>}

        {/* Submit */}
        <button
          onClick={handleSubmit}
          disabled={saving || uploadingPhoto || (!selectedMemberId)}
          className="w-full rounded-xl bg-teal-600 text-white py-3.5 font-semibold text-base disabled:opacity-60 active:scale-95 transition-all"
        >
          {saving || uploadingPhoto ? 'שומר...' : 'שמור ביצוע'}
        </button>
      </div>
    </div>
  )
}
