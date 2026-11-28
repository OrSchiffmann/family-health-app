import { subDays } from 'date-fns'
import type { Member, Category, TaskWithDetails, LogEntry, Tag } from '@/types'
import type { FamilyContext } from '@/lib/familyContext'
import { fetchFamilyBundle } from '@/lib/bundle'
import { fetchLogsWithSummary } from '@/lib/logs'

/**
 * Loaders for the main screens: each one fetches what its screen shows and
 * builds the snapshot the screen renders from. The screens call them for
 * their own refresh, and the background preloader (see preload.ts) calls
 * them after the home screen has loaded, so the first visit to each screen
 * renders from the cache instead of waiting on Supabase.
 */

// ── Shared mapping ───────────────────────────────────────────────────────

export function mapMember(m: any): Member {
  return {
    id: m.id, familyId: m.family_id, name: m.name,
    avatarColor: m.avatar_color, avatarUrl: m.avatar_url ?? null,
    isArchived: m.is_archived, createdAt: m.created_at, celebrationMode: m.celebration_mode ?? false,
  }
}

/** Local-calendar day key — equivalent to date-fns isSameDay */
export function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

// ── Statistics ───────────────────────────────────────────────────────────

/** Matches the 90-day window allLogs is fetched with */
export const HISTORY_DAYS = 90

/** A log with its timestamps parsed once up front. Parsing ISO strings inside
 *  every filter was the bulk of the statistics page's work — tens of
 *  thousands of `new Date()` calls per render on a phone. */
export type TimedLog = LogEntry & {
  /** loggedAt, epoch ms */
  at: number
  /** Local calendar day of loggedAt */
  loggedDay: string
  /** Local calendar day the task was actually performed */
  execDay: string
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

export interface StatsSnapshot {
  members: Member[]
  categories: Category[]
  tasks: TaskWithDetails[]
  allLogs: TimedLog[]
  firstDayOfWeek: 0 | 1 | 6
}
export const STATS_CACHE_KEY = 'statistics'
/** Memory only: 90 days of logs isn't worth localStorage space */
export const STATS_PERSIST = false

/** Columns the statistics view reads — notes and other fields are only needed
 *  on the task tab, which runs its own query */
const LOG_COLUMNS = 'id, task_id, member_id, logged_at, execution_time, completed, duration_minutes, duration_seconds'

export async function loadStatisticsSnapshot(supabase: any, ctx: FamilyContext): Promise<StatsSnapshot> {
  const familyId = ctx.familyId
  const since = subDays(new Date(), HISTORY_DAYS).toISOString()
  // One call: family, members, tasks and 90 days of logs as per-day counts
  const bundle = await fetchFamilyBundle(supabase, familyId, since)
  const [{ data: familyData }, { data: membersData }, { data: tasksData }] = bundle
    ? [{ data: bundle.family }, { data: bundle.members }, { data: bundle.tasks }]
    : await Promise.all([
      supabase.from('families').select('first_day_of_week').eq('id', familyId).single(),
      supabase.from('members').select('*').eq('family_id', familyId).eq('is_archived', false),
      supabase.from('tasks').select('*, categories(*), subcategories(*), cadence_versions(*), tags(*), attachments(*)')
        .eq('family_id', familyId).eq('is_archived', false),
    ])

  const d = familyData?.first_day_of_week
  const fdow: 0 | 1 | 6 = !d ? 0 : d === 'sunday' ? 0 : d === 'monday' ? 1 : 6

  const members: Member[] = (membersData ?? []).map(mapMember)

  const categories: Category[] = []
  const tasks: TaskWithDetails[] = (tasksData ?? []).map((t: any) => {
    if (t.categories && !categories.find((c: Category) => c.id === t.categories.id)) {
      categories.push({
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

  // Days before the nightly summary cutoff come as per-day counts; only
  // the last ~72 hours are read row by row
  const logs = bundle
    ? bundle.logs
    : await fetchLogsWithSummary(supabase, tasks.map((t) => t.id), { since, columns: LOG_COLUMNS })

  return { members, categories, tasks, allLogs: logs.map(toTimedLog), firstDayOfWeek: fdow }
}

// ── Settings ─────────────────────────────────────────────────────────────

export interface SettingsSnapshot {
  familyId: string
  /** Raw families row */
  family: any
  currentUser: { id: string; displayName: string; avatarUrl: string | null } | null
  /** All members, archived included */
  members: Member[]
  /** All family_users rows, approved and pending */
  users: any[]
  tags: Tag[]
  categories: any[]
}
export const SETTINGS_CACHE_KEY = 'settings'
export const SETTINGS_PERSIST = true

export async function loadSettingsSnapshot(supabase: any, ctx: FamilyContext): Promise<SettingsSnapshot> {
  const fid = ctx.familyId
  // Family id is remembered, so every query goes out at once
  const [
    { data: familyRow }, { data: profile },
    { data: membersData }, { data: usersData }, { data: tagsData }, { data: catsData },
  ] = await Promise.all([
    supabase.from('families').select('*').eq('id', fid).single(),
    supabase.from('user_profiles').select('id, display_name, avatar_url').eq('id', ctx.userId).single(),
    supabase.from('members').select('*').eq('family_id', fid),
    supabase.from('family_users').select('*, user_profiles(display_name, avatar_url)').eq('family_id', fid),
    supabase.from('tags').select('*').eq('family_id', fid),
    // Categories of this family's members, without waiting for the member ids
    supabase.from('categories').select('*, members!inner(family_id)').eq('members.family_id', fid),
  ])

  const members: Member[] = (membersData ?? []).map(mapMember)
  return {
    familyId: fid,
    family: familyRow ?? null,
    currentUser: profile
      ? { id: profile.id, displayName: profile.display_name, avatarUrl: profile.avatar_url }
      : null,
    members,
    users: (usersData ?? []).map((u: any) => ({
      ...u,
      displayName: u.user_profiles?.display_name ?? u.user_id,
      email: '',
      joinedAt: u.joined_at,
    })),
    tags: tagsData ?? [],
    // Drop the join column so rows look exactly as before
    categories: members.length > 0
      ? (catsData ?? []).map((c: any) => { const row = { ...c }; delete row.members; return row })
      : [],
  }
}

// ── Questionnaire ────────────────────────────────────────────────────────

export interface QuestionnaireSnapshot {
  familyId: string
  userId: string
  /** Active members */
  members: Member[]
}
export const QUESTIONNAIRE_CACHE_KEY = 'questionnaire'
export const QUESTIONNAIRE_PERSIST = true

export async function loadQuestionnaireSnapshot(supabase: any, ctx: FamilyContext): Promise<QuestionnaireSnapshot> {
  const { data: membersData } = await supabase
    .from('members').select('*').eq('family_id', ctx.familyId).eq('is_archived', false)
  return { familyId: ctx.familyId, userId: ctx.userId, members: (membersData ?? []).map(mapMember) }
}
