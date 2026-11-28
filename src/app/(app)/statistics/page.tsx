'use client'

import { useState, useEffect, useMemo } from 'react'
import { createClient } from '@/lib/supabase/client'
import { getFamilyContext } from '@/lib/familyContext'
import { readCache, writeCache } from '@/lib/cache'
import { fetchFamilyBundle } from '@/lib/bundle'
import { Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ComposedChart, Line, Legend } from 'recharts'
import {
  format, parseISO, eachDayOfInterval,
  startOfDay, endOfDay, addDays,
  startOfWeek, endOfWeek, addWeeks,
  startOfMonth, endOfMonth, addMonths,
  subDays, getDay,
} from 'date-fns'
import { he } from 'date-fns/locale'
import type { Member, Category, TaskWithDetails, LogEntry } from '@/types'
import { getActiveCadence } from '@/lib/progress'
import { fetchLogsWithSummary, mapLogRow, groupByTask } from '@/lib/logs'
import MemberChip from '@/components/ui/MemberChip'

type Tab = 'summary' | 'consistency' | 'categories' | 'weekday' | 'task'

const DOW_LONG = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת']
const DOW_SHORT = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש']
/** How many past occurrences of the chosen weekday to chart */
const DOW_OCCURRENCES = 8
/** Matches the 90-day window allLogs is fetched with */
const HISTORY_DAYS = 90
type PeriodMode = 'day' | 'week' | 'month'
type Range = '7d' | '30d' | '3m'

function getPeriodBounds(mode: PeriodMode, offset: number, fdow: 0 | 1 | 6 = 0) {
  const now = new Date()
  if (mode === 'day') {
    const d = addDays(startOfDay(now), offset)
    return { start: d, end: endOfDay(d) }
  }
  if (mode === 'week') {
    const ws = addWeeks(startOfWeek(now, { weekStartsOn: fdow }), offset)
    return { start: ws, end: endOfWeek(ws, { weekStartsOn: fdow }) }
  }
  const ms = addMonths(startOfMonth(now), offset)
  return { start: ms, end: endOfMonth(ms) }
}

function periodLabel(mode: PeriodMode, offset: number, fdow: 0 | 1 | 6 = 0): string {
  const { start, end } = getPeriodBounds(mode, offset, fdow)
  if (mode === 'day') {
    if (offset === 0) return 'היום'
    if (offset === -1) return 'אתמול'
    return format(start, 'EEEE, d MMMM yyyy', { locale: he })
  }
  if (mode === 'week') {
    if (offset === 0) return 'השבוע הנוכחי'
    if (offset === -1) return 'שבוע שעבר'
    return `${format(start, 'd MMM', { locale: he })} – ${format(end, 'd MMM yyyy', { locale: he })}`
  }
  if (offset === 0) return 'החודש הנוכחי'
  if (offset === -1) return 'חודש שעבר'
  return format(start, 'MMMM yyyy', { locale: he })
}

/** A log with its timestamps parsed once up front. Parsing ISO strings inside
 *  every filter was the bulk of this page's work — tens of thousands of
 *  `new Date()` calls per render on a phone. */
type TimedLog = LogEntry & {
  /** loggedAt, epoch ms */
  at: number
  /** Local calendar day of loggedAt */
  loggedDay: string
  /** Local calendar day the task was actually performed */
  execDay: string
}

/** Local-calendar day key — equivalent to date-fns isSameDay */
function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

function toTimedLog(l: LogEntry): TimedLog {
  const logged = new Date(l.loggedAt)
  return {
    ...l,
    at: logged.getTime(),
    loggedDay: dayKey(logged),
    execDay: l.executionTime ? dayKey(new Date(l.executionTime)) : dayKey(logged),
  }
}

const isDoneLog = (l: LogEntry) =>
  l.completed || (l.durationMinutes ?? 0) > 0 || (l.durationSeconds ?? 0) > 0

function logsInPeriod(logs: TimedLog[], mode: PeriodMode, offset: number, fdow: 0 | 1 | 6) {
  const { start, end } = getPeriodBounds(mode, offset, fdow)
  const s = start.getTime()
  const e = end.getTime()
  return logs.filter((l) => l.at >= s && l.at <= e)
}

function groupByDay(logs: LogEntry[]) {
  const map = new Map<string, LogEntry[]>()
  for (const l of logs) {
    const key = dayKey(new Date(l.loggedAt))
    const list = map.get(key)
    if (list) list.push(l)
    else map.set(key, [l])
  }
  return map
}

/** Columns the statistics view reads — notes and other fields are only needed
 *  on the task tab, which runs its own query */
/** What the screen last loaded, kept in memory so coming back is instant */
interface StatsSnapshot {
  members: Member[]
  categories: Category[]
  tasks: TaskWithDetails[]
  allLogs: TimedLog[]
  firstDayOfWeek: 0 | 1 | 6
}
const STATS_CACHE_KEY = 'statistics'

const LOG_COLUMNS = 'id, task_id, member_id, logged_at, execution_time, completed, duration_minutes, duration_seconds'

