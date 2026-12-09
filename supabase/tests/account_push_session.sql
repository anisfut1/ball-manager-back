-- Jetons push de compte liés à leur session (migration
-- 20261209140000_account_push_session) : `account_push_targets` ne rend que
-- les jetons dont la session existe encore.
--
-- Usage (base locale jetable, toutes les migrations appliquées) :
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/account_push_session.sql
-- Tout est exécuté dans une transaction annulée : aucune donnée ne reste.

begin;

insert into public.clubs (id, name, slug, ffbb_club_id, timezone) values
  ('aaaaaaaa-0000-0000-0000-000000000000', 'Club Test', 'club-test', 'TEST000001', 'Europe/Paris'),
  ('bbbbbbbb-0000-0000-0000-000000000000', 'Autre Club', 'autre-club', 'TEST000002', 'Europe/Paris');
insert into auth.users (id, email, banned_until, deleted_at) values
  ('cccccccc-0000-0000-0000-000000000001', 'fake-actif@example.com', null, null),
  ('cccccccc-0000-0000-0000-000000000002', 'fake-banni@example.com', now() + interval '1 day', null),
  ('cccccccc-0000-0000-0000-000000000003', 'fake-supprime@example.com', null, now()),
  ('cccccccc-0000-0000-0000-000000000004', 'fake-ancien-ban@example.com', now() - interval '1 day', null),
  ('cccccccc-0000-0000-0000-000000000005', 'fake-hors-lot@example.com', null, null);
insert into auth.sessions (id, user_id, created_at, not_after) values
  ('dddddddd-0000-0000-0000-000000000001', 'cccccccc-0000-0000-0000-000000000001', now(), null),
  ('dddddddd-0000-0000-0000-000000000002', 'cccccccc-0000-0000-0000-000000000001', now(), now() - interval '1 minute'),
  ('dddddddd-0000-0000-0000-000000000003', 'cccccccc-0000-0000-0000-000000000001', now(), now() + interval '1 day'),
  ('dddddddd-0000-0000-0000-000000000004', 'cccccccc-0000-0000-0000-000000000002', now(), null),
  ('dddddddd-0000-0000-0000-000000000005', 'cccccccc-0000-0000-0000-000000000003', now(), null),
  ('dddddddd-0000-0000-0000-000000000006', 'cccccccc-0000-0000-0000-000000000004', now(), null),
  ('dddddddd-0000-0000-0000-000000000007', 'cccccccc-0000-0000-0000-000000000005', now(), null);

insert into public.account_push_tokens (user_id, club_id, token, environment, auth_session_id, last_seen_at, revoked_at)
select ('cccccccc-0000-0000-0000-00000000000' || v.usr)::uuid, v.club::uuid, v.token, 'production',
  case when v.sess is null then null else ('dddddddd-0000-0000-0000-00000000000' || v.sess)::uuid end,
  now() - v.age, v.revoked
from (values
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'session-vivante',       '1',  interval '90 days', null::timestamptz),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'session-a-echeance',    '3',  interval '0',       null),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'session-expiree',       '2',  interval '0',       null),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'session-disparue',      '9',  interval '0',       null),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'session-d-un-autre',    '7',  interval '0',       null),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'sans-session-recent',   null, interval '29 days', null),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'sans-session-dormant',  null, interval '31 days', null),
  (1, 'aaaaaaaa-0000-0000-0000-000000000000', 'revoque',               '1',  interval '0',       now()),
  (1, 'bbbbbbbb-0000-0000-0000-000000000000', 'autre-club',            '1',  interval '0',       null),
  (2, 'aaaaaaaa-0000-0000-0000-000000000000', 'compte-banni',          '4',  interval '0',       null),
  (3, 'aaaaaaaa-0000-0000-0000-000000000000', 'compte-supprime',       '5',  interval '0',       null),
  (4, 'aaaaaaaa-0000-0000-0000-000000000000', 'bannissement-termine',  '6',  interval '0',       null),
  (5, 'aaaaaaaa-0000-0000-0000-000000000000', 'compte-hors-lot',       '7',  interval '0',       null)
) as v(usr, club, token, sess, age, revoked);

set local role service_role;
do $$
declare
  got text;
  expected constant text := 'bannissement-termine,sans-session-recent,session-a-echeance,session-vivante';
begin
  select string_agg(token, ',' order by token) into got from public.account_push_targets(
    'aaaaaaaa-0000-0000-0000-000000000000',
    array['cccccccc-0000-0000-0000-000000000001', 'cccccccc-0000-0000-0000-000000000002',
          'cccccccc-0000-0000-0000-000000000003', 'cccccccc-0000-0000-0000-000000000004']::uuid[]);
  if got is distinct from expected then
    raise exception 'ECHEC account_push_targets : attendu %, obtenu %', expected, got;
  end if;
  raise notice 'OK [service_role] seuls les jetons à session valide sont rendus';
end;
$$;
reset role;

do $$
begin
  if has_function_privilege('anon', 'public.account_push_targets(uuid, uuid[])', 'execute')
     or has_function_privilege('authenticated', 'public.account_push_targets(uuid, uuid[])', 'execute') then
    raise exception 'ECHEC account_push_targets : exécutable par anon ou authenticated';
  end if;
  raise notice '=== TESTS account_push_session PASSES ===';
end;
$$;

rollback;
