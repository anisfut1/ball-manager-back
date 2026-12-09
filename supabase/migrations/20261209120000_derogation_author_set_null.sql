-- Suppression de compte : un auteur de dérogation ne bloque plus la suppression.
--
-- Avant : `created_by_user_id` / `proposed_by_user_id` étaient en `on delete
-- restrict`, donc supprimer le compte d'un auteur renvoyait une erreur SQL
-- (HTTP 500). Désormais le lien vers `auth.users` passe à `null` ; l'historique
-- est conservé et le nom reste lisible (`requester_display_name`,
-- `proposed_by_display_name` : instantanés pris à la création).
--
-- Aucune donnée n'est modifiée : seules les deux clés étrangères changent.
-- Les colonnes sont déjà nullables (20261001150000).
--
-- RETOUR EN ARRIÈRE (à lancer à la main, ce n'est pas une migration) :
--   alter table public.derogation_requests
--     drop constraint derogation_requests_created_by_user_id_fkey,
--     add constraint derogation_requests_created_by_user_id_fkey
--       foreign key (created_by_user_id) references auth.users (id) on delete restrict;
--   alter table public.derogation_proposals
--     drop constraint derogation_proposals_proposed_by_user_id_fkey,
--     add constraint derogation_proposals_proposed_by_user_id_fkey
--       foreign key (proposed_by_user_id) references auth.users (id) on delete restrict;
-- Condition de validité : sans danger à tout moment (les lignes déjà à `null`
-- restent valides, `restrict` ne vérifie que les suppressions futures). Mais les
-- auteurs déjà supprimés ne reviennent pas : le `null` est définitif.

alter table public.derogation_requests
  drop constraint derogation_requests_created_by_user_id_fkey,
  add constraint derogation_requests_created_by_user_id_fkey
    foreign key (created_by_user_id) references auth.users (id) on delete set null;

alter table public.derogation_proposals
  drop constraint derogation_proposals_proposed_by_user_id_fkey,
  add constraint derogation_proposals_proposed_by_user_id_fkey
    foreign key (proposed_by_user_id) references auth.users (id) on delete set null;
