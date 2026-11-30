-- Checklist hebdomadaire des coachs (docs/COACH_TASKS.md).
--
-- Un admin du club crée des tâches pour UN coach (assignee_licencie_id) ou pour
-- TOUS les coachs (assignee_licencie_id null : licenciés cochés « Coach »,
-- y compris ceux ajoutés plus tard). Chaque coach coche ses tâches semaine par
-- semaine (lundi → dimanche, fuseau du club). Accès uniquement par l'API.

create table public.coach_tasks (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  notes text check (notes is null or char_length(notes) <= 1000),
  -- null = tous les coachs du club.
  assignee_licencie_id uuid references public.licencies (id) on delete cascade,
  -- once : reste dans la liste jusqu'à ce qu'elle soit cochée ; weekly ; biweekly (une semaine sur deux depuis start_week) ;
  -- monthly : la semaine dont le lundi tombe entre le 1er et le 7 du mois.
  recurrence text not null check (recurrence in ('once', 'weekly', 'biweekly', 'monthly')),
  -- Lundi de la première semaine concernée.
  start_week date not null check (extract(isodow from start_week) = 1),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index coach_tasks_club on public.coach_tasks (club_id);
alter table public.coach_tasks enable row level security;
revoke all on public.coach_tasks from anon, authenticated;

create table public.coach_task_completions (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs (id) on delete cascade,
  task_id uuid not null references public.coach_tasks (id) on delete cascade,
  licencie_id uuid not null references public.licencies (id) on delete cascade,
  week_start date not null check (extract(isodow from week_start) = 1),
  done_at timestamptz not null default now(),
  unique (task_id, licencie_id, week_start)
);
create index coach_task_completions_club_week on public.coach_task_completions (club_id, week_start);
create index coach_task_completions_licencie on public.coach_task_completions (licencie_id);
alter table public.coach_task_completions enable row level security;
revoke all on public.coach_task_completions from anon, authenticated;
