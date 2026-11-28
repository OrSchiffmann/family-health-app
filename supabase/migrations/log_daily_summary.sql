-- ─── DAILY LOG SUMMARY ───────────────────────────────────────────────────────
-- Screens that read long history (statistics: 90 days, achievements: all
-- time) don't need every individual execution — only per-day counts. Every
-- night at midnight (Israel time) this rebuilds a per-day summary of all logs
-- recorded before the last 72 hours. Those screens read the summary for older
-- days and the raw log_entries only for the recent window.
--
-- Nothing is deleted: log_entries keeps every row (notes, exact times, photos,
-- tags), and the task view and therapist report keep reading it directly.
--
-- Requires the pg_cron extension (Supabase: Database → Extensions → pg_cron).
-- Safe to re-run.

begin;

-- Families the current user belongs to (same definition as rls_performance.sql)
create or replace function my_family_ids()
returns setof uuid
language sql stable security definer
set search_path = public
as $$
  select f.id from families f where is_family_member(f.id)
$$;

-- When each log row was written. Logs written after the last rebuild are
-- never in the summary, whatever their logged_at, so the app reads them raw.
-- Existing rows stay NULL (= written long ago): giving them the migration's
-- time would make every old row look freshly written. Adding a nullable
-- column with no default also doesn't rewrite the table.
alter table log_entries add column if not exists inserted_at timestamptz;
alter table log_entries alter column inserted_at set default now();
create index if not exists log_entries_task_id_inserted_at_idx on log_entries (task_id, inserted_at);

-- One row per task × member × day the log was recorded × day it was performed.
-- The counts are what the statistics and achievements screens aggregate.
create table if not exists log_daily_summary (
  task_id         uuid not null references tasks(id) on delete cascade,
  member_id       uuid not null references members(id) on delete cascade,
  logged_day      date not null,   -- Israel calendar day of logged_at
  exec_day        date not null,   -- Israel calendar day of coalesce(execution_time, logged_at)
  total_count     integer not null,  -- every log
  completed_count integer not null,  -- completed = true
  heat_count      integer not null,  -- completed, or duration_minutes > 0
  done_count      integer not null,  -- completed, or any duration recorded
  minutes_sum     integer not null,  -- sum of duration_minutes
  primary key (task_id, member_id, logged_day, exec_day)
);

-- When the summary was last rebuilt, and which logs it covers: those with
-- logged_at < cutoff that existed at rebuilt_at.
create table if not exists log_summary_state (
  id         integer primary key default 1 check (id = 1),
  cutoff     timestamptz not null,
  rebuilt_at timestamptz not null
);

alter table log_daily_summary enable row level security;
alter table log_summary_state enable row level security;

drop policy if exists "log_daily_summary_select" on log_daily_summary;
create policy "log_daily_summary_select" on log_daily_summary for select
  using (task_id in (select t.id from tasks t where t.family_id in (select my_family_ids())));

drop policy if exists "log_summary_state_select" on log_summary_state;
create policy "log_summary_state_select" on log_summary_state for select
  using (auth.uid() is not null);

grant select on log_daily_summary, log_summary_state to authenticated;

-- Rebuilds the whole summary in one transaction, so readers always see either
-- the previous version or the new one, never a half-built table.
create or replace function rebuild_log_daily_summary()
returns void
language plpgsql security definer
set search_path = public
as $$
declare
  -- Midnight (Israel) three days ago: everything logged before it is summarised
  v_cutoff timestamptz :=
    (date_trunc('day', now() at time zone 'Asia/Jerusalem') - interval '3 days')
      at time zone 'Asia/Jerusalem';
  -- Rows inserted after this instant are read raw by the app. Taken before
  -- reading, so a row committed during the rebuild is read raw rather than
  -- missed (at worst a row is counted in both for one night, never neither).
  v_rebuilt_at timestamptz := clock_timestamp();
begin
  delete from log_daily_summary where true;

  insert into log_daily_summary
    (task_id, member_id, logged_day, exec_day,
     total_count, completed_count, heat_count, done_count, minutes_sum)
  select
    task_id,
    member_id,
    (logged_at at time zone 'Asia/Jerusalem')::date,
    (coalesce(execution_time, logged_at) at time zone 'Asia/Jerusalem')::date,
    count(*),
    count(*) filter (where completed),
    count(*) filter (where completed or coalesce(duration_minutes, 0) > 0),
    count(*) filter (where completed or coalesce(duration_minutes, 0) > 0
                                     or coalesce(duration_seconds, 0) > 0),
    coalesce(sum(duration_minutes), 0)
  from log_entries
  where logged_at < v_cutoff and (inserted_at is null or inserted_at < v_rebuilt_at)
  group by 1, 2, 3, 4;

  insert into log_summary_state (id, cutoff, rebuilt_at)
  values (1, v_cutoff, v_rebuilt_at)
  on conflict (id) do update set cutoff = excluded.cutoff, rebuilt_at = excluded.rebuilt_at;
end;
$$;

-- Only the nightly job runs the rebuild
revoke execute on function rebuild_log_daily_summary() from public;
revoke execute on function rebuild_log_daily_summary() from anon, authenticated;

-- What the app calls: the summary rows for the given tasks (optionally from a
-- given day) together with the cutoff they were built with, read in a single
-- statement so the two always match.
create or replace function get_log_summary(p_task_ids uuid[], p_since date default null)
returns json
language sql stable security invoker
set search_path = public
as $$
  select json_build_object(
    'cutoff', (select cutoff from log_summary_state where id = 1),
    'rebuilt_at', (select rebuilt_at from log_summary_state where id = 1),
    'rows', coalesce((
      select json_agg(json_build_array(
        s.task_id, s.member_id, s.logged_day, s.exec_day,
        s.total_count, s.completed_count, s.heat_count, s.done_count, s.minutes_sum))
      from log_daily_summary s
      where s.task_id = any(p_task_ids)
        and (p_since is null or s.logged_day >= p_since)
    ), '[]'::json)
  )
$$;

grant execute on function get_log_summary(uuid[], date) to authenticated;

commit;

-- ─── NIGHTLY SCHEDULE ────────────────────────────────────────────────────────
-- pg_cron runs in UTC. 21:00 UTC is midnight in Israel summer time and 22:00
-- UTC is midnight in winter; running at both is harmless (the rebuild is
-- idempotent and only moves forward at Israel midnight).
create extension if not exists pg_cron;
select cron.schedule('rebuild-log-daily-summary', '0 21,22 * * *', 'select public.rebuild_log_daily_summary()');

-- Build it once now, so the app can use it right away
select rebuild_log_daily_summary();
