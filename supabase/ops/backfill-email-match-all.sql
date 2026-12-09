-- =============================================================================
-- Reprise des rattachements sans preuve existants — preuve par l'e-mail de la fiche,
-- pour les fiches NON staff (suite de « validation par le club des rattachements
-- sans preuve »). Le pendant pour les fiches staff est backfill-email-match.sql.
--
-- NE FAIT PARTIE D'AUCUNE MIGRATION : script de maintenance, lancé À LA MAIN par
-- psql (jamais par `supabase db push`). Voir supabase/ops/README.md.
--
-- Cible : liens status='active' et source='request' vers une fiche NON staff (ni
-- drapeau public_admin / public_coach / public_coordinator, ni adhésion ACTIVE du
-- même club avec un rôle club_admin, correspondant_club, coach, responsable_tables)
-- dont l'e-mail du COMPTE (auth.users, adresse vérifiée, email_confirmed_at non nul)
-- est égal, sans casse ni espaces, à l'e-mail de la fiche. Effet : source =
-- 'email_match' (preuve forte). Ces liens sortent de la liste « à vérifier » du club.
-- Les autres liens `request` restent actifs et visibles dans cette liste.
--
-- Usage :
--   1. psql -f supabase/ops/backfill-email-match-all.sql -v expected_rows=0
--      -> affiche l'APERÇU (partie 1). Si l'aperçu n'est pas vide, la partie 2
--         échoue volontairement (0 ligne attendue) et ne modifie rien. Noter N.
--   2. psql -f supabase/ops/backfill-email-match-all.sql -v expected_rows=N
--      -> met à jour ; si le nombre de lignes modifiées != N, tout est annulé.
-- Aucun nom ni e-mail n'est affiché : identifiants seulement.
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
  select f.id as licencie_id, f.club_id,
         (f.public_admin or f.public_coach or f.public_coordinator
          or exists (select 1 from public.club_memberships m
                       join public.membership_roles r on r.membership_id = m.id
                      where m.licencie_id = f.id and m.club_id = f.club_id and m.status = 'active'
                        and r.role in ('club_admin','correspondant_club','coach','responsable_tables'))) as is_staff
    from public.licencies f
)
select l.id as link_id, l.club_id, l.user_id, l.licencie_id, l.created_at
  from public.account_licencie_links l
  join staff s on s.licencie_id = l.licencie_id and s.club_id = l.club_id
  join public.licencies f on f.id = l.licencie_id and f.club_id = l.club_id
  join auth.users u on u.id = l.user_id
 where l.status = 'active' and l.source = 'request'
   and not coalesce(s.is_staff, false)
   and u.email_confirmed_at is not null
   and nullif(btrim(f.email), '') is not null
   and lower(btrim(u.email)) = lower(btrim(f.email))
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
    select f.id as licencie_id, f.club_id,
           (f.public_admin or f.public_coach or f.public_coordinator
            or exists (select 1 from public.club_memberships m
                         join public.membership_roles r on r.membership_id = m.id
                        where m.licencie_id = f.id and m.club_id = f.club_id and m.status = 'active'
                          and r.role in ('club_admin','correspondant_club','coach','responsable_tables'))) as is_staff
      from public.licencies f
  )
  update public.account_licencie_links l
     set source = 'email_match', decided_at = now()
    from staff s, public.licencies f, auth.users u
   where s.licencie_id = l.licencie_id and s.club_id = l.club_id
     and f.id = l.licencie_id and f.club_id = l.club_id and u.id = l.user_id
     and l.status = 'active' and l.source = 'request'
     and not coalesce(s.is_staff, false)
     and u.email_confirmed_at is not null
     and nullif(btrim(f.email), '') is not null
     and lower(btrim(u.email)) = lower(btrim(f.email));
  get diagnostics changed = row_count;
  if changed <> expected then
    raise exception 'Lignes modifiées : % ; attendu : %. Transaction annulée.', changed, expected;
  end if;
  raise notice 'OK : % ligne(s) passée(s) en email_match.', changed;
end $$;

commit;
