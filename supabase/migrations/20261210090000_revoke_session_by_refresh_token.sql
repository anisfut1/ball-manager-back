-- Déconnexion d'un compte à partir de son seul jeton de rafraîchissement :
-- quand GoTrue refuse ce jeton (déjà échangé, session expirée), l'API ne peut
-- plus ouvrir de session pour faire un `signOut`. Voir docs/ACCOUNTS.md.
--
-- Additive : à appliquer AVANT de déployer le back qui appelle la fonction.
-- Aucune donnée modifiée par la migration.
--
-- La session est SUPPRIMÉE, comme le fait GoTrue à la déconnexion : ses jetons
-- de rafraîchissement partent en cascade. Les jetons push de cette session
-- sont révoqués. Un jeton introuvable ne supprime rien.
--
-- `security definer` : ni PostgREST ni le rôle service n'ont accès au schéma
-- `auth`. Le jeton n'est passé qu'en paramètre, et n'est écrit nulle part.

create or replace function public.revoke_session_by_refresh_token(p_token text)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_session uuid;
begin
  select r.session_id into v_session from auth.refresh_tokens r where r.token = p_token;
  if v_session is null then
    return false;
  end if;

  update public.account_push_tokens
     set revoked_at = now(), revoked_reason = 'signed_out'
   where auth_session_id = v_session and revoked_at is null;
  delete from auth.sessions where id = v_session;
  return true;
end;
$$;

revoke all on function public.revoke_session_by_refresh_token(text) from public, anon, authenticated;
grant execute on function public.revoke_session_by_refresh_token(text) to service_role;
