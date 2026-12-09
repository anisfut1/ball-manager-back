-- =============================================================================
-- Reprise des rattachements staff légitimes — (b) validés à la main par le club.
--
-- NE FAIT PARTIE D'AUCUNE MIGRATION : script de maintenance, lancé À LA MAIN par
-- psql. Voir supabase/ops/README.md.
--
-- Cible : les liens dont l'identifiant (account_licencie_links.id) est listé
-- ci-dessous, SEULEMENT s'ils sont status='active' et source='request'.
-- Effet : source = 'admin' (rattachement validé par le club, traité comme preuve
-- forte). Un identifiant inconnu, déjà fort, en attente ou refusé est ignoré
-- (et visible dans l'aperçu).
--
-- LISTE À REMPLIR APRÈS VALIDATION DU CLUB (un identifiant de lien par ligne,
-- issu de l'aperçu de la requête de détection ; jamais de nom ni d'e-mail ici).
--
-- Usage : comme backfill-email-match.sql (passer d'abord expected_rows=0 pour
-- lire l'aperçu, puis expected_rows=N).
-- =============================================================================
\set ON_ERROR_STOP on
\if :{?expected_rows}
\else
  \echo 'Passer -v expected_rows=<N> (voir l''en-tête du fichier).'
  \quit
\endif

create temp table _validated_links (link_id uuid) on commit preserve rows;
insert into _validated_links (link_id)
select unnest(array[
  -- '00000000-0000-0000-0000-000000000000'::uuid,   -- un identifiant de lien par ligne, séparés par des virgules (pas de virgule finale)
]::uuid[]);

-- ─── Partie 1 : aperçu (lecture seule) ───────────────────────────────────────
\echo '--- APERÇU : état de chaque identifiant listé'
select v.link_id,
       l.club_id, l.user_id, l.licencie_id, l.status, l.source,
       (l.status = 'active' and l.source = 'request') as sera_modifie
  from _validated_links v
  left join public.account_licencie_links l on l.id = v.link_id
 order by v.link_id;

-- ─── Partie 2 : mise à jour transactionnelle ─────────────────────────────────
begin;
select set_config('ops.expected_rows', :'expected_rows', true);

do $$
declare
  changed integer;
  expected integer := current_setting('ops.expected_rows')::integer;
begin
  update public.account_licencie_links l
     set source = 'admin', decided_at = now()
   where l.id in (select link_id from _validated_links)
     and l.status = 'active' and l.source = 'request';
  get diagnostics changed = row_count;
  if changed <> expected then
    raise exception 'Lignes modifiées : % ; attendu : %. Transaction annulée.', changed, expected;
  end if;
  raise notice 'OK : % ligne(s) passée(s) en admin.', changed;
end $$;

commit;
