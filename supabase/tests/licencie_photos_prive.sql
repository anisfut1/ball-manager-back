-- Test de la migration 20261211130000_licencie_photos_prive : réglages du bucket
-- des photos de licenciés. Prérequis : toutes les migrations appliquées sur une
-- base LOCALE avec le schéma `storage` (jamais la production). Lecture seule,
-- dans une transaction annulée.
--
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/licencie_photos_prive.sql
--
-- Une assertion échouée lève une exception (le script s'arrête).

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

select pg_temp.check_that('le bucket existe',
  (select count(*) = 1 from storage.buckets where id = 'licencie-photos'));
select pg_temp.check_that('le bucket est privé',
  (select public = false from storage.buckets where id = 'licencie-photos'));
select pg_temp.check_that('taille maximale inchangée (512 Ko)',
  (select file_size_limit = 524288 from storage.buckets where id = 'licencie-photos'));
select pg_temp.check_that('types MIME inchangés',
  (select allowed_mime_types = array['image/webp', 'image/jpeg', 'image/png'] from storage.buckets where id = 'licencie-photos'));
select pg_temp.check_that('aucune politique sur storage.objects',
  (select count(*) = 0 from pg_policies where schemaname = 'storage' and tablename = 'objects'));

rollback;
