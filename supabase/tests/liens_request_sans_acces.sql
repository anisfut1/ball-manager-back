-- Test de la migration 20261211120000_liens_request_sans_acces contre un vrai Postgres.
-- Prérequis : shims 00/01 + toutes les migrations appliquées sur une base
-- LOCALE (jamais la production). Le script crée ses propres données et se
-- termine par un ROLLBACK (rien ne subsiste).
--
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/liens_request_sans_acces.sql
--
-- Une assertion échouée lève une exception (le script s'arrête). Données fictives.

begin;

create or replace function pg_temp.check_that(label text, ok boolean) returns void
language plpgsql as $$
begin
  if ok is not true then
    raise exception 'ECHEC [%]', label;
  end if;
  raise notice 'OK [%]', label;
end;
$$;

-- Vrai si l'instruction est refusée avec ce code d'erreur Postgres.
create or replace function pg_temp.fails_with(stmt text, code text) returns boolean
language plpgsql as $$
begin
  execute stmt;
  return false;
exception when others then
  return sqlstate = code;
end;
$$;

insert into public.clubs (id, name, slug, ffbb_club_id, timezone) values
  ('ffffffff-0000-0000-0000-000000000000', 'Club F', 'club-f-liens', 'FFF0000001', 'Europe/Paris');
insert into public.licencies (id, club_id, first_name, last_name) values
  ('ffffffff-0000-0000-0000-00000000000a', 'ffffffff-0000-0000-0000-000000000000', 'Fiche', 'Fictive'),
  ('ffffffff-0000-0000-0000-00000000000b', 'ffffffff-0000-0000-0000-000000000000', 'Autre', 'Fictive');
insert into auth.users (id, email) values ('ffffffff-0000-0000-0000-0000000000f1', 'compte@example.invalid');

-- Lien sans preuve : en attente ou refusé, jamais actif.
select pg_temp.check_that('lien request + active refusé', pg_temp.fails_with(
  $s$insert into public.account_licencie_links (club_id, user_id, licencie_id, status, source) values ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-0000000000f1', 'ffffffff-0000-0000-0000-00000000000a', 'active', 'request')$s$, '23514'));
insert into public.account_licencie_links (club_id, user_id, licencie_id, status, source) values
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-0000000000f1', 'ffffffff-0000-0000-0000-00000000000a', 'pending', 'request'),
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-0000000000f1', 'ffffffff-0000-0000-0000-00000000000b', 'active', 'admin');
select pg_temp.check_that('request en attente et admin actif acceptés', (select count(*) from public.account_licencie_links where user_id = 'ffffffff-0000-0000-0000-0000000000f1') = 2);

-- Origine d'un lien personnel : trois valeurs, ou null.
insert into public.licencie_public_tokens (club_id, licencie_id, token_hash, revoked_at, issued_via) values
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'h1', now(), null),
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'h2', now(), 'resend_known_email'),
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'h3', now(), 'admin_validation'),
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'h4', now(), 'admin_display');
select pg_temp.check_that('origine inconnue refusée', pg_temp.fails_with(
  $s$insert into public.licencie_public_tokens (club_id, licencie_id, token_hash, issued_via) values ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000b', 'h5', 'first_request')$s$, '23514'));

-- Demandes de lien : une en attente par (fiche, adresse), plusieurs adresses possibles.
insert into public.licencie_claim_requests (club_id, licencie_id, requested_email) values
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'un@example.invalid'),
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'deux@example.invalid');
select pg_temp.check_that('deux adresses en attente sur la même fiche', (select count(*) from public.licencie_claim_requests where licencie_id = 'ffffffff-0000-0000-0000-00000000000a' and status = 'pending') = 2);
select pg_temp.check_that('même adresse (casse différente) refusée', pg_temp.fails_with(
  $s$insert into public.licencie_claim_requests (club_id, licencie_id, requested_email) values ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'UN@example.invalid')$s$, '23505'));
update public.licencie_claim_requests set status = 'rejected', requested_email = null where licencie_id = 'ffffffff-0000-0000-0000-00000000000a';
insert into public.licencie_claim_requests (club_id, licencie_id, requested_email) values
  ('ffffffff-0000-0000-0000-000000000000', 'ffffffff-0000-0000-0000-00000000000a', 'un@example.invalid');
select pg_temp.check_that('adresse redemandable après décision', true);

rollback;
