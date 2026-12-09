-- Jetons push Android (migration 20261209160000_push_platform_android) :
-- `android` accepté dans les deux tables, toute autre plateforme refusée, et
-- `account_push_targets` rend la plateforme, réservée au rôle service.
--
-- Usage (base locale jetable, toutes les migrations appliquées) :
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/push_platform_android.sql
-- Tout est exécuté dans une transaction annulée : aucune donnée ne reste.

begin;

insert into public.clubs (id, name, slug, ffbb_club_id, timezone) values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'Club Test', 'club-test', 'TEST000001', 'Europe/Paris');
insert into auth.users (id, email) values
  ('cccccccc-0000-0000-0000-000000000001', 'fake-actif@example.com');
insert into auth.sessions (id, user_id, created_at) values
  ('dddddddd-0000-0000-0000-000000000001', 'cccccccc-0000-0000-0000-000000000001', now());
insert into public.device_sessions (id, club_id, secret_hash, platform, expires_at) values
  ('eeeeeeee-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-hash-1', 'ios', now() + interval '1 day'),
  ('eeeeeeee-0000-0000-0000-000000000002', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-hash-2', 'ios', now() + interval '1 day');

insert into public.device_push_tokens (session_id, club_id, token, platform, environment) values
  ('eeeeeeee-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-Device-Android', 'android', 'production');
insert into public.account_push_tokens (user_id, club_id, token, platform, environment, auth_session_id) values
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-Compte-Android', 'android', 'production', 'dddddddd-0000-0000-0000-000000000001'),
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-compte-ios', 'ios', 'production', 'dddddddd-0000-0000-0000-000000000001');

do $$
begin
  begin
    insert into public.device_push_tokens (session_id, club_id, token, platform, environment) values
      ('eeeeeeee-0000-0000-0000-000000000002', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-web', 'web', 'production');
    raise exception 'ECHEC device_push_tokens : plateforme web acceptée';
  exception when check_violation then
    raise notice 'OK device_push_tokens refuse web';
  end;
  begin
    insert into public.account_push_tokens (user_id, club_id, token, platform, environment) values
      ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'fake-web', 'web', 'production');
    raise exception 'ECHEC account_push_tokens : plateforme web acceptée';
  exception when check_violation then
    raise notice 'OK account_push_tokens refuse web';
  end;
end;
$$;

set local role service_role;
do $$
declare
  got text;
  expected constant text := 'fake-Compte-Android=android,fake-compte-ios=ios';
begin
  select string_agg(token || '=' || platform, ',' order by token collate "C") into got from public.account_push_targets(
    'aaaaaaaa-0000-0000-0000-000000000000', array['cccccccc-0000-0000-0000-000000000001']::uuid[]);
  if got is distinct from expected then
    raise exception 'ECHEC account_push_targets : attendu %, obtenu %', expected, got;
  end if;
  raise notice 'OK [service_role] la plateforme est rendue avec le jeton';
end;
$$;
reset role;

do $$
begin
  if has_function_privilege('anon', 'public.account_push_targets(uuid, uuid[])', 'execute')
     or has_function_privilege('authenticated', 'public.account_push_targets(uuid, uuid[])', 'execute') then
    raise exception 'ECHEC account_push_targets : exécutable par anon ou authenticated';
  end if;
  if not has_function_privilege('service_role', 'public.account_push_targets(uuid, uuid[])', 'execute') then
    raise exception 'ECHEC account_push_targets : non exécutable par service_role';
  end if;
  raise notice '=== TESTS push_platform_android PASSES ===';
end;
$$;

rollback;
