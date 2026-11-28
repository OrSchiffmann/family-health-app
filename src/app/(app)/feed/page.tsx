'use client'

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { subDays, startOfMonth, startOfWeek, addDays } from 'date-fns'
import { createClient, getCurrentUser } from '@/lib/supabase/client'
import TaskCard from '@/components/feed/TaskCard'
import FilterBar, { type FeedFilters } from '@/components/feed/FilterBar'
import MemberChip from '@/components/ui/MemberChip'
import ExecutionModal from '@/components/tasks/ExecutionModal'
import type { TaskWithDetails, Member, Category, CadenceProgress, LogEntry, FirstDayOfWeek } from '@/types'
import { computeProgress, computeDayStreak, getActiveCadence } from '@/lib/progress'
import { fetchLogs, groupByTask } from '@/lib/logs'
import { getFamilyContext } from '@/lib/familyContext'
import { readCache, writeCache } from '@/lib/cache'
import { schedulePreload } from '@/lib/preload'
import { fetchFamilyBundle } from '@/lib/bundle'
import Toast from '@/components/ui/Toast'
import Confetti from '@/components/ui/Confetti'

function toDateFnsDay(d: FirstDayOfWeek): 0 | 1 | 6 {
  return d === 'sunday' ? 0 : d === 'monday' ? 1 : 6
}

/** What the feed last showed, so it can render instantly next time */
interface FeedSnapshot {
  familyId: string
  members: Member[]
  memberAges: { id: string; months: number | null }[]
  tasks: TaskWithDetails[]
  categories: Category[]
  logs: LogEntry[]
  firstDayOfWeek: 0 | 1 | 6
  reminderSettings: { enabled: boolean; time: string }
}
const FEED_CACHE_KEY = 'feed'

