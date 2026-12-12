-- Sondages du club et historique des relances.
--
-- Tables : `club_polls`, `club_poll_options`, `club_poll_recipients`,
-- `club_poll_responses`, `response_reminders` (historique commun de toutes les relances).
-- Fonction : `reachable_licencie_ids` (licenciés qui peuvent voir un sondage).
--
-- Compatible avec le code en place : aucune table ni route existante n'est
-- modifiée. À appliquer AVANT de déployer l'API qui lit ces tables.

-- 1. Sondages.
create table public.club_polls (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs (id) on delete cascade,
  -- club : sondage du club (web) ; team : sondage d'équipe (app).
  scope text not null default 'club' check (scope in ('club', 'team')),
  question text not null check (char_length(question) between 1 and 200),
  details text check (details is null or char_length(details) <= 1000),
  answer_type text not null check (answer_type in ('single', 'multiple', 'text')),
  audience_type text not null check (audience_type in ('all', 'categories', 'teams', 'staff')),
  -- Catégories visées (valeurs nommées) ; `audience_no_category` vise les licenciés sans catégorie.
  audience_categories text[] not null default '{}',
  audience_no_category boolean not null default false,
  audience_team_ids uuid[] not null default '{}',
  status text not null default 'draft' check (status in ('draft', 'sent', 'closed')),
  -- Qui voit les résultats agrégés : l'équipe de gestion seule, ou aussi les répondants (jamais de réponses nominatives).
  results_visibility text not null default 'staff' check (results_visibility in ('staff', 'respondents')),
  -- Relance automatique 48 h avant la clôture.
  auto_remind boolean not null default true,
  created_by uuid references auth.users (id) on delete set null,
  created_by_licencie_id uuid references public.licencies (id) on delete set null,
  -- Renseignés à l'envoi : effectifs figés avec les destinataires.
  targeted_count integer check (targeted_count is null or targeted_count >= 0),
  reachable_count integer check (reachable_count is null or reachable_count >= 0),
  sent_at timestamptz,
  closes_at timestamptz not null,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Un sondage d'équipe vise des équipes.
  check (scope = 'club' or audience_type = 'teams')
);
create index club_polls_club_created on public.club_polls (club_id, created_at desc);
create index club_polls_club_status on public.club_polls (club_id, status);

-- 2. Choix proposés (sondages à choix unique ou multiple).
create table public.club_poll_options (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.club_polls (id) on delete cascade,
  club_id uuid not null references public.clubs (id) on delete cascade,
  position integer not null check (position >= 0),
  label text not null check (char_length(label) between 1 and 120),
  unique (poll_id, position)
);
create index club_poll_options_club on public.club_poll_options (club_id);

-- 3. Destinataires figés à l'envoi.
create table public.club_poll_recipients (
  poll_id uuid not null references public.club_polls (id) on delete cascade,
  club_id uuid not null references public.clubs (id) on delete cascade,
  licencie_id uuid not null references public.licencies (id) on delete cascade,
  -- Catégorie au moment de l'envoi (null : sans catégorie).
  category text,
  team_id uuid references public.teams (id) on delete set null,
  -- Peut voir le sondage au moment de l'envoi.
  reachable boolean not null,
  created_at timestamptz not null default now(),
  primary key (poll_id, licencie_id)
);
create index club_poll_recipients_category on public.club_poll_recipients (poll_id, category);
create index club_poll_recipients_club on public.club_poll_recipients (club_id);
create index club_poll_recipients_licencie on public.club_poll_recipients (licencie_id);

-- 4. Réponses : une par destinataire.
create table public.club_poll_responses (
  poll_id uuid not null,
  licencie_id uuid not null,
  club_id uuid not null references public.clubs (id) on delete cascade,
  option_ids uuid[],
  text_answer text check (text_answer is null or char_length(text_answer) between 1 and 1000),
  answered_by_user_id uuid references auth.users (id) on delete set null,
  answered_via text not null check (answered_via in ('account', 'device')),
  answered_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (poll_id, licencie_id),
  foreign key (poll_id, licencie_id) references public.club_poll_recipients (poll_id, licencie_id) on delete cascade,
  -- Soit des choix, soit un texte.
  check ((option_ids is null) <> (text_answer is null))
);
create index club_poll_responses_club on public.club_poll_responses (club_id);

-- 5. Historique commun de toutes les relances (sondages, disponibilités,
-- convocations, entraînements). Nombre de destinataires : cardinality(licencie_ids).
create table public.response_reminders (
  id uuid primary key default gen_random_uuid(),
  club_id uuid not null references public.clubs (id) on delete cascade,
  subject_type text not null check (subject_type in ('club_poll', 'match_availability', 'match_convocation', 'training')),
  subject_id uuid not null,
  team_id uuid references public.teams (id) on delete set null,
  automatic boolean not null default false,
  sent_by_user_id uuid references auth.users (id) on delete set null,
  sent_by_licencie_id uuid references public.licencies (id) on delete set null,
  licencie_ids uuid[] not null default '{}',
  message text check (message is null or char_length(message) <= 300),
  created_at timestamptz not null default now(),
  check (automatic or sent_by_user_id is not null or sent_by_licencie_id is not null)
);
create index response_reminders_subject on public.response_reminders (club_id, subject_type, subject_id, created_at desc);

-- Droits : tout passe par l'API (service_role).
alter table public.club_polls enable row level security;
alter table public.club_poll_options enable row level security;
alter table public.club_poll_recipients enable row level security;
alter table public.club_poll_responses enable row level security;
alter table public.response_reminders enable row level security;

revoke all on public.club_polls from anon, authenticated;
revoke all on public.club_poll_options from anon, authenticated;
revoke all on public.club_poll_recipients from anon, authenticated;
revoke all on public.club_poll_responses from anon, authenticated;
revoke all on public.response_reminders from anon, authenticated;

grant select, insert, update, delete on public.club_polls to service_role;
grant select, insert, update, delete on public.club_poll_options to service_role;
grant select, insert, update, delete on public.club_poll_recipients to service_role;
grant select, insert, update, delete on public.club_poll_responses to service_role;
grant select, insert, update, delete on public.response_reminders to service_role;

-- 6. Licenciés qui peuvent voir un sondage : un compte rattaché avec preuve
-- (lien actif, hors source `request`), ou une session d'appareil valide dont le
-- lien personnel n'est ni révoqué ni expiré. Aucun jeton de notification exigé.
-- Un lien personnel sans date d'expiration est considéré expiré.
create function public.reachable_licencie_ids(p_club_id uuid, p_licencie_ids uuid[] default null)
returns setof uuid
language sql stable security definer set search_path = public
as $$
  select l.licencie_id
  from public.account_licencie_links l
  where l.club_id = p_club_id
    and l.status = 'active'
    and l.source <> 'request'
    and (p_licencie_ids is null or l.licencie_id = any (p_licencie_ids))
  union
  select g.licencie_id
  from public.device_session_grants g
  join public.licencie_public_tokens t on t.id = g.token_id and t.club_id = g.club_id
  join public.device_sessions s on s.id = g.session_id and s.club_id = g.club_id
  where g.club_id = p_club_id
    and t.revoked_at is null
    and t.expires_at is not null
    and t.expires_at > now()
    and s.revoked_at is null
    and s.expires_at > now()
    and (p_licencie_ids is null or g.licencie_id = any (p_licencie_ids))
$$;

revoke all on function public.reachable_licencie_ids(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.reachable_licencie_ids(uuid, uuid[]) to service_role;
