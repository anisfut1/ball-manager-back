# Comptes de l'espace licencié

Depuis novembre 2026, chaque personne (joueur, parent, coach…) peut avoir son
propre compte, email + mot de passe, sur le web comme dans l'app iOS (exigence
App Store : un compte par utilisateur, et sa suppression depuis l'app).

Un compte suit un ou plusieurs licenciés, et un licencié peut être suivi par
plusieurs comptes (le père, la mère, l'enfant). Tous les comptes liés ont les
mêmes droits sur la fiche ; les droits staff (coach, responsable tables,
admin) restent dans `membership_roles`.

Les liens personnels (`X-Personal-Link-Token`) et les sessions d'appareil
(`bmd_…`) restent acceptés pendant la transition.

## Création de compte et connexion

Tout passe par l'API (aucune clé Supabase dans l'app) :

| Route | Rôle |
|---|---|
| `POST /v1/account/sign-up` | Crée le compte (ou reprend une création inachevée) et envoie un code à 6 chiffres. Même réponse si l'adresse a déjà un compte (un email « tu as déjà un compte » part alors à cette adresse). |
| `POST /v1/account/sign-up/resend` | Renvoie un code. |
| `POST /v1/account/sign-up/verify` | Vérifie le code, confirme l'adresse et ouvre la session. |
| `POST /v1/account/sign-in` | Email + mot de passe. `EMAIL_NOT_CONFIRMED` tant que le code n'a pas été saisi. |
| `POST /v1/account/refresh` | Nouveau jeton d'accès. |
| `POST /v1/account/sign-out` | Ferme la session de ce jeton de rafraîchissement ([Déconnexion](#déconnexion)). |
| `POST /v1/account/password-reset` | Mot de passe oublié (email avec lien vers `/bienvenue`). |

Le code est envoyé par nos emails (Resend), jamais par l'email Supabase par
défaut. Il n'est stocké que haché dans `app_metadata`, expire en 30 minutes,
et 5 essais faux le bloquent. Aucun mot de passe, code ni jeton n'est
journalisé.

## Déconnexion

`POST /v1/account/sign-out`, corps `{ "refreshToken": "…" }`, sans jeton
d'accès. Ferme la session de CE jeton, et elle seule : les autres appareils du
compte restent connectés. Ses notifications push s'arrêtent avec elle.

| Réponse | Sens | Ce que fait l'app |
|---|---|---|
| 204 | Session fermée, ou qui n'existait plus. | Efface ses jetons. |
| 400 `INVALID_REFRESH_TOKEN` | Chaîne que Supabase n'a pas pu émettre. | Efface ses jetons, ne réessaie pas. |
| 400 `BAD_REQUEST` | Corps invalide. | Corriger la requête. |
| 429 `RATE_LIMITED` | Trop d'appels (60 par minute et par IP, ou limite de Supabase). | Réessaie plus tard. |
| 503 `SIGN_OUT_UNAVAILABLE` | Fermeture non confirmée. La réponse peut prendre une trentaine de secondes. | Garde le jeton et réessaie plus tard. |

Selon la réponse de Supabase au rafraîchissement du jeton :

- accepté : `signOut` de portée `local` sur la session obtenue, puis 204 ;
- `session_not_found`, `refresh_token_not_found` : 204 ;
- `refresh_token_already_used`, `session_expired` : la fonction
  `revoke_session_by_refresh_token` supprime la session en base et révoque ses
  jetons push, puis 204. Si la fonction échoue : 503 ;
- toute autre erreur : 503 (400 pour `validation_failed`, 429 pour une limite de débit).

Limites :

- Supabase efface au bout d'environ 24 h les jetons de rafraîchissement déjà
  échangés (format v1). Un jeton plus ancien donne alors
  `refresh_token_not_found` : la route répond 204 alors que la session peut
  encore exister. L'app doit envoyer son jeton le plus récent.
- La fonction cherche le jeton dans `auth.refresh_tokens`. Au format v2 des
  jetons Supabase, elle ne le trouve pas et ne supprime rien : à revoir avant
  d'activer ce format.

Mise en production : appliquer la migration
`20261210090000_revoke_session_by_refresh_token.sql` AVANT de déployer l'API.

## Rattacher un licencié

Après la recherche du nom, `POST /v1/public/clubs/{slug}/account/links`. Le
lien est **actif tout de suite** avec une preuve (`personal_link`, ou
`email_match` si l'adresse VÉRIFIÉE du compte est connue sur la fiche). Sans
preuve (`request`), il reste **`pending`** jusqu'à la validation du club, qui
le passe en source `admin`. Un lien personnel d'une autre personne est refusé
(`TOKEN_MISMATCH`).

**Un lien non validé n'ouvre rien** : le compte voit ce que voit un visiteur
anonyme, y compris sur la fiche demandée. Les routes personnelles répondent
`403 LINK_REQUIRES_CLUB_VALIDATION`, aucune notification n'est envoyée, et
`GET …/account` ne renvoie que le prénom et l'initiale (`status: "pending"`,
`teamId: null`). La contrainte `account_licencie_links_request_not_active`
interdit `request` + `active` (migration
`20261211120000_liens_request_sans_acces.sql`, à appliquer AVANT l'API).

Le club garde la main après coup (`/v1/clubs/{clubId}/account-links`,
club_admin ou correspondant) :

- `DELETE /{linkId}` **retire un rattachement** : statut `refused`, l'accès est
  coupé et le compte ne peut plus le redemander (`LINK_REMOVED_BY_CLUB`) ;
  l'admin peut le rétablir par `POST /{linkId}/accept` ;
- `POST /{linkId}/remove-account` **retire le compte du club** : tous ses
  rattachements du club passent à `refused`, ses jetons push du club sont
  effacés ; s'il ne suit plus personne ailleurs et n'est membre d'aucun club,
  le compte Auth est supprimé (`accountDeleted: true`). Un admin ne peut pas
  se retirer lui-même.

Autres preuves : `POST …/account/links/device-session` reprend les personnes
d'une session d'appareil de l'app d'avant les comptes ; une invitation d'un
proche déjà lié (`POST …/account/invites`, lien à partager valable 7 jours, à
usage unique, code dans le fragment `#…` de l'URL) rend le lien actif à
l'acceptation (`POST …/account/invites/accept`).

## Droits

`licencieFromRequest` (`src/modules/public/credential.ts`) accepte en premier
`Authorization: Bearer <JWT>` : la personne active est choisie par `X-BM-As`
parmi les licenciés VALIDÉS du compte dans ce club (le premier par défaut).
Un lien en attente ou refusé ne donne aucun droit ; le lien d'un club n'en
donne aucun dans un autre.

## Notifications

`PUT …/account/push-token` enregistre le jeton push de l'appareil (`platform` : `ios` par défaut, ou `android`) pour le
compte. À l'envoi, les destinataires (des licenciés) sont résolus vers tous
les comptes qui les suivent avec un lien validé : le père et la mère reçoivent
la convocation.

Le jeton est enregistré avec la session Supabase (`session_id` du JWT) et
n'est utilisé que tant qu'elle existe (fonction `account_push_targets`,
migration `20261209140000_account_push_session.sql`) : mot de passe changé,
déconnexion de toutes les sessions (le web), compte supprimé ou banni coupent
l'envoi. Un jeton sans session (enregistré avant) reste envoyable 30 jours
après son dernier enregistrement. Si cette lecture échoue, la notification
reste en file et rien n'est envoyé.

À la déconnexion, l'app doit appeler `POST /v1/account/sign-out` : retirer
seulement le jeton push laisse la session ouverte, et une déconnexion faite
hors ligne laisse alors le téléphone recevoir tant que l'appel n'est pas passé.

## Suppression

`DELETE /v1/public/clubs/{slug}/account` supprime l'utilisateur Auth et, en
cascade, ses liens et jetons push. Les fiches sportives restent au club et
les autres comptes de la famille ne sont pas touchés. Un compte
`club_admin` actif dans **n'importe quel** club est refusé (403
`ADMIN_ACCOUNT`, message actionnable) : un autre administrateur doit d'abord
lui retirer le rôle. Un auteur de dérogations peut se supprimer : ses demandes
et propositions restent, le lien vers le compte passe à `null` et le nom
affiché est conservé (`on delete set null`).

## Tables

`account_licencie_links`, `account_invites`, `account_push_tokens` (migration
`20261127180000_user_accounts.sql`) : RLS activée, accès par l'API (rôle
service) ; un compte connecté peut seulement lire ses propres liens.
