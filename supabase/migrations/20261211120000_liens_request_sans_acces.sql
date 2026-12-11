-- Rattachements sans preuve et appropriation de fiche.
--
-- ORDRE DE DÉPLOIEMENT : appliquer cette migration AVANT de déployer l'API
-- (la nouvelle API écrit `issued_via`). L'ancienne API reste compatible :
-- elle ignore la colonne, gère déjà `pending` et ne crée plus de lien
-- `request` actif.
-- EFFET IMMÉDIAT : les comptes qui n'ont que des liens `request` perdent
-- l'accès dès l'application. Le club passe la file de validation AVANT.

-- 1. Origine d'un lien personnel (null : lien émis avant cette migration).
alter table public.licencie_public_tokens
  add column issued_via text
  constraint licencie_public_tokens_issued_via_check
  check (issued_via in ('resend_known_email', 'admin_validation', 'admin_display'));

comment on column public.licencie_public_tokens.issued_via is
  'Chemin d''émission : renvoi à une adresse connue, demande validée par le club, ou affichage par un admin. Null : lien antérieur.';

-- 2. Les liens `request` encore actifs (d'avant la validation par le club) repassent en attente.
update public.account_licencie_links
   set status = 'pending', decided_at = null, decided_by = null
 where status = 'active' and source = 'request';

-- 3. Un lien sans preuve n'est jamais actif : la validation par le club le passe en source `admin`.
alter table public.account_licencie_links
  add constraint account_licencie_links_request_not_active
  check (not (status = 'active' and source = 'request'));

-- 4. Demandes de lien : l'ancien index (une seule demande en attente par FICHE)
-- permettait à un tiers d'occuper la place 14 jours et d'étouffer la demande du
-- vrai licencié. Désormais une par fiche ET par adresse ; toutes sont visibles
-- dans la file, et en valider une refuse les autres.
drop index public.licencie_claim_requests_one_pending;
create unique index licencie_claim_requests_one_pending_per_email
  on public.licencie_claim_requests (licencie_id, lower(requested_email))
  where status = 'pending';