export default function FeedPage() {
  const router = useRouter()
  const supabase = createClient()
  const [members, setMembers] = useState<Member[]>([])
  const [tasks, setTasks] = useState<TaskWithDetails[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [selectedMember, setSelectedMember] = useState<string | null>(null)
  const [logTaskId, setLogTaskId] = useState<string | null>(null)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [firstDayOfWeek, setFirstDayOfWeek] = useState<0 | 1 | 6>(0)
  const [toast, setToast] = useState<{ message: string; variant: 'success' | 'celebrate' } | null>(null)
  const [confetti, setConfetti] = useState(false)
  const [dailyExercise, setDailyExercise] = useState<{ name: string; nameEn: string | null; description: string | null; emoji: string } | null>(null)
  const [dailyDismissed, setDailyDismissed] = useState(false)
  const [familyId, setFamilyId] = useState('')
  const [memberAges, setMemberAges] = useState<{ id: string; months: number | null }[]>([])
  const [reminderSettings, setReminderSettings] = useState<{ enabled: boolean; time: string }>({ enabled: false, time: '18:00' })
  const [weeklyDismissed, setWeeklyDismissed] = useState(false)
  const preLogProgressRef = useRef<CadenceProgress | null>(null)

  const [filters, setFilters] = useState<FeedFilters>({
    timeWindow: 'week',
    categoryIds: [],
    taskType: 'all',
    progressStatus: 'all',
    showArchived: false,
    search: '',
  })

  // Show what the feed last showed right away; loadData refreshes it
  useEffect(() => {
    const snap = readCache<FeedSnapshot>(FEED_CACHE_KEY)
    if (!snap) return
    setFamilyId(snap.familyId)
    setMembers(snap.members)
    setMemberAges(snap.memberAges)
    setTasks(snap.tasks)
    setCategories(snap.categories)
    setLogs(snap.logs)
    setFirstDayOfWeek(snap.firstDayOfWeek)
    setReminderSettings(snap.reminderSettings)
    setLoading(false)
  }, [])

  const loadData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true)

    const ctx = await getFamilyContext(supabase)
    if (!ctx) {
      if (await getCurrentUser(supabase)) router.push('/onboarding')
      return
    }
    if (!ctx.isApproved) { router.push('/pending'); return }
    const familyId = ctx.familyId
    setFamilyId(familyId)

    // Covers the current period for any cadence (incl. a week straddling the
    // month boundary).
    const since = startOfMonth(subDays(new Date(), 6)).toISOString()

    // One call returns family, members, tasks and the month's logs as
    // per-day counts. Each call to Supabase costs ~0.3s+, and the logs alone
    // used to take several sequential pages of individual rows.
    let familyData: any, membersData: any[] | null, tasksData: any[] | null, allLogs: LogEntry[]
    const bundle = await fetchFamilyBundle(supabase, familyId, since, filters.showArchived)
    if (bundle) {
      ;({ family: familyData, members: membersData, tasks: tasksData, logs: allLogs } = bundle)
    } else {
      // Bundle function not installed — individual queries, in parallel
      const results = await Promise.all([
        supabase.from('families').select('first_day_of_week, reminder_enabled, reminder_time').eq('id', familyId).single(),
        supabase.from('members').select('*').eq('family_id', familyId).eq('is_archived', false),
        supabase
          .from('tasks')
          .select(`*, categories(*), subcategories(*), cadence_versions(*), tags(*), attachments(*)`)
          .eq('family_id', familyId)
          .eq('is_archived', filters.showArchived ? true : false),
        fetchLogs(supabase, [], { since, familyId }),
      ])
      familyData = results[0].data
      membersData = results[1].data
      tasksData = results[2].data
      allLogs = results[3]
    }

    if (familyData?.first_day_of_week) {
      setFirstDayOfWeek(toDateFnsDay(familyData.first_day_of_week as FirstDayOfWeek))
    }
    setReminderSettings({
      enabled: familyData?.reminder_enabled ?? false,
      time: (familyData?.reminder_time ?? '18:00').slice(0, 5),
    })

    const memberList: Member[] = (membersData ?? []).map((m: any) => ({
      id: m.id,
      familyId: m.family_id,
      name: m.name,
      avatarColor: m.avatar_color,
      avatarUrl: m.avatar_url ?? null,
      isArchived: m.is_archived,
      createdAt: m.created_at,
      celebrationMode: m.celebration_mode ?? false,
    }))
    setMembers(memberList)

    const ages = (membersData ?? []).map((m: any) => {
      if (!m.birth_date) return { id: m.id, months: null }
      const birth = new Date(m.birth_date)
      const months = (new Date().getFullYear() - birth.getFullYear()) * 12
                   + (new Date().getMonth() - birth.getMonth())
      return { id: m.id, months }
    })
    setMemberAges(ages)

    const cats: Category[] = []
    const enriched: TaskWithDetails[] = (tasksData ?? []).map((t: any) => {
      if (t.categories && !cats.find((c: Category) => c.id === t.categories.id)) {
        cats.push({
          id: t.categories.id,
          memberId: t.categories.member_id,
          name: t.categories.name,
          color: t.categories.color,
          isDefault: t.categories.is_default,
          sortOrder: t.categories.sort_order,
          subcategories: [],
        })
      }
      return {
        ...t,
        assignedMembers: t.assigned_members,
        categoryId: t.category_id,
        subcategoryId: t.subcategory_id,
        taskType: t.task_type,
        endDate: t.end_date,
        isArchived: t.is_archived,
        createdAt: t.created_at,
        createdBy: t.created_by,
        category: t.categories,
        subcategory: t.subcategories,
        cadenceVersions: (t.cadence_versions ?? []).map((v: any) => ({
          id: v.id,
          taskId: v.task_id,
          effectiveFrom: v.effective_from,
          targetCount: v.target_count,
          targetMinutes: v.target_minutes,
          per: v.per,
          timesPerDay: v.times_per_day ?? null,
          createdAt: v.created_at ?? null,
        })),
        mediaAttachments: t.attachments,
      }
    })

    // Auto-archive tasks whose end date has passed
    const today = new Date().toISOString().split('T')[0]
    const expiredIds = enriched
      .filter((t) => t.endDate && t.endDate < today && !t.isArchived)
      .map((t) => t.id)
    if (expiredIds.length > 0) {
      await supabase.from('tasks').update({ is_archived: true }).in('id', expiredIds)
      enriched.forEach((t) => { if (expiredIds.includes(t.id)) t.isArchived = true })
    }

    const visibleTasks = enriched.filter((t) => !t.isArchived || filters.showArchived)
    setCategories(cats)
    setTasks(visibleTasks)

    // Same rows as before: only logs of the tasks loaded above
    const taskIdSet = new Set(enriched.map((t) => t.id))
    const feedLogs = allLogs.filter((l) => taskIdSet.has(l.taskId))
    setLogs(feedLogs)

    setLoading(false)
    setRefreshing(false)
    // Once per app session, when idle: warm the cache for the other main
    // screens so their first visit renders straight away
    schedulePreload(supabase)

    if (!filters.showArchived) {
      const firstDay = familyData?.first_day_of_week
        ? toDateFnsDay(familyData.first_day_of_week as FirstDayOfWeek) : 0
      writeCache(FEED_CACHE_KEY, {
        familyId, members: memberList, memberAges: ages, tasks: visibleTasks, categories: cats,
        logs: feedLogs, firstDayOfWeek: firstDay,
        reminderSettings: {
          enabled: familyData?.reminder_enabled ?? false,
          time: (familyData?.reminder_time ?? '18:00').slice(0, 5),
        },
      } satisfies FeedSnapshot)
    }
  }, [filters.showArchived])

  useEffect(() => { loadData() }, [loadData])

  // Map each member's age to the exercise_library "target" bucket it should
  // draw from. A string, so the effect below only re-runs (and re-queries)
  // when the buckets actually change — not on every reload of the same data.
  const exerciseTargets = useMemo(() => {
    const targets = new Set<'toddler' | 'child' | 'adult'>()
    memberAges.forEach(({ months }) => {
      if (months == null) targets.add('adult')
      else if (months <= 42) targets.add('toddler')
      else if (months <= 72) targets.add('child')
      else targets.add('adult')
    })
    if (targets.size === 0) targets.add('adult')
    return Array.from(targets).sort().join(',')
  }, [memberAges])

  // Exercise of the day — deterministic daily pick, scoped to targets relevant to this family
  useEffect(() => {
    const todayKey = new Date().toDateString()
    if (localStorage.getItem('daily_exercise_dismissed') === todayKey) {
      setDailyDismissed(true)
      return
    }
    if (members.length === 0) return

    const targets = exerciseTargets.split(',')

    ;(async () => {
      const { data } = await supabase
        .from('exercise_library')
        .select('name, name_en, description, exercise_library_categories(emoji)')
        .eq('is_active', true)
        .in('target', targets)
      if (!data || data.length === 0) return

      // Deterministic per day AND per family, so different families see different picks
      const start = new Date(new Date().getFullYear(), 0, 0)
      const dayOfYear = Math.floor((Date.now() - start.getTime()) / 86400000)
      let familyHash = 0
      for (const ch of familyId) familyHash = (familyHash * 31 + ch.charCodeAt(0)) >>> 0
      const pick: any = data[(dayOfYear + familyHash) % data.length]

      setDailyExercise({
        name: pick.name,
        nameEn: pick.name_en,
        description: pick.description,
        emoji: pick.exercise_library_categories?.emoji ?? '💡',
      })
    })()
  }, [members.length, exerciseTargets, familyId])

  function dismissDaily() {
    localStorage.setItem('daily_exercise_dismissed', new Date().toDateString())
    setDailyDismissed(true)
  }

  // Logs indexed by task once, instead of every progress/streak lookup
  // rescanning the whole log list (which ran several times per task per render)
  const logsByTask = useMemo(() => groupByTask(logs), [logs])

  /** Progress for every task under the current member selection */
  const progressByTask = useMemo(() => new Map(tasks.map((t) => [
    t.id,
    computeProgress(t, selectedMember, logsByTask.get(t.id) ?? [], firstDayOfWeek),
  ])), [tasks, selectedMember, logsByTask, firstDayOfWeek])

  // Family-wide (unfiltered) pending count, used by the reminder check below
  const reminderSummary = useMemo(() => {
    const withTarget = tasks
      .filter((t) => !t.isArchived)
      .map((t) => computeProgress(t, null, logsByTask.get(t.id) ?? [], firstDayOfWeek))
      .filter((p) => p.target > 0)
    const done = withTarget.filter((p) => p.achieved >= p.target).length
    return { done, total: withTarget.length }
  }, [tasks, logsByTask, firstDayOfWeek])

  // Foreground daily reminder — checks every minute while the app is open
  useEffect(() => {
    if (!reminderSettings.enabled) return
    if (typeof window === 'undefined' || !('Notification' in window)) return

    function checkReminder() {
      if (Notification.permission !== 'granted') return
      const now = new Date()
      const [h, m] = reminderSettings.time.split(':').map(Number)
      const target = new Date(now)
      target.setHours(h, m, 0, 0)
      const diffMinutes = (now.getTime() - target.getTime()) / 60000
      if (diffMinutes < 0 || diffMinutes > 3) return // fire once, within a 3-minute window after the target time

      const todayKey = now.toDateString()
      if (localStorage.getItem('reminder_sent_date') === todayKey) return
      if (reminderSummary.total === 0 || reminderSummary.done >= reminderSummary.total) return

      localStorage.setItem('reminder_sent_date', todayKey)
      new Notification('תזכורת מהאפליקציה המשפחתית 🔔', {
        body: `${reminderSummary.total - reminderSummary.done} משימות עדיין מחכות היום`,
        icon: '/icon-192',
      })
    }

    checkReminder()
    const interval = setInterval(checkReminder, 60000)
    return () => clearInterval(interval)
  }, [reminderSettings, reminderSummary.done, reminderSummary.total])

  // Weekly recap — last completed week vs the week before, shown for the first few days of a new week
  const weekStart = startOfWeek(new Date(), { weekStartsOn: firstDayOfWeek })
  const weekKey = weekStart.toISOString().slice(0, 10)
  const withinRecapWindow = new Date() < addDays(weekStart, 3)

  useEffect(() => {
    setWeeklyDismissed(localStorage.getItem('weekly_recap_dismissed') === weekKey)
  }, [weekKey])

  function dismissWeekly() {
    localStorage.setItem('weekly_recap_dismissed', weekKey)
    setWeeklyDismissed(true)
  }

  const weeklyRecap = (() => {
    const lastWeekEnd = subDays(weekStart, 1)
    const lastWeekStart = startOfWeek(lastWeekEnd, { weekStartsOn: firstDayOfWeek })
    const prevWeekEnd = subDays(lastWeekStart, 1)
    const prevWeekStart = startOfWeek(prevWeekEnd, { weekStartsOn: firstDayOfWeek })

    const inRange = (d: Date, start: Date, end: Date) => d >= start && d <= addDays(end, 1)
    const isDone = (l: LogEntry) => l.completed || (l.durationMinutes ?? 0) > 0 || (l.durationSeconds ?? 0) > 0

    const lastWeekLogs = logs.filter((l) => isDone(l) && inRange(new Date(l.executionTime ?? l.loggedAt), lastWeekStart, lastWeekEnd))
    const prevWeekLogs = logs.filter((l) => isDone(l) && inRange(new Date(l.executionTime ?? l.loggedAt), prevWeekStart, prevWeekEnd))

    const perMember = members.map((m) => ({
      member: m,
      count: lastWeekLogs.filter((l) => l.memberId === m.id).length,
    })).filter((x) => x.count > 0).sort((a, b) => b.count - a.count)

    return {
      total: lastWeekLogs.length,
      delta: lastWeekLogs.length - prevWeekLogs.length,
      topMember: perMember[0] ?? null,
      lastWeekStart,
      lastWeekEnd,
    }
  })()

  function getStatusScore(task: TaskWithDetails): 0 | 1 | 2 {
    const p = getProgress(task)
    if (p.target === 0) return 0
    if (p.achieved >= p.target) return 2      // done
    if (p.achieved > 0) return 1              // in_progress
    return 0                                  // open
  }

  const searchTerm = filters.search.trim().toLowerCase()

  const filteredTasks = tasks
    .filter((t) => {
      if (selectedMember && !t.assignedMembers.includes(selectedMember)) return false
      if (filters.categoryIds.length > 0 && !filters.categoryIds.includes(t.categoryId)) return false
      if (filters.taskType !== 'all' && t.taskType !== filters.taskType) return false
      if (searchTerm) {
        // Match title, description or category name — the name alone is often
        // not what you remember about a task
        const haystack = [t.title, t.description, t.category?.name]
          .filter(Boolean).join(' ').toLowerCase()
        if (!haystack.includes(searchTerm)) return false
      }
      if (filters.progressStatus !== 'all') {
        const score = getStatusScore(t)
        if (filters.progressStatus === 'open' && score !== 0) return false
        if (filters.progressStatus === 'in_progress' && score !== 1) return false
        if (filters.progressStatus === 'done' && score !== 2) return false
      }
      return true
    })
    .sort((a, b) => {
      // open (0) → in_progress (1) → done (2)
      return getStatusScore(a) - getStatusScore(b)
    })

  function getProgress(task: TaskWithDetails): CadenceProgress {
    return progressByTask.get(task.id)
      ?? computeProgress(task, selectedMember, logsByTask.get(task.id) ?? [], firstDayOfWeek)
  }

  function getStreak(task: TaskWithDetails): number {
    if (task.taskType !== 'done_not_done') return 0
    const cadence = getActiveCadence(task.cadenceVersions, new Date())
    if (!cadence) return 0
    // Daily requirement: timesPerDay for compound cadences, targetCount for daily tasks, else any completion
    const required = cadence.timesPerDay ?? (cadence.per === 'day' ? (cadence.targetCount ?? 1) : 1)
    return computeDayStreak(logsByTask.get(task.id) ?? [], selectedMember, required)
  }

  // Daily summary across the visible tasks
  const summary = (() => {
    const withTarget = filteredTasks.filter((t) => getProgress(t).target > 0)
    const done = withTarget.filter((t) => { const p = getProgress(t); return p.achieved >= p.target }).length
    return { done, total: withTarget.length }
  })()

  function handleLog(taskId: string) {
    const task = filteredTasks.find((t) => t.id === taskId)
    if (task) preLogProgressRef.current = getProgress(task)
    setLogTaskId(taskId)
  }

  async function handleSaved(taskId: string) {
    setLogTaskId(null)
    await loadData(true)
    // Check if this save pushed the task to 100%
    const pre = preLogProgressRef.current
    if (pre && pre.target > 0 && pre.achieved < pre.target) {
      setConfetti(true)
      setToast({ message: '🎉 כל הכבוד! המשימה הושלמה!', variant: 'celebrate' })
    } else {
      setToast({ message: '✓ נרשם!', variant: 'success' })
    }
    preLogProgressRef.current = null
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="h-8 w-8 rounded-full border-2 border-indigo-600 border-t-transparent animate-spin" />
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="sticky top-0 bg-[#F0FAFA] z-10 px-4 pt-5 pb-3 space-y-3">
        {/* Member chips */}
        <div className="flex items-center gap-2">
          <div className="flex gap-2 overflow-x-auto scrollbar-hide pb-0.5 flex-1">
            <MemberChip
              member={{ id: 'all', name: 'הכל', avatarColor: '#6366f1' }}
              selected={selectedMember === null}
              onClick={() => { setSelectedMember(null); setFilters(f => ({ ...f, categoryIds: [] })) }}
            />
            {members.map((m) => (
              <MemberChip
                key={m.id}
                member={m}
                selected={selectedMember === m.id}
                onClick={() => { setSelectedMember(m.id); setFilters(f => ({ ...f, categoryIds: [] })) }}
              />
            ))}
          </div>
          <button onClick={() => router.push('/achievements')}
            title="אוסף הישגים"
            className="h-9 w-9 rounded-full bg-white shadow-sm flex items-center justify-center text-lg shrink-0 active:scale-95 transition-transform">
            🏆
          </button>
          <button onClick={() => router.push('/kid-mode')}
            title="מצב ילד"
            className="h-9 w-9 rounded-full bg-white shadow-sm flex items-center justify-center text-lg shrink-0 active:scale-95 transition-transform">
            🧒
          </button>
        </div>

        <FilterBar filters={filters} categories={categories} selectedMember={selectedMember} onChange={setFilters} />

        {refreshing && (
          <div className="flex items-center justify-center py-1">
            <div className="h-4 w-4 rounded-full border-2 border-t-transparent animate-spin" style={{ borderColor: '#0AB5B5', borderTopColor: 'transparent' }} />
          </div>
        )}
      </div>

      {/* Task list */}
      <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
        {!searchTerm && summary.total > 0 && (
          <div className="rounded-3xl px-5 py-4 text-white" style={{ background: 'linear-gradient(135deg, #0AB5B5, #0891B2)' }}>
            <div className="flex items-center justify-between">
              <div>
                <p className="font-bold text-base">
                  {summary.done === summary.total
                    ? '🎉 הכל הושלם — יום מושלם!'
                    : `${summary.done} מתוך ${summary.total} הושלמו`}
                </p>
                <p className="text-xs text-white/70 mt-0.5">
                  {new Date().toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long' })}
                </p>
              </div>
              <div className="relative h-12 w-12 shrink-0">
                <svg viewBox="0 0 36 36" className="h-12 w-12 -rotate-90">
                  <circle cx="18" cy="18" r="15" fill="none" stroke="rgba(255,255,255,0.25)" strokeWidth="4" />
                  <circle cx="18" cy="18" r="15" fill="none" stroke="white" strokeWidth="4" strokeLinecap="round"
                    strokeDasharray={`${(summary.done / summary.total) * 94.2} 94.2`} />
                </svg>
                <span className="absolute inset-0 flex items-center justify-center text-xs font-bold">
                  {Math.round((summary.done / summary.total) * 100)}%
                </span>
              </div>
            </div>
          </div>
        )}
        {!searchTerm && withinRecapWindow && !weeklyDismissed && weeklyRecap.total > 0 && (
          <div className="rounded-3xl px-5 py-4 text-white" style={{ background: 'linear-gradient(135deg, #6366F1, #8B5CF6)' }}>
            <div className="flex items-start justify-between gap-2">
              <div className="flex-1 min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wide opacity-80">📊 סיכום השבוע שעבר</p>
                <p className="font-bold text-base mt-0.5">
                  {weeklyRecap.total} ביצועים
                  {weeklyRecap.delta !== 0 && (
                    <span className="text-sm font-semibold opacity-90 mr-1.5">
                      ({weeklyRecap.delta > 0 ? '↑' : '↓'} {Math.abs(weeklyRecap.delta)} לעומת שבוע קודם)
                    </span>
                  )}
                </p>
                {weeklyRecap.topMember && (
                  <p className="text-xs opacity-80 mt-1">
                    🏅 {weeklyRecap.topMember.member.name} עם הכי הרבה ביצועים ({weeklyRecap.topMember.count})
                  </p>
                )}
              </div>
              <button onClick={dismissWeekly} className="text-white/70 text-xs shrink-0">✕</button>
            </div>
          </div>
        )}
        {!searchTerm && dailyExercise && !dailyDismissed && (
          <div className="bg-white rounded-3xl shadow-sm px-5 py-4 border-2 border-dashed" style={{ borderColor: '#99F6E4' }}>
            <div className="flex items-start gap-3">
              <span className="text-2xl shrink-0">{dailyExercise.emoji}</span>
              <div className="flex-1 min-w-0">
                <p className="text-[10px] font-bold text-teal-600 uppercase tracking-wide">💡 תרגיל היום</p>
                <p className="font-bold text-gray-900 text-sm mt-0.5">
                  {dailyExercise.name}
                  {dailyExercise.nameEn && <span className="text-xs text-gray-400 font-normal mr-1">· {dailyExercise.nameEn}</span>}
                </p>
                {dailyExercise.description && (
                  <p className="text-xs text-gray-500 mt-1 line-clamp-2" dir="ltr" style={{ textAlign: 'left' }}>{dailyExercise.description}</p>
                )}
                <div className="flex gap-3 mt-2">
                  <button onClick={() => router.push('/questionnaire')} className="text-xs font-bold text-teal-600">
                    הוסיפו דרך השאלון ←
                  </button>
                  <button onClick={dismissDaily} className="text-xs text-gray-400">הסתר להיום</button>
                </div>
              </div>
            </div>
          </div>
        )}
        {filteredTasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <div className="h-16 w-16 rounded-full bg-gray-100 flex items-center justify-center mb-4">
              <svg className="h-8 w-8 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
              </svg>
            </div>
            {searchTerm ? (
              <>
                <p className="font-medium text-gray-700">לא נמצאו תוצאות</p>
                <p className="text-sm text-gray-400 mt-1">אין משימה שמתאימה ל&quot;{filters.search.trim()}&quot;</p>
                <button
                  onClick={() => setFilters((f) => ({ ...f, search: '' }))}
                  className="mt-4 rounded-xl bg-teal-50 text-teal-700 px-4 py-2 text-sm font-semibold"
                >
                  נקה חיפוש
                </button>
              </>
            ) : (
              <>
                <p className="font-medium text-gray-700">אין משימות</p>
                <p className="text-sm text-gray-400 mt-1">צרו משימה חדשה כדי להתחיל</p>
              </>
            )}
          </div>
        ) : (
          filteredTasks.map((task) => (
            <TaskCard
              key={task.id}
              task={task}
              members={members.filter((m) => task.assignedMembers.includes(m.id))}
              progress={getProgress(task)}
              streak={getStreak(task)}
              showMembers={selectedMember === null}
              onLog={handleLog}
            />
          ))
        )}
      </div>

      <Toast
        message={toast?.message ?? ''}
        show={!!toast}
        variant={toast?.variant ?? 'success'}
        onHide={() => setToast(null)}
      />
      <Confetti trigger={confetti} onDone={() => setConfetti(false)} />

      {/* Execution modal */}
      {logTaskId && (
        <ExecutionModal
          taskId={logTaskId}
          memberId={selectedMember}
          members={members}
          onClose={() => setLogTaskId(null)}
          onSaved={() => handleSaved(logTaskId)}
        />
      )}
    </div>
  )
}
