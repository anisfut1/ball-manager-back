-- Jetons push Android (FCM) : `platform` accepte `android` pour les jetons
-- d'appareil et de compte, et `account_push_targets` rend la plateforme pour
-- que l'envoi APNs soit réservé aux jetons iOS. `device_sessions.platform`
-- n'est pas modifiée.
--
-- Compatible avec le code en place (il ignore la colonne en plus) : à
-- appliquer AVANT de déployer le back qui accepte `android`. Aucune donnée
-- modifiée.
--
-- Sans `if exists` : un nom différent de celui attendu doit faire échouer la
-- migration, pas laisser l'ancienne contrainte en place.

alter table public.device_push_tokens
  drop constraint device_push_tokens_platform_check,
  add constraint device_push_tokens_platform_check check (platform in ('ios', 'android'));

alter table public.account_push_tokens
  drop constraint account_push_tokens_platform_check,
  add constraint account_push_tokens_platform_check check (platform in ('ios', 'android'));

-- `create or replace` ne peut pas changer les colonnes rendues.
drop function public.account_push_targets(uuid, uuid[]);

create function public.account_push_targets(p_club_id uuid, p_user_ids uuid[])
returns table (token text, environment text, platform text)
language sql stable security definer set search_path = ''
as $$
  select t.token, t.environment, t.platform
  from public.account_push_tokens t
  join auth.users u on u.id = t.user_id
  left join auth.sessions s on s.id = t.auth_session_id and s.user_id = t.user_id
  where t.club_id = p_club_id and t.user_id = any (p_user_ids) and t.revoked_at is null
    and u.deleted_at is null and (u.banned_until is null or u.banned_until <= now())
    and case
          when t.auth_session_id is null then t.last_seen_at > now() - interval '30 days'
          else s.id is not null and (s.not_after is null or s.not_after > now())
        end
$$;

revoke all on function public.account_push_targets(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.account_push_targets(uuid, uuid[]) to service_role;
