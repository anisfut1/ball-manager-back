-- Suppression d'un compte auteur de dérogations (migration
-- 20261209120000_derogation_author_set_null).
--
-- Usage (base jetable, toutes les migrations appliquées sauf éventuellement la dernière) :
--   psql -v ON_ERROR_STOP=1 -v expect=blocked -f derogation_author_delete.sql   # avant : restrict
--   psql -v ON_ERROR_STOP=1 -v expect=ok      -f derogation_author_delete.sql   # après : set null
-- Tout est exécuté dans une transaction annulée : aucune donnée ne reste.

begin;
select set_config('test.expect', :'expect', false);

insert into public.clubs (id, name, slug, ffbb_club_id, timezone)
values ('aaaaaaaa-0000-0000-0000-000000000000', 'Club Test', 'club-test', 'TEST000001', 'Europe/Paris');
insert into public.matches (id, club_id, ffbb_match_id, numero, status)
values ('aaaaaaaa-0000-0000-0000-000000000006', 'aaaaaaaa-0000-0000-0000-000000000000', 'ffbb-test-1', '9001', 'scheduled');
insert into auth.users (id, email) values
  ('cccccccc-0000-0000-0000-000000000001', 'fake-author@example.com'),
  ('cccccccc-0000-0000-0000-000000000002', 'fake-other@example.com');
insert into public.derogation_requests (id, club_id, match_id, created_by_user_id, requester_display_name, requested_start_at)
values ('aaaaaaaa-0000-0000-0000-0000000000d1', 'aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-000000000006', 'cccccccc-0000-0000-0000-000000000001', 'Coach Fake', '2026-10-11 13:00+00');
insert into public.derogation_proposals (club_id, request_id, proposed_by_user_id, proposed_by_display_name, requested_start_at)
values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000d1', 'cccccccc-0000-0000-0000-000000000001', 'Coach Fake', '2026-10-11 13:00+00'),
  ('aaaaaaaa-0000-0000-0000-000000000000', 'aaaaaaaa-0000-0000-0000-0000000000d1', 'cccccccc-0000-0000-0000-000000000002', 'Autre Fake', '2026-10-12 13:00+00');

-- Empreinte des données de dérogation HORS colonnes d'auteur (id) : doit rester identique.
create temp table before_sum as
select
  (select count(*) from public.derogation_requests) as n_requests,
  (select count(*) from public.derogation_proposals) as n_proposals,
  (select md5(string_agg(concat_ws('|', id, club_id, match_id, requester_display_name, requested_start_at, status), ',' order by id)) from public.derogation_requests) as sum_requests,
  (select md5(string_agg(concat_ws('|', id, request_id, proposed_by_display_name, requested_start_at), ',' order by id)) from public.derogation_proposals) as sum_proposals;

do $$
declare
  ok boolean := current_setting('test.expect') = 'ok';
  deleted boolean := false;
  b record;
  r record;
begin
  begin
    delete from auth.users where id = 'cccccccc-0000-0000-0000-000000000001';
    deleted := true;
  exception when foreign_key_violation then
    raise notice 'suppression bloquée : %', sqlerrm;
  end;

  if not ok then
    if deleted then raise exception 'ECHEC : la suppression aurait dû être bloquée (restrict)'; end if;
    raise notice 'OK [avant] suppression refusée (restrict)';
    return;
  end if;

  if not deleted then raise exception 'ECHEC : la suppression de l''auteur a échoué'; end if;
  select * into b from before_sum;
  if b.n_requests <> (select count(*) from public.derogation_requests) then raise exception 'ECHEC : nombre de demandes modifié'; end if;
  if b.n_proposals <> (select count(*) from public.derogation_proposals) then raise exception 'ECHEC : nombre de propositions modifié'; end if;
  if b.sum_requests <> (select md5(string_agg(concat_ws('|', id, club_id, match_id, requester_display_name, requested_start_at, status), ',' order by id)) from public.derogation_requests) then raise exception 'ECHEC : somme de contrôle des demandes modifiée'; end if;
  if b.sum_proposals <> (select md5(string_agg(concat_ws('|', id, request_id, proposed_by_display_name, requested_start_at), ',' order by id)) from public.derogation_proposals) then raise exception 'ECHEC : somme de contrôle des propositions modifiée'; end if;

  select * into r from public.derogation_requests where id = 'aaaaaaaa-0000-0000-0000-0000000000d1';
  if r.created_by_user_id is not null then raise exception 'ECHEC : created_by_user_id devrait être null'; end if;
  if r.requester_display_name <> 'Coach Fake' then raise exception 'ECHEC : nom affiché altéré'; end if;
  if (select count(*) from public.derogation_proposals where proposed_by_user_id is null and proposed_by_display_name = 'Coach Fake') <> 1 then raise exception 'ECHEC : proposition de l''auteur supprimé'; end if;
  if (select count(*) from public.derogation_proposals where proposed_by_user_id = 'cccccccc-0000-0000-0000-000000000002') <> 1 then raise exception 'ECHEC : proposition d''un autre auteur touchée'; end if;
  raise notice 'OK [après] auteur supprimé, dérogations conservées, auteur null, nom intact, sommes identiques';
end $$;

rollback;
