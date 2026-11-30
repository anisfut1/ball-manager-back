-- Journal de la checklist des coachs (docs/COACH_TASKS.md) : chaque coche et
-- chaque décoche, avec le jour et l'heure, visible par les admins du club
-- (« coche, décoche, recoche » : une ligne par changement d'état).

create table public.coach_task_events (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs (id) on delete cascade,
  task_id uuid not null references public.coach_tasks (id) on delete cascade,
  licencie_id uuid not null references public.licencies (id) on delete cascade,
  -- Lundi de la semaine cochée / décochée.
  week_start date not null,
  action text not null check (action in ('checked', 'unchecked')),
  at timestamptz not null default now()
);
create index coach_task_events_club_at on public.coach_task_events (club_id, at desc);
create index coach_task_events_task on public.coach_task_events (task_id);
create index coach_task_events_licencie on public.coach_task_events (licencie_id);
alter table public.coach_task_events enable row level security;
revoke all on public.coach_task_events from anon, authenticated;
