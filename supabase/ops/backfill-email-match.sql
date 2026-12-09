-- =============================================================================
-- Reprise des rattachements staff légitimes — (a) preuve par l'e-mail de la fiche
-- (suite du hotfix « rattachement sans preuve vers une fiche staff »).
--
-- NE FAIT PARTIE D'AUCUNE MIGRATION : script de maintenance, lancé À LA MAIN par
-- psql (jamais par `supabase db push`). Voir supabase/ops/README.md.
--
-- Cible : liens status='active' et source='request' vers une fiche STAFF
-- (drapeau public_admin / public_coach / public_coordinator, ou adhésion ACTIVE
-- du même club avec un rôle club_admin, correspondant_club, coach,
-- responsable_tables) dont l'e-mail du COMPTE (auth.users, adresse vérifiée,
-- email_confirmed_at non nul) est égal, sans casse ni espaces, à l'e-mail de la
-- fiche. Effet : source = 'email_match' (preuve forte, les droits staff reviennent).
--
-- Usage :
--   1. psql -f supabase/ops/backfill-email-match.sql -v expected_rows=0
--      -> affiche l'APERÇU (partie 1). Si l'aperçu n'est pas vide, la partie 2
--         échoue volontairement (0 ligne attendue) et ne modifie rien. Noter N.
--   2. psql -f supabase/ops/backfill-email-match.sql -v expected_rows=N
--      -> met à jour ; si le nombre de lignes modifiées != N, tout est annulé.
-- Aucun nom ni e-mail n'est affiché : identifiants et rôles seulement.
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?expected_rows}
\else
  \echo 'Passer -v expected_rows=<N> (voir l''en-tête du fichier).'
  \quit
\endif

-- ─── Partie 1 : aperçu (lecture seule) ───────────────────────────────────────
\echo '--- APERÇU : liens qui seraient passés en email_match'
with staff as (
  select f.id as licencie_id, f.club_id, f.email, f.public_admin, f.public_coach, f.public_coordinator,
         (select array_agg(distinct r.role::text order by r.role::text)
            from public.club_memberships m
            join public.membership_roles r on r.membership_id = m.id
           where m.licencie_id = f.id and m.club_id = f.club_id and m.status = 'active'
             and r.role in ('club_admin','correspondant_club','coach','responsable_tables')) as membership_roles
    from public.licencies f
)
select l.id as link_id, l.club_id, l.user_id, l.licencie_id, l.created_at,
       s.public_admin, s.public_coach, s.public_coordinator, s.membership_roles
  from public.account_licencie_links l
  join staff s on s.licencie_id = l.licencie_id and s.club_id = l.club_id
  join auth.users u on u.id = l.user_id
 where l.status = 'active' and l.source = 'request'
   and (s.public_admin or s.public_coach or s.public_coordinator or s.membership_roles is not null)
   and u.email_confirmed_at is not null
   and nullif(btrim(s.email), '') is not null
   and lower(btrim(u.email)) = lower(btrim(s.email))
 order by l.created_at;

-- ─── Partie 2 : mise à jour transactionnelle ─────────────────────────────────
begin;
select set_config('ops.expected_rows', :'expected_rows', true);

do $$
declare
  changed integer;
  expected integer := current_setting('ops.expected_rows')::integer;
begin
  with staff as (
    select f.id as licencie_id, f.club_id, f.email, f.public_admin, f.public_coach, f.public_coordinator,
           exists (select 1 from public.club_memberships m
                     join public.membership_roles r on r.membership_id = m.id
                    where m.licencie_id = f.id and m.club_id = f.club_id and m.status = 'active'
                      and r.role in ('club_admin','correspondant_club','coach','responsable_tables')) as has_role
      from public.licencies f
  )
  update public.account_licencie_links l
     set source = 'email_match', decided_at = now()
    from staff s, auth.users u
   where s.licencie_id = l.licencie_id and s.club_id = l.club_id and u.id = l.user_id
     and l.status = 'active' and l.source = 'request'
     and (s.public_admin or s.public_coach or s.public_coordinator or s.has_role)
     and u.email_confirmed_at is not null
     and nullif(btrim(s.email), '') is not null
     and lower(btrim(u.email)) = lower(btrim(s.email));
  get diagnostics changed = row_count;
  if changed <> expected then
    raise exception 'Lignes modifiées : % ; attendu : %. Transaction annulée.', changed, expected;
  end if;
  raise notice 'OK : % ligne(s) passée(s) en email_match.', changed;
end $$;

commit;
