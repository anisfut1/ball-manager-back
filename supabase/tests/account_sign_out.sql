-- Déconnexion à partir d'un jeton de rafraîchissement (migration
-- *_revoke_session_by_refresh_token) : la session du jeton est supprimée, et
-- elle seule.
--
-- Usage (base locale jetable, toutes les migrations appliquées) :
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/account_sign_out.sql
-- Tout est exécuté dans une transaction annulée : aucune donnée ne reste.

begin;

insert into public.clubs (id, name, slug, ffbb_club_id, timezone) values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'Club Test', 'club-test', 'TEST000001', 'Europe/Paris');
insert into auth.users (id, email) values
  ('cccccccc-0000-0000-0000-000000000001', 'fake-compte@example.com');
insert into auth.sessions (id, user_id, created_at) values
  ('dddddddd-0000-0000-0000-000000000001', 'cccccccc-0000-0000-0000-000000000001', now()),
  ('dddddddd-0000-0000-0000-000000000002', 'cccccccc-0000-0000-0000-000000000001', now());
-- Session 1 : un ancien jeton déjà échangé et son successeur. Session 2 : un autre appareil.
insert into auth.refresh_tokens (token, user_id, session_id, revoked) values
  ('ancien-jeton-1', 'cccccccc-0000-0000-0000-000000000001', 'dddddddd-0000-0000-0000-000000000001', true),
  ('jeton-actif-1',  'cccccccc-0000-0000-0000-000000000001', 'dddddddd-0000-0000-0000-000000000001', false),
  ('jeton-actif-2',  'cccccccc-0000-0000-0000-000000000001', 'dddddddd-0000-0000-0000-000000000002', false);
insert into public.account_push_tokens (user_id, club_id, token, environment, auth_session_id, revoked_at, revoked_reason)
values
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'push-session-1', 'production', 'dddddddd-0000-0000-0000-000000000001', null, null),
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'push-deja-retire', 'production', 'dddddddd-0000-0000-0000-000000000001', '2026-01-01', 'user'),
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'push-session-2', 'production', 'dddddddd-0000-0000-0000-000000000002', null, null),
  ('cccccccc-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000000', 'push-sans-session', 'production', null, null, null);

do $$
begin
  if has_function_privilege('anon', 'public.revoke_session_by_refresh_token(text)', 'execute')
     or has_function_privilege('authenticated', 'public.revoke_session_by_refresh_token(text)', 'execute') then
    raise exception 'ECHEC revoke_session_by_refresh_token : exécutable par anon ou authenticated';
  end if;
  raise notice 'OK anon et authenticated n''ont pas le droit d''exécution';
end;
$$;

set local role anon;
do $$
begin
  perform public.revoke_session_by_refresh_token('jeton-actif-1');
  raise exception 'ECHEC : appel accepté pour anon';
exception when insufficient_privilege then
  raise notice 'OK [anon] appel refusé';
end;
$$;
set local role authenticated;
do $$
begin
  perform public.revoke_session_by_refresh_token('jeton-actif-1');
  raise exception 'ECHEC : appel accepté pour authenticated';
exception when insufficient_privilege then
  raise notice 'OK [authenticated] appel refusé';
end;
$$;

set local role service_role;
do $$
begin
  if public.revoke_session_by_refresh_token('jeton-inconnu') is distinct from false
     or public.revoke_session_by_refresh_token(null) is distinct from false then
    raise exception 'ECHEC jeton inconnu ou nul : false attendu';
  end if;
  raise notice 'OK [service_role] jeton inconnu : false';
end;
$$;
reset role;

do $$
begin
  if (select count(*) from auth.sessions where user_id = 'cccccccc-0000-0000-0000-000000000001') <> 2
     or (select count(*) from public.account_push_tokens where revoked_at is null) <> 3 then
    raise exception 'ECHEC : un jeton inconnu a eu un effet';
  end if;
  raise notice 'OK aucune suppression pour un jeton inconnu';
end;
$$;

set local role service_role;
do $$
begin
  -- Le jeton DÉJÀ ÉCHANGÉ désigne la même session : c'est le cas visé par la route.
  if public.revoke_session_by_refresh_token('ancien-jeton-1') is distinct from true then
    raise exception 'ECHEC session à fermer : true attendu';
  end if;
  raise notice 'OK [service_role] session trouvée : true';
end;
$$;
reset role;

do $$
declare
  got text;
begin
  select string_agg(id::text, ',' order by id) into got from auth.sessions where user_id = 'cccccccc-0000-0000-0000-000000000001';
  if got is distinct from 'dddddddd-0000-0000-0000-000000000002' then
    raise exception 'ECHEC sessions restantes : %', got;
  end if;
  select string_agg(token, ',' order by token) into got from auth.refresh_tokens where user_id = 'cccccccc-0000-0000-0000-000000000001';
  if got is distinct from 'jeton-actif-2' then
    raise exception 'ECHEC jetons de rafraîchissement restants : %', got;
  end if;
  select string_agg(token || ':' || coalesce(revoked_reason, '-'), ',' order by token) into got from public.account_push_tokens;
  if got is distinct from 'push-deja-retire:user,push-sans-session:-,push-session-1:signed_out,push-session-2:-' then
    raise exception 'ECHEC jetons push : %', got;
  end if;
  if exists (select 1 from public.account_push_tokens where token = 'push-session-1' and revoked_at is null) then
    raise exception 'ECHEC jeton push de la session non révoqué';
  end if;
  raise notice '=== TESTS account_sign_out PASSES ===';
end;
$$;

rollback;
