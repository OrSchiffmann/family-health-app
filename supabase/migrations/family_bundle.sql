-- ─── FAMILY BUNDLE ───────────────────────────────────────────────────────────
-- Each call from the app to Supabase costs ~0.3–0.4s on its own, and the
-- home screen made ~8 of them (4 of them one after another, paging through
-- a month of individual log rows). This returns everything the home and
-- statistics screens need in ONE call:
--   family settings, active members, tasks (with category, subcategory,
--   cadence versions, tags, attachments — the same shape the app read before),
--   and the logs since a given time, already counted per task × member ×
--   recorded day × performed day.
--
-- Runs as the calling user (security invoker), so row-level security applies
-- exactly as for the app's direct queries. Safe to re-run.

create or replace function get_family_bundle(
  p_family_id uuid,
  p_log_since timestamptz,
  p_archived boolean default false
)
returns json
language sql stable security invoker
set search_path = public
as $$
  with t as (
    select * from tasks where family_id = p_family_id and is_archived = p_archived
  ),
  day_counts as (
    select
      l.task_id,
      l.member_id,
      (l.logged_at at time zone 'Asia/Jerusalem')::date as logged_day,
      (coalesce(l.execution_time, l.logged_at) at time zone 'Asia/Jerusalem')::date as exec_day,
      count(*) as total,
      count(*) filter (where l.completed) as completed,
      count(*) filter (where l.completed or coalesce(l.duration_minutes, 0) > 0) as heat,
      count(*) filter (where l.completed or coalesce(l.duration_minutes, 0) > 0
                                       or coalesce(l.duration_seconds, 0) > 0) as done,
      coalesce(sum(l.duration_minutes), 0) as minutes_sum,
      -- Minutes as the progress bar counts them: seconds when recorded
      -- (timer), otherwise the typed minutes
      coalesce(sum(case when l.duration_seconds is not null then l.duration_seconds / 60.0
                        else coalesce(l.duration_minutes, 0) end), 0) as progress_minutes
    from log_entries l
    where l.task_id in (select id from t) and l.logged_at >= p_log_since
    group by 1, 2, 3, 4
  )
  select json_build_object(
    'family', (select to_jsonb(f) from families f where f.id = p_family_id),
    'members', coalesce((
      select json_agg(to_jsonb(m)) from members m
      where m.family_id = p_family_id and m.is_archived = false
    ), '[]'::json),
    'tasks', coalesce((
      select json_agg(to_jsonb(t) || jsonb_build_object(
        'categories', (select to_jsonb(c) from categories c where c.id = t.category_id),
        'subcategories', (select to_jsonb(s) from subcategories s where s.id = t.subcategory_id),
        'cadence_versions', coalesce((select jsonb_agg(to_jsonb(v)) from cadence_versions v where v.task_id = t.id), '[]'::jsonb),
        'tags', coalesce((select jsonb_agg(to_jsonb(g)) from task_tags tt join tags g on g.id = tt.tag_id where tt.task_id = t.id), '[]'::jsonb),
        'attachments', coalesce((select jsonb_agg(to_jsonb(a)) from attachments a where a.task_id = t.id), '[]'::jsonb)
      ))
      from t
    ), '[]'::json),
    'log_days', coalesce((
      select json_agg(json_build_array(
        task_id, member_id, logged_day, exec_day,
        total, completed, heat, done, minutes_sum, progress_minutes))
      from day_counts
    ), '[]'::json)
  )
$$;

grant execute on function get_family_bundle(uuid, timestamptz, boolean) to authenticated;
