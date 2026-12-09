-- Un jeton push de COMPTE ne doit pas survivre à sa session : on enregistre
-- la session Supabase (claim `session_id` du JWT) avec le jeton, et l'envoi
-- ne rend que les jetons dont la session existe encore. Voir docs/ACCOUNTS.md.
--
-- Additive et compatible avec le code en place : à appliquer AVANT de
-- déployer le back qui appelle `account_push_targets`. Aucune donnée modifiée.
--
-- Pas de clé étrangère vers `auth.sessions` (schéma géré par Supabase) : la
-- vérification se fait à la lecture. `security definer` : ni PostgREST ni le
-- rôle service n'ont accès à `auth.sessions`.
--
-- Jetons d'avant cette migration (sans session) : envoyables tant qu'ils ont
-- été vus depuis moins de 30 jours (l'app ré-enregistre à chaque lancement).

alter table public.account_push_tokens add column if not exists auth_session_id uuid;

create or replace function public.account_push_targets(p_club_id uuid, p_user_ids uuid[])
returns table (token text, environment text)
language sql stable security definer set search_path = ''
as $$
  select t.token, t.environment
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