export default function StatisticsPage() {
  const supabase = createClient()
  const [tab, setTab] = useState<Tab>('summary')
  const [members, setMembers] = useState<Member[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [tasks, setTasks] = useState<TaskWithDetails[]>([])
  const [allLogs, setAllLogs] = useState<TimedLog[]>([])
  const [selectedMember, setSelectedMember] = useState<string | null>(null)
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<string[]>([])
  const [periodMode, setPeriodMode] = useState<PeriodMode>('week')
  const [periodOffset, setPeriodOffset] = useState(0)
  const [firstDayOfWeek, setFirstDayOfWeek] = useState<0 | 1 | 6>(0)
  const [metric, setMetric] = useState<'completion' | 'execution'>('completion')
  const [selectedTask, setSelectedTask] = useState<string>('')
  const [taskLogs, setTaskLogs] = useState<LogEntry[]>([])
  const [range, setRange] = useState<Range>('30d')
  const [selectedDow, setSelectedDow] = useState<number>(getDay(new Date()))
  const [compareA, setCompareA] = useState(format(new Date(), 'yyyy-MM-dd'))
  const [compareB, setCompareB] = useState(format(subDays(new Date(), 7), 'yyyy-MM-dd'))
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    // Show what this screen last loaded right away, then refresh it
    const snap = readCache<StatsSnapshot>(STATS_CACHE_KEY)
    if (snap) {
      setMembers(snap.members)
      setCategories(snap.categories)
      setTasks(snap.tasks)
      setAllLogs(snap.allLogs)
      setFirstDayOfWeek(snap.firstDayOfWeek)
      setLoading(false)
    }

    async function load() {
      // Family id is remembered after the first lookup — no round trip per screen
      const ctx = await getFamilyContext(supabase)
      if (!ctx) return
      const fu = { family_id: ctx.familyId }

      const since = subDays(new Date(), HISTORY_DAYS).toISOString()
      // One call: family, members, tasks and 90 days of logs as per-day counts
      const bundle = await fetchFamilyBundle(supabase, fu.family_id, since)
      const [{ data: familyData }, { data: membersData }, { data: tasksData }] = bundle
        ? [{ data: bundle.family }, { data: bundle.members }, { data: bundle.tasks }]
        : await Promise.all([
          supabase.from('families').select('first_day_of_week').eq('id', fu.family_id).single(),
          supabase.from('members').select('*').eq('family_id', fu.family_id).eq('is_archived', false),
          supabase.from('tasks').select('*, categories(*), subcategories(*), cadence_versions(*), tags(*), attachments(*)')
            .eq('family_id', fu.family_id).eq('is_archived', false),
        ])

      const d = familyData?.first_day_of_week
      const fdow: 0 | 1 | 6 = !d ? 0 : d === 'sunday' ? 0 : d === 'monday' ? 1 : 6
      if (d) setFirstDayOfWeek(fdow)

      const memberList: Member[] = (membersData ?? []).map((m: any) => ({
        id: m.id, familyId: m.family_id, name: m.name,
        avatarColor: m.avatar_color, avatarUrl: m.avatar_url ?? null,
        isArchived: m.is_archived, createdAt: m.created_at, celebrationMode: m.celebration_mode ?? false,
      }))
      setMembers(memberList)

      const cats: Category[] = []
      const enriched: TaskWithDetails[] = (tasksData ?? []).map((t: any) => {
        if (t.categories && !cats.find((c: Category) => c.id === t.categories.id)) {
          cats.push({
            id: t.categories.id, memberId: t.categories.member_id,
            name: t.categories.name, color: t.categories.color,
            isDefault: t.categories.is_default, sortOrder: t.categories.sort_order,
            subcategories: [],
          })
        }
        return {
          ...t,
          assignedMembers: t.assigned_members, categoryId: t.category_id,
          subcategoryId: t.subcategory_id, taskType: t.task_type,
          endDate: t.end_date, isArchived: t.is_archived,
          createdAt: t.created_at, createdBy: t.created_by,
          category: t.categories, subcategory: t.subcategories,
          cadenceVersions: (t.cadence_versions ?? []).map((v: any) => ({
            id: v.id, taskId: v.task_id, effectiveFrom: v.effective_from,
            targetCount: v.target_count, targetMinutes: v.target_minutes, per: v.per,
            timesPerDay: v.times_per_day ?? null,
            createdAt: v.created_at ?? null,
          })),
          mediaAttachments: t.attachments,
        }
      })
      setCategories(cats)
      setTasks(enriched)
      const ids = enriched.map((t) => t.id)

      // Days before the nightly summary cutoff come as per-day counts; only
      // the last ~72 hours are read row by row
      const logs = bundle
        ? bundle.logs
        : await fetchLogsWithSummary(supabase, ids, { since, columns: LOG_COLUMNS })
      const timed = logs.map(toTimedLog)
      setAllLogs(timed)
      setLoading(false)
      // Memory only: 90 days of logs isn't worth localStorage space
      writeCache(STATS_CACHE_KEY, {
        members: memberList, categories: cats, tasks: enriched, allLogs: timed, firstDayOfWeek: fdow,
      } satisfies StatsSnapshot, undefined, false)
    }
    load()
  }, [])

  useEffect(() => {
    if (tab === 'task' && selectedTask) loadTaskStats(selectedTask)
  }, [selectedTask, range, tab])

  async function loadTaskStats(tid: string) {
    const since = range === '7d' ? new Date(Date.now() - 7 * 86400000)
      : range === '30d' ? new Date(Date.now() - 30 * 86400000)
      : new Date(Date.now() - 90 * 86400000)
    const { data } = await supabase
      .from('log_entries').select('*').eq('task_id', tid)
      .gte('logged_at', since.toISOString()).order('logged_at')
    setTaskLogs((data ?? []).map(mapLogRow))
  }

  function toggleCategory(id: string) {
    setSelectedCategoryIds((prev) => prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id])
  }
  function handleSelectMember(id: string | null) {
    setSelectedMember(id)
    setSelectedCategoryIds([])
  }

  // Everything below is derived from the loaded data and the current
  // selection. It is memoised and indexed so a tap (switching a tab, picking
  // a weekday, changing a date) doesn't rescan every log many times over.

  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])

  // Filtered tasks for selected member/categories
  const filteredTasks = useMemo(() => tasks.filter((t) => {
    if (selectedMember && !t.assignedMembers.includes(selectedMember)) return false
    if (selectedCategoryIds.length > 0 && !selectedCategoryIds.includes(t.categoryId)) return false
    return true
  }), [tasks, selectedMember, selectedCategoryIds])
  const visibleCategories = selectedMember ? categories.filter((c) => c.memberId === selectedMember) : categories

  /** Logs matching the member/category selection (all 90 days) */
  const scopedLogs = useMemo(() => allLogs.filter((l) => {
    if (selectedMember && l.memberId !== selectedMember) return false
    const task = taskById.get(l.taskId)
    if (!task) return false
    if (selectedCategoryIds.length > 0 && !selectedCategoryIds.includes(task.categoryId)) return false
    return true
  }), [allLogs, taskById, selectedMember, selectedCategoryIds])

  // Logs for current and previous period, filtered by member/category
  const periodLogs = useMemo(
    () => logsInPeriod(scopedLogs, periodMode, periodOffset, firstDayOfWeek),
    [scopedLogs, periodMode, periodOffset, firstDayOfWeek])
  const prevPeriodLogs = useMemo(
    () => logsInPeriod(scopedLogs, periodMode, periodOffset - 1, firstDayOfWeek),
    [scopedLogs, periodMode, periodOffset, firstDayOfWeek])

  // ── SUMMARY stats ──────────────────────────────────────────────
  const summaryStats = useMemo(() => {
    if (tab !== 'summary') return null
    const now = new Date()
    const targetOf = new Map(filteredTasks.map((t) => {
      const cadence = getActiveCadence(t.cadenceVersions, now)
      const target = !cadence ? null
        : t.taskType === 'duration' ? (cadence.targetMinutes ?? 0) : (cadence.targetCount ?? 0)
      return [t.id, target] as const
    }))

    function taskCounts(taskLogs: LogEntry[] | undefined, task: TaskWithDetails) {
      const list = taskLogs ?? []
      const achieved = task.taskType === 'duration'
        ? list.reduce((s, l) => s + (l.durationMinutes ?? 0), 0)
        : list.filter((l) => l.completed).length
      if (metric === 'execution') return achieved > 0
      const target = targetOf.get(task.id)
      if (target == null) return false
      return achieved >= target && target > 0
    }
    const countCompleted = (byTask: Map<string, LogEntry[]>, taskList: TaskWithDetails[]) =>
      taskList.filter((t) => taskCounts(byTask.get(t.id), t)).length

    const currByTask = groupByTask(periodLogs)
    const prevByTask = groupByTask(prevPeriodLogs)
    const curr = { completed: countCompleted(currByTask, filteredTasks), total: filteredTasks.length }
    const prev = { completed: countCompleted(prevByTask, filteredTasks), total: filteredTasks.length }

    const perMember = (selectedMember ? members.filter((m) => m.id === selectedMember) : members).map((m) => {
      const mTasks = filteredTasks.filter((t) => t.assignedMembers.includes(m.id))
      const mCurr = countCompleted(groupByTask(periodLogs.filter((l) => l.memberId === m.id)), mTasks)
      const mPrev = countCompleted(groupByTask(prevPeriodLogs.filter((l) => l.memberId === m.id)), mTasks)
      return { member: m, tasks: mTasks.length, curr: mCurr, prev: mPrev }
    })

    return {
      curr,
      prev,
      delta: curr.completed - prev.completed,
      // Raw execution counts (individual log entries), not task-completion ratios
      currExecutions: periodLogs.filter(isDoneLog).length,
      prevExecutions: prevPeriodLogs.filter(isDoneLog).length,
      perMember,
    }
  }, [tab, filteredTasks, periodLogs, prevPeriodLogs, metric, members, selectedMember])

  // ── WEEKDAY COMPARISON ─────────────────────────────────────────
  // Respects the member/category selection, and dates by when the task was
  // actually performed rather than when it was recorded.
  /** Executions per local calendar day — one pass instead of one per day */
  const executionsByDay = useMemo(() => {
    const map = new Map<string, number>()
    if (tab !== 'weekday') return map
    for (const l of scopedLogs) {
      if (!isDoneLog(l)) continue
      map.set(l.execDay, (map.get(l.execDay) ?? 0) + 1)
    }
    return map
  }, [tab, scopedLogs])
  const executionsOn = (day: Date) => executionsByDay.get(dayKey(day)) ?? 0

  const historyDays = useMemo(
    () => eachDayOfInterval({ start: subDays(new Date(), HISTORY_DAYS - 1), end: new Date() }),
    [])

  /** Average executions per weekday across the whole history window */
  const weekdayAverages = useMemo(() => DOW_LONG.map((label, dow) => {
    const days = historyDays.filter((d) => getDay(d) === dow)
    const total = days.reduce((sum, d) => sum + (executionsByDay.get(dayKey(d)) ?? 0), 0)
    return {
      dow,
      label,
      short: DOW_SHORT[dow],
      total,
      occurrences: days.length,
      avg: days.length > 0 ? Number((total / days.length).toFixed(1)) : 0,
    }
  }), [historyDays, executionsByDay])

  /** The last N occurrences of the selected weekday, oldest first */
  const dowSeries = useMemo(() => historyDays
    .filter((d) => getDay(d) === selectedDow)
    .slice(-DOW_OCCURRENCES)
    .map((d) => ({
      date: d,
      label: format(d, 'd/M'),
      ביצועים: executionsByDay.get(dayKey(d)) ?? 0,
    })), [historyDays, selectedDow, executionsByDay])

  const dowStats = useMemo(() => {
    const values = dowSeries.map((p) => p.ביצועים)
    if (values.length === 0) return { avg: 0, best: 0, latest: 0, vsAvg: 0 }
    const avg = values.reduce((a, b) => a + b, 0) / values.length
    const latest = values[values.length - 1]
    return {
      avg: Number(avg.toFixed(1)),
      best: Math.max(...values),
      latest,
      vsAvg: Number((latest - avg).toFixed(1)),
    }
  }, [dowSeries])

  /** Free-form comparison between any two dates */
  const compareResult = (() => {
    const parse = (s: string) => (s ? startOfDay(parseISO(s)) : null)
    const a = parse(compareA)
    const b = parse(compareB)
    if (!a || !b || isNaN(a.getTime()) || isNaN(b.getTime())) return null
    const aCount = executionsOn(a)
    const bCount = executionsOn(b)
    return {
      a: { date: a, count: aCount, label: format(a, 'EEEE d/M', { locale: he }) },
      b: { date: b, count: bCount, label: format(b, 'EEEE d/M', { locale: he }) },
      delta: aCount - bCount,
      sameWeekday: getDay(a) === getDay(b),
    }
  })()

  // ── CONSISTENCY / STREAK ──────────────────────────────────────
  /** Sorted log timestamps per member, so "any log in this period?" is a
   *  binary search instead of a full scan per period per member */
  const memberLogTimes = useMemo(() => {
    const map = new Map<string, number[]>()
    if (tab !== 'consistency') return map
    for (const l of scopedLogs) {
      const list = map.get(l.memberId)
      if (list) list.push(l.at)
      else map.set(l.memberId, [l.at])
    }
    for (const list of map.values()) list.sort((a, b) => a - b)
    return map
  }, [tab, scopedLogs])

  function computeStreak(memberId: string) {
    // Count consecutive periods backward from current offset with ≥1 completion
    const times = memberLogTimes.get(memberId) ?? []
    let streak = 0
    let o = periodOffset
    for (let i = 0; i < 52; i++) {
      const { start, end } = getPeriodBounds(periodMode, o, firstDayOfWeek)
      // First timestamp >= start
      let lo = 0
      let hi = times.length
      const s = start.getTime()
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (times[mid] < s) lo = mid + 1
        else hi = mid
      }
      if (lo >= times.length || times[lo] > end.getTime()) break
      streak++
      o--
    }
    return streak
  }

  // 28-day heatmap (always daily)
  const heatmapDays = useMemo(() => eachDayOfInterval({ start: subDays(new Date(), 27), end: new Date() }), [])
  const heatmapCounts = useMemo(() => {
    const map = new Map<string, number>()
    if (tab !== 'consistency') return map
    for (const l of allLogs) {
      if (selectedMember && l.memberId !== selectedMember) continue
      if (!(l.completed || (l.durationMinutes ?? 0) > 0)) continue
      map.set(l.loggedDay, (map.get(l.loggedDay) ?? 0) + 1)
    }
    return map
  }, [tab, allLogs, selectedMember])
  const heatmapCount = (day: Date) => heatmapCounts.get(dayKey(day)) ?? 0

  // ── CATEGORY DISTRIBUTION ──────────────────────────────────────
  /** taskId → categoryId, for tasks in the current selection */
  const filteredTaskCategory = useMemo(
    () => new Map(filteredTasks.map((t) => [t.id, t.categoryId])),
    [filteredTasks])

  const categoryStats = useMemo(() => {
    if (tab !== 'categories') return []
    const totals = new Map<string, { completions: number; minutes: number }>()
    for (const l of periodLogs) {
      const catId = filteredTaskCategory.get(l.taskId)
      if (catId === undefined) continue
      const t = totals.get(catId) ?? { completions: 0, minutes: 0 }
      if (l.completed) t.completions++
      t.minutes += l.durationMinutes ?? 0
      totals.set(catId, t)
    }
    return categories
      .filter((c) => !selectedMember || c.memberId === selectedMember)
      .map((cat) => {
        const { completions, minutes } = totals.get(cat.id) ?? { completions: 0, minutes: 0 }
        return { cat, completions, minutes, total: completions + minutes }
      })
      .filter((c) => c.total > 0)
      .sort((a, b) => b.total - a.total)
  }, [tab, periodLogs, filteredTaskCategory, categories, selectedMember])

  /** Stacked trend for the top categories over the last 4 periods */
  const categoryTrend = useMemo(() => {
    if (tab !== 'categories' || categoryStats.length === 0) return []
    const top = categoryStats.slice(0, 4)
    return [-3, -2, -1, 0].map((o) => {
      const logs = logsInPeriod(scopedLogs, periodMode, periodOffset + o, firstDayOfWeek)
      const point: any = { label: periodLabel(periodMode, periodOffset + o, firstDayOfWeek).slice(0, 6) }
      const counts = new Map<string, number>()
      for (const l of logs) {
        if (!(l.completed || (l.durationMinutes ?? 0) > 0)) continue
        const catId = filteredTaskCategory.get(l.taskId)
        if (catId !== undefined) counts.set(catId, (counts.get(catId) ?? 0) + 1)
      }
      top.forEach(({ cat }) => { point[cat.name] = counts.get(cat.id) ?? 0 })
      return point
    })
  }, [tab, categoryStats, scopedLogs, periodMode, periodOffset, firstDayOfWeek, filteredTaskCategory])

  // ── TASK tab ──────────────────────────────────────────────────
  const selectedTaskData = taskById.get(selectedTask)
  const taskChartData = useMemo(() => {
    if (tab !== 'task' || !selectedTaskData || taskLogs.length === 0) return []
    const byDay = groupByDay(taskLogs)
    const days = eachDayOfInterval({
      start: subDays(new Date(), range === '7d' ? 6 : range === '30d' ? 29 : 89),
      end: new Date(),
    })
    return days.map((d) => {
      const dayLogs = byDay.get(dayKey(d)) ?? []
      const value = selectedTaskData.taskType === 'duration'
        ? dayLogs.reduce((s, l) => s + (l.durationMinutes ?? 0), 0)
        : dayLogs.filter((l) => l.completed).length
      const cadence = getActiveCadence(selectedTaskData.cadenceVersions, d)
      const target = selectedTaskData.taskType === 'duration' ? (cadence?.targetMinutes ?? 0) : (cadence?.targetCount ?? 0)
      return { date: format(d, 'd/M'), value, target }
    })
  }, [tab, selectedTaskData, taskLogs, range])

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="h-8 w-8 rounded-full border-2 border-teal-600 border-t-transparent animate-spin" />
      </div>
    )
  }

  const TABS: { value: Tab; label: string }[] = [
    { value: 'summary', label: 'סיכום' },
    { value: 'consistency', label: 'עקביות' },
    { value: 'categories', label: 'קטגוריות' },
    { value: 'weekday', label: 'ימים' },
    { value: 'task', label: 'משימה' },
  ]

  return (
    <div className="flex flex-col min-h-full">
      {/* Header */}
      <div className="sticky top-0 bg-white z-10 border-b border-gray-100">
        <div className="px-4 pt-4 pb-2">
          <h1 className="text-xl font-bold text-gray-900 mb-3">סטטיסטיקות</h1>
          {/* Tabs */}
          <div className="flex gap-0.5 p-0.5 bg-gray-100 rounded-xl mb-3">
            {TABS.map(({ value, label }) => (
              <button key={value} onClick={() => setTab(value)}
                className={`flex-1 py-1.5 rounded-lg text-xs font-medium transition-all ${
                  tab === value ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'
                }`}>
                {label}
              </button>
            ))}
          </div>

          {/* Period nav + member chips — hidden on task tab */}
          {tab !== 'task' && (
            <>
              {/* Period nav does not apply to the weekday tab, which always
                  spans the same fixed history window */}
              {tab !== 'weekday' && (
              <div className="flex items-center justify-between mb-2">
                <div className="flex gap-1 p-0.5 bg-gray-100 rounded-lg">
                  {(['day', 'week', 'month'] as PeriodMode[]).map((m) => (
                    <button key={m} onClick={() => { setPeriodMode(m); setPeriodOffset(0) }}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium transition-all ${
                        periodMode === m ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'
                      }`}>
                      {m === 'day' ? 'יום' : m === 'week' ? 'שבוע' : 'חודש'}
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <button onClick={() => setPeriodOffset((o) => o - 1)}
                    className="h-7 w-7 rounded-full bg-gray-100 flex items-center justify-center text-gray-600 active:bg-gray-200">
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                    </svg>
                  </button>
                  <span className="text-xs font-medium text-gray-700 min-w-[80px] text-center">
                    {periodLabel(periodMode, periodOffset, firstDayOfWeek)}
                  </span>
                  <button onClick={() => setPeriodOffset((o) => Math.min(0, o + 1))}
                    disabled={periodOffset === 0}
                    className="h-7 w-7 rounded-full bg-gray-100 flex items-center justify-center text-gray-600 active:bg-gray-200 disabled:opacity-30">
                    <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                    </svg>
                  </button>
                </div>
              </div>
              )}

              {/* Member chips */}
              <div className="flex gap-2 overflow-x-auto scrollbar-hide pb-1">
                <MemberChip member={{ id: 'all', name: 'הכל', avatarColor: '#0AB5B5' }}
                  selected={selectedMember === null} onClick={() => handleSelectMember(null)} />
                {members.map((m) => (
                  <MemberChip key={m.id} member={m} selected={selectedMember === m.id}
                    onClick={() => handleSelectMember(m.id)} />
                ))}
              </div>

              {/* Category chips */}
              {visibleCategories.length > 0 && tab === 'categories' && (
                <div className="flex flex-wrap gap-1.5 mt-1.5">
                  {visibleCategories.map((cat) => (
                    <button key={cat.id} onClick={() => toggleCategory(cat.id)}
                      className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-all border ${
                        selectedCategoryIds.includes(cat.id) ? 'text-white border-transparent' : 'bg-white border-gray-200 text-gray-600'
                      }`}
                      style={selectedCategoryIds.includes(cat.id) ? { backgroundColor: cat.color } : {}}>
                      {cat.name}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-5 pb-24">

        {/* ── SUMMARY TAB ── */}
        {tab === 'summary' && summaryStats && (() => {
          const { curr, prev, delta, currExecutions, prevExecutions, perMember } = summaryStats
          return (
          <>
            {/* Metric toggle */}
            <div className="flex gap-1 p-0.5 bg-gray-100 rounded-xl">
              <button onClick={() => setMetric('completion')}
                className={`flex-1 py-2 rounded-lg text-xs font-medium transition-all ${
                  metric === 'completion' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'
                }`}>
                ✓ השלמת משימה
              </button>
              <button onClick={() => setMetric('execution')}
                className={`flex-1 py-2 rounded-lg text-xs font-medium transition-all ${
                  metric === 'execution' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'
                }`}>
                ◑ ביצוע (לפחות פעם)
              </button>
            </div>
            <p className="text-xs text-gray-400 -mt-3 text-center">
              {metric === 'completion' ? 'סופרים משימות שהגיעו ל-100% מהיעד' : 'סופרים משימות שבוצעו לפחות פעם אחת'}
            </p>

            {/* Overview cards */}
            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-2xl p-3 text-center bg-teal-50 text-teal-700">
                <p className="text-xl font-bold">{curr.completed}/{curr.total}</p>
                <p className="text-xs font-medium mt-0.5 opacity-80">משימות שהושלמו</p>
              </div>
              <div className="rounded-2xl p-3 text-center bg-purple-50 text-purple-700">
                <p className="text-xl font-bold">{currExecutions}</p>
                <p className="text-xs font-medium mt-0.5 opacity-80">ביצועים</p>
              </div>
              <div className={`rounded-2xl p-3 text-center ${delta >= 0 ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
                <p className="text-xl font-bold flex items-center justify-center gap-0.5">
                  {delta > 0 ? '↑' : delta < 0 ? '↓' : '→'}
                  {Math.abs(delta)}
                </p>
                <p className="text-xs font-medium mt-0.5 opacity-80">משימות לעומת קודם</p>
              </div>
            </div>

            {/* Comparison bars: this vs last — absolute counts, not percentages */}
            {curr.total > 0 && (
              <section>
                <h2 className="text-sm font-semibold text-gray-500 mb-2">השוואה לתקופה קודמת</h2>
                <ResponsiveContainer width="100%" height={170}>
                  <ComposedChart
                    data={[
                      { name: 'קודם', משימות: prev.completed, ביצועים: prevExecutions },
                      { name: 'נוכחי', משימות: curr.completed, ביצועים: currExecutions },
                    ]}
                    margin={{ top: 0, right: 0, bottom: 0, left: -20 }}>
                    <XAxis dataKey="name" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 10 }} allowDecimals={false} />
                    <Tooltip />
                    <Legend wrapperStyle={{ fontSize: 11 }} />
                    <Bar dataKey="משימות" fill="#0AB5B5" radius={[6, 6, 0, 0]} />
                    <Bar dataKey="ביצועים" fill="#8B5CF6" radius={[6, 6, 0, 0]} />
                  </ComposedChart>
                </ResponsiveContainer>
              </section>
            )}

            {/* Per member */}
            {perMember.length > 0 && (
              <section>
                <h2 className="text-sm font-semibold text-gray-500 mb-3">לפי חבר משפחה</h2>
                <div className="space-y-3">
                  {perMember.map(({ member, tasks: t, curr: done, prev: prevDone }) => {
                    // Bar width stays proportional; the delta badge is an absolute count
                    const pct = t > 0 ? Math.round(done / t * 100) : 0
                    const d = done - prevDone
                    return (
                      <div key={member.id} className="flex items-center gap-3">
                        <span className="h-8 w-8 rounded-full text-white text-sm font-bold flex items-center justify-center shrink-0 overflow-hidden"
                          style={member.avatarUrl ? undefined : { backgroundColor: member.avatarColor }}>
                          {member.avatarUrl ? <img src={member.avatarUrl} alt={member.name} className="h-full w-full object-cover" /> : member.name?.[0]}
                        </span>
                        <div className="flex-1">
                          <div className="flex justify-between text-sm mb-1">
                            <span className="font-medium text-gray-800">{member.name}</span>
                            <span className="text-gray-500 flex items-center gap-1">
                              {done}/{t}
                              {d !== 0 && (
                                <span className={`text-xs font-medium ${d > 0 ? 'text-green-600' : 'text-red-500'}`}>
                                  {d > 0 ? `+${d}` : `${d}`}
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                            <div className="h-full rounded-full transition-all"
                              style={{ width: `${pct}%`, background: 'linear-gradient(90deg, #0AB5B5, #06B6D4)' }} />
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {curr.total === 0 && (
              <p className="text-center text-sm text-gray-400 py-8">אין משימות לתצוגה</p>
            )}
          </>
          )
        })()}

        {/* ── CONSISTENCY TAB ── */}
        {tab === 'consistency' && (
          <>
            {/* Streaks per member */}
            <section>
              <h2 className="text-sm font-semibold text-gray-500 mb-3">Streak — עקביות ברצף</h2>
              <div className="space-y-3">
                {(selectedMember ? members.filter((m) => m.id === selectedMember) : members).map((m) => {
                  const streak = computeStreak(m.id)
                  return (
                    <div key={m.id} className="rounded-2xl bg-white border border-gray-100 p-3 flex items-center gap-3">
                      <span className="h-9 w-9 rounded-full text-white text-sm font-bold flex items-center justify-center shrink-0 overflow-hidden"
                        style={m.avatarUrl ? undefined : { backgroundColor: m.avatarColor }}>
                        {m.avatarUrl ? <img src={m.avatarUrl} alt={m.name} className="h-full w-full object-cover" /> : m.name?.[0]}
                      </span>
                      <div className="flex-1">
                        <p className="font-medium text-gray-800 text-sm">{m.name}</p>
                        <p className="text-xs text-gray-500">
                          {streak > 0
                            ? `${streak} ${periodMode === 'day' ? 'ימים' : periodMode === 'week' ? 'שבועות' : 'חודשים'} ברצף`
                            : 'אין רצף פעיל'}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-2xl font-bold" style={{ color: streak > 0 ? '#0AB5B5' : '#D1D5DB' }}>{streak}</p>
                        <p className="text-xs text-gray-400">{streak > 0 ? '🔥' : ''}</p>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>

            {/* 28-day heatmap */}
            <section>
              <h2 className="text-sm font-semibold text-gray-500 mb-3">28 ימים אחרונים</h2>
              <div className="grid grid-cols-7 gap-1">
                {['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'].map((d) => (
                  <div key={d} className="text-center text-xs text-gray-400 pb-1">{d}</div>
                ))}
                {heatmapDays.map((day) => {
                  const count = heatmapCount(day)
                  const opacity = count === 0 ? 0 : count === 1 ? 0.3 : count === 2 ? 0.6 : 1
                  return (
                    <div key={day.toISOString()}
                      className="aspect-square rounded-md flex items-center justify-center"
                      style={{
                        backgroundColor: count === 0 ? '#F3F4F6' : `rgba(10, 181, 181, ${opacity})`,
                      }}
                      title={`${format(day, 'd/M', { locale: he })}: ${count} ביצועים`}
                    />
                  )
                })}
              </div>
              <div className="flex items-center gap-2 mt-2 justify-end">
                <span className="text-xs text-gray-400">פחות</span>
                {[0, 0.3, 0.6, 1].map((o, i) => (
                  <div key={i} className="h-3 w-3 rounded-sm"
                    style={{ backgroundColor: o === 0 ? '#F3F4F6' : `rgba(10, 181, 181, ${o})` }} />
                ))}
                <span className="text-xs text-gray-400">יותר</span>
              </div>
            </section>
          </>
        )}

        {/* ── CATEGORIES TAB ── */}
        {tab === 'categories' && (
          <>
            {categoryStats.length === 0 ? (
              <p className="text-center text-sm text-gray-400 py-8">אין נתונים לתקופה זו</p>
            ) : (
              <section>
                <h2 className="text-sm font-semibold text-gray-500 mb-3">פעילות לפי קטגוריה</h2>
                <div className="space-y-3">
                  {categoryStats.map(({ cat, completions, minutes }) => {
                    const maxVal = categoryStats[0].total
                    const width = maxVal > 0 ? ((completions + minutes) / maxVal) * 100 : 0
                    return (
                      <div key={cat.id} className="space-y-1">
                        <div className="flex justify-between text-sm">
                          <span className="flex items-center gap-1.5">
                            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: cat.color }} />
                            <span className="font-medium text-gray-700">{cat.name}</span>
                          </span>
                          <span className="text-gray-500 text-xs">
                            {completions > 0 && `${completions} ביצועים`}
                            {completions > 0 && minutes > 0 && ' · '}
                            {minutes > 0 && `${minutes} דק'`}
                          </span>
                        </div>
                        <div className="h-2.5 bg-gray-100 rounded-full overflow-hidden">
                          <div className="h-full rounded-full transition-all"
                            style={{ width: `${width}%`, backgroundColor: cat.color }} />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>
            )}

            {/* Category trend over last periods */}
            {categoryStats.length > 0 && (
              <section>
                <h2 className="text-sm font-semibold text-gray-500 mb-3">טרנד — 4 תקופות אחרונות</h2>
                <ResponsiveContainer width="100%" height={180}>
                  <ComposedChart
                    data={categoryTrend}
                    margin={{ top: 0, right: 0, bottom: 0, left: -20 }}>
                    <XAxis dataKey="label" tick={{ fontSize: 9 }} />
                    <YAxis tick={{ fontSize: 10 }} />
                    <Tooltip />
                    {categoryStats.slice(0, 4).map(({ cat }) => (
                      <Bar key={cat.id} dataKey={cat.name} fill={cat.color} radius={[3, 3, 0, 0]} stackId="a" />
                    ))}
                  </ComposedChart>
                </ResponsiveContainer>
              </section>
            )}
          </>
        )}

        {/* ── WEEKDAY TAB ── */}
        {tab === 'weekday' && (
          <>
            <p className="text-xs text-gray-400 text-center">
              מבוסס על {HISTORY_DAYS} הימים האחרונים
            </p>

            {/* Which weekday is strongest overall */}
            <section>
              <h2 className="text-sm font-semibold text-gray-500 mb-2">ממוצע ביצועים לפי יום בשבוע</h2>
              <ResponsiveContainer width="100%" height={160}>
                <ComposedChart data={weekdayAverages} margin={{ top: 0, right: 0, bottom: 0, left: -20 }}>
                  <XAxis dataKey="short" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 10 }} />
                  <Tooltip
                    labelFormatter={(v: any) => DOW_LONG[DOW_SHORT.indexOf(String(v))] ?? v}
                    formatter={(v: any) => [v, 'ממוצע ביצועים']}
                  />
                  <Bar dataKey="avg" radius={[6, 6, 0, 0]} fill="#8B5CF6" />
                </ComposedChart>
              </ResponsiveContainer>
            </section>

            {/* Pick a weekday and see it across recent weeks */}
            <section>
              <h2 className="text-sm font-semibold text-gray-500 mb-2">השוואת יום מול אותו יום</h2>
              <div className="flex gap-1 mb-3">
                {DOW_SHORT.map((s, dow) => (
                  <button key={dow} onClick={() => setSelectedDow(dow)}
                    className="flex-1 py-2 rounded-xl text-sm font-bold transition-all"
                    style={selectedDow === dow
                      ? { background: 'linear-gradient(135deg,#0AB5B5,#06B6D4)', color: 'white' }
                      : { backgroundColor: '#F3F4F6', color: '#6B7280' }}>
                    {s}
                  </button>
                ))}
              </div>

              {dowSeries.length === 0 ? (
                <p className="text-center text-sm text-gray-400 py-8">אין נתונים לימי {DOW_LONG[selectedDow]}</p>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-3 mb-3">
                    <div className="rounded-2xl p-3 text-center bg-teal-50 text-teal-700">
                      <p className="text-xl font-bold">{dowStats.latest}</p>
                      <p className="text-xs font-medium mt-0.5 opacity-80">אחרון</p>
                    </div>
                    <div className="rounded-2xl p-3 text-center bg-gray-100 text-gray-700">
                      <p className="text-xl font-bold">{dowStats.avg}</p>
                      <p className="text-xs font-medium mt-0.5 opacity-80">ממוצע</p>
                    </div>
                    <div className={`rounded-2xl p-3 text-center ${dowStats.vsAvg >= 0 ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>
                      <p className="text-xl font-bold">
                        {dowStats.vsAvg > 0 ? '↑' : dowStats.vsAvg < 0 ? '↓' : '→'}{Math.abs(dowStats.vsAvg)}
                      </p>
                      <p className="text-xs font-medium mt-0.5 opacity-80">מול הממוצע</p>
                    </div>
                  </div>

                  <ResponsiveContainer width="100%" height={180}>
                    <ComposedChart data={dowSeries} margin={{ top: 0, right: 0, bottom: 0, left: -20 }}>
                      <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} allowDecimals={false} />
                      <Tooltip labelFormatter={(v: any) => `יום ${DOW_LONG[selectedDow]}, ${v}`} />
                      <Bar dataKey="ביצועים" fill="#0AB5B5" radius={[6, 6, 0, 0]} />
                      <Line type="monotone" dataKey={() => dowStats.avg} stroke="#F59E0B"
                        strokeDasharray="4 2" dot={false} name="ממוצע" />
                    </ComposedChart>
                  </ResponsiveContainer>
                  <p className="text-[11px] text-gray-400 text-center mt-1">
                    {DOW_OCCURRENCES} ימי {DOW_LONG[selectedDow]} האחרונים
                  </p>
                </>
              )}
            </section>

            {/* Free-form: any two dates */}
            <section>
              <h2 className="text-sm font-semibold text-gray-500 mb-2">השוואה בין שני תאריכים</h2>
              <div className="flex gap-2 mb-3">
                <div className="flex-1">
                  <label className="text-xs text-gray-400 mb-1 block">תאריך א׳</label>
                  <input type="date" value={compareA} onChange={(e) => setCompareA(e.target.value)}
                    className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-teal-500" />
                </div>
                <div className="flex-1">
                  <label className="text-xs text-gray-400 mb-1 block">תאריך ב׳</label>
                  <input type="date" value={compareB} onChange={(e) => setCompareB(e.target.value)}
                    className="w-full rounded-xl border border-gray-200 px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-teal-500" />
                </div>
              </div>

              {compareResult && (
                <>
                  <ResponsiveContainer width="100%" height={150}>
                    <ComposedChart
                      data={[
                        { name: compareResult.b.label, ביצועים: compareResult.b.count },
                        { name: compareResult.a.label, ביצועים: compareResult.a.count },
                      ]}
                      margin={{ top: 0, right: 0, bottom: 0, left: -20 }}>
                      <XAxis dataKey="name" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} allowDecimals={false} />
                      <Tooltip />
                      <Bar dataKey="ביצועים" fill="#6366F1" radius={[6, 6, 0, 0]} />
                    </ComposedChart>
                  </ResponsiveContainer>
                  <p className="text-sm text-center text-gray-600 mt-2">
                    {compareResult.delta === 0
                      ? 'אותו מספר ביצועים בשני התאריכים'
                      : `הפרש של ${Math.abs(compareResult.delta)} ביצועים ${compareResult.delta > 0 ? 'לטובת' : 'לרעת'} ${compareResult.a.label}`}
                  </p>
                  {!compareResult.sameWeekday && (
                    <p className="text-[11px] text-amber-600 text-center mt-1">
                      שימי לב — אלה ימים שונים בשבוע, ההשוואה עשויה להטעות
                    </p>
                  )}
                </>
              )}
            </section>
          </>
        )}

        {/* ── TASK TAB ── */}
        {tab === 'task' && (
          <>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1.5">בחר משימה</label>
              <select value={selectedTask} onChange={(e) => setSelectedTask(e.target.value)}
                className="w-full rounded-xl border border-gray-200 px-4 py-3 text-sm bg-white outline-none focus:ring-2 focus:ring-teal-500">
                <option value="">-- בחר משימה --</option>
                {tasks.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
              </select>
            </div>

            <div className="flex gap-2">
              {[{ value: '7d', label: '7 ימים' }, { value: '30d', label: '30 ימים' }, { value: '3m', label: '3 חודשים' }].map(({ value, label }) => (
                <button key={value} onClick={() => setRange(value as Range)}
                  className={`flex-1 py-2 rounded-xl text-xs font-medium border transition-all ${
                    range === value ? 'bg-teal-600 border-teal-600 text-white' : 'border-gray-200 text-gray-600'
                  }`}>
                  {label}
                </button>
              ))}
            </div>

            {selectedTaskData && taskLogs.length > 0 && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  {selectedTaskData.taskType === 'duration' ? (
                    <>
                      <div className="rounded-2xl p-3 text-center bg-teal-50 text-teal-700">
                        <p className="text-xl font-bold">{taskLogs.reduce((s, l) => s + (l.durationMinutes ?? 0), 0)}</p>
                        <p className="text-xs font-medium mt-0.5 opacity-80">סה״כ דקות</p>
                      </div>
                      <div className="rounded-2xl p-3 text-center bg-purple-50 text-purple-700">
                        <p className="text-xl font-bold">{Math.round(taskLogs.reduce((s, l) => s + (l.durationMinutes ?? 0), 0) / (range === '7d' ? 7 : range === '30d' ? 30 : 90))}</p>
                        <p className="text-xs font-medium mt-0.5 opacity-80">ממוצע ליום</p>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="rounded-2xl p-3 text-center bg-teal-50 text-teal-700">
                        <p className="text-xl font-bold">{taskLogs.filter((l) => l.completed).length}</p>
                        <p className="text-xs font-medium mt-0.5 opacity-80">סה״כ ביצועים</p>
                      </div>
                      <div className="rounded-2xl p-3 text-center bg-amber-50 text-amber-700">
                        <p className="text-xl font-bold">{taskLogs.filter((l) => !l.completed).length}</p>
                        <p className="text-xs font-medium mt-0.5 opacity-80">לא בוצע</p>
                      </div>
                    </>
                  )}
                </div>

                <ResponsiveContainer width="100%" height={200}>
                  <ComposedChart data={taskChartData} margin={{ top: 0, right: 0, bottom: 0, left: -20 }}>
                    <XAxis dataKey="date" tick={{ fontSize: 9 }} interval="preserveStartEnd" />
                    <YAxis tick={{ fontSize: 10 }} />
                    <Tooltip />
                    <Bar dataKey="value" name={selectedTaskData.taskType === 'duration' ? 'דקות' : 'ביצועים'} fill="#0AB5B5" radius={[3, 3, 0, 0]} />
                    <Line type="monotone" dataKey="target" stroke="#f59e0b" strokeDasharray="4 2" dot={false} name="יעד" />
                  </ComposedChart>
                </ResponsiveContainer>

                <section>
                  <h2 className="text-sm font-semibold text-gray-500 mb-3">רשומות</h2>
                  <div className="space-y-2">
                    {taskLogs.slice(0, 20).map((log) => (
                      <div key={log.id} className="flex items-start gap-3 rounded-xl bg-gray-50 p-3">
                        <span className={`mt-0.5 h-4 w-4 rounded-full shrink-0 ${log.completed || (log.durationMinutes ?? 0) > 0 ? 'bg-teal-500' : 'bg-gray-300'}`} />
                        <div>
                          <p className="text-sm font-medium text-gray-700">
                            {log.durationMinutes ? `${log.durationMinutes} דקות` : log.completed ? 'בוצע' : 'לא בוצע'}
                          </p>
                          <p className="text-xs text-gray-400">
                            {format(parseISO(log.loggedAt), 'dd/MM/yyyy HH:mm', { locale: he })}
                          </p>
                          {log.notes && <p className="text-xs text-gray-500 mt-0.5">{log.notes}</p>}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              </>
            )}

            {selectedTask && taskLogs.length === 0 && (
              <p className="text-center text-sm text-gray-400 py-8">אין נתונים לתקופה זו</p>
            )}
          </>
        )}
      </div>
    </div>
  )
}
