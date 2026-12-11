# Vue publique des matchs (sans compte)

Retour du club, 2026-09-29 : "je veux une vue publique avec toutes les infos
en vue directe, sans les boutons etc, en gros sans les fonctions admin, et
sans compte, en libre service" — la page `/c/{clubSlug}/matchs` existante
exige une session Supabase. Ce module expose exactement les mêmes données
(calendrier des matchs + fiche détaillée de chaque match) sans authentification
d'aucune sorte.

## Différence avec `PUBLIC_TABLE_ACCESS.md`

Le module Tables de marque (auto-affectation) a besoin d'une identité
personnelle (un jeton par licencié). Celui-ci n'en a **aucun besoin** : il
n'y a rien à posséder, seulement à consulter. Il n'y a donc :

- aucun jeton (`?token=`) ;
- aucun `localStorage` côté frontend ;
- aucune notion de "qui es-tu" — le club lui-même (via son `slug`) est la
  seule chose résolue.

## Ce qui est exposé

Mêmes données que verrait un membre du club **non-admin** authentifié,
réutilisant EXACTEMENT le même moteur (`modules/matches/shared.ts`,
`modules/documents/shared.ts`) que les routes authentifiées — jamais une
divergence de comportement entre les deux :

- `GET /v1/public/clubs/{clubSlug}` — infos club minimales.
- `GET /v1/public/clubs/{clubSlug}/teams` — équipes (pour le filtre).
- `GET /v1/public/clubs/{clubSlug}/matches` — calendrier, mêmes filtres/
  pagination que `GET /v1/clubs/{clubId}/matches` (`period`, `from`/`to`,
  `teamId`, `homeAway`, `status`, `limit`/`offset`).
- `GET /v1/public/clubs/{clubSlug}/matches/{matchId}` — fiche complète :
  informations, composition, statistiques joueurs, officiels, statut
  e-Marque.
- `GET /v1/public/clubs/{clubSlug}/matches/{matchId}/documents` — liste des
  documents e-Marque (jamais l'URL de téléchargement, voir ci-dessous).
- `GET /v1/public/clubs/{clubSlug}/matches/{matchId}/derogation` — dernier
  état connu d'une dérogation FBI pour ce match, lecture seule.

Composition et statistiques incluent les noms des joueurs. Décision
explicite du club (2026-09-29) : ces informations sont déjà publiques via
les feuilles de match e-Marque de la FFBB — cette vue n'expose rien qui ne
soit pas déjà consultable ailleurs.

## Ce qui n'est JAMAIS exposé

- **Aucune URL de téléchargement de document original.** `documents[].downloadUrl`
  vaut toujours `null` sur ce routeur — `loadMatchDocuments(...)` est
  appelé avec `canDownload: false` en dur (jamais une variable), donc
  aucune URL signée n'est même générée. Déjà réservé à `club_admin` côté
  authentifié (§34 de la demande) ; ici, réservé à personne.
- **Aucune écriture.** Ce routeur n'a que des `GET` — pas de "Vérifier sur
  FBI", pas de création/réponse à une dérogation (`club_admin` uniquement,
  restent sur `/v1/clubs/{clubId}/matches/...`).
- Aucune donnée membre/rôle/FFBB credentials — seulement ce qu'un club
  publierait de toute façon.

## Flux iCal par équipe

`GET /v1/public/clubs/{clubSlug}/teams/{teamId}/calendar.ics` — à abonner dans un agenda
(Google, Apple, Outlook). Sans compte ; `Authorization` et `X-Personal-Link-Token` sont ignorés.

**Contenu** : les matchs datés de l'équipe depuis 30 jours (J-30), sans borne vers l'avenir,
200 au plus — mêmes matchs que la liste publique. Les matchs sans date sont omis. Durée fixe
de 2 h (aucune heure de fin en base). Lieu : le libellé de salle de la liste. `URL` et
`DESCRIPTION` pointent vers la fiche du match sur le web.

| Statut du match | `STATUS` | Préfixe du titre |
|---|---|---|
| `scheduled`, `played` | `CONFIRMED` | aucun |
| `cancelled` | `CANCELLED` | `[ANNULÉ] ` |
| `forfeit` | `CANCELLED` | `[FORFAIT] ` |
| `postponed` | `TENTATIVE` | `[REPORTÉ] ` |

**Cache** : `Cache-Control: public, max-age=900, s-maxage=3600, stale-while-revalidate=86400`.
Un changement d'horaire peut donc mettre un certain temps à apparaître, auquel s'ajoute le
rythme de rafraîchissement propre à chaque agenda.

**404 identique** pour un club inconnu ou suspendu, une équipe inconnue, un `teamId` invalide
ou l'équipe d'un autre club.

**Aucune donnée de personne** : ni joueurs, ni coachs, ni officiels, ni table de marque.

## Isolation multi-tenant

Comme `public-tables`, toute lecture passe par le client service role
(`resolvePublicClub`, `modules/public/club-resolver.ts` — partagé entre les
deux modules publics) : c'est le code applicatif, pas la RLS, qui garantit
qu'un visiteur ne voit jamais les données d'un autre club. Chaque requête
est manuellement scopée par `club.id` résolu depuis le `slug` de l'URL —
jamais son UUID (le slug seul figure dans le lien public).

## Frontend

`/public/{clubSlug}/matchs` (liste) et `/public/{clubSlug}/matchs/{matchId}`
(détail) côté ball-manager-web, réutilisant les mêmes composants d'affichage que la vue
authentifiée (`MatchTitle`, `HomeMatchesAgenda`, `DerogationCard`) avec
`isAdmin` figé à `false` — jamais un bouton d'action visible.

## Exposition des personnes (audit du 2026-12-09, P-1 / P-2)

Trois routes publiques renvoient des personnes : `GET /players/:id`, `GET /matches/:matchId`
et `GET /table-leaderboard`. Elles distinguent deux cas (`isClubViewer`, `src/modules/public/viewer.ts`).

**Visiteur du club** : réponse complète, inchangée. Il faut l'un de ces en-têtes, valide pour CE club :
- `Authorization: Bearer <JWT Supabase>` d'un compte avec un rattachement actif à preuve forte
  (`source` ≠ `request`) ou une adhésion active (admin) ;
- `Authorization: Bearer bmd_…` : session d'appareil (avec `X-BM-As: <licencieId>` pour choisir la personne) ;
- `X-Personal-Link-Token: <jeton>` : lien personnel valide, non révoqué, non échu.

`X-BM-As` seul ne prouve rien. Un jeton absent, invalide, expiré ou d'un autre club donne la version anonyme (jamais un 401).

Les photos des personnes reconnues dépendent en plus de l'âge et de l'équipe : voir [LICENCIES.md](LICENCIES.md#photos--qui-les-voit).

**Anonyme** : chaque personne est réduite à `firstName` + initiale (`lastName: "M."`), `photoUrl: null`.
- `licencieId` / `id` : conservé pour un majeur, `null` pour un mineur ou un âge inconnu (adversaires inclus).
  Majeur = `birth_date` connue et 18 ans révolus (fuseau du club) ; `birth_date` n'est jamais renvoyée.
- Fiche joueur : 404 identique à un identifiant inconnu pour un mineur ou un âge inconnu.
- Classement (TRANSITOIRE) : `licencie.id` est non nul dans le contrat publié ; un mineur anonyme reçoit un UUID
  aléatoire par requête, qui ne mène à aucune fiche. Passer à `null` quand l'app 1.0.6 et le web seront déployés.
- Recherche (`POST /licencies/search`) : inchangée (prénom + initiale + `id`, `no-store`) ; l'`id` sert au rattachement
  et n'ouvre plus aucune fiche de mineur.

**Cache** : visiteur → `Cache-Control: private, no-store` ; anonyme → `public, max-age=0, must-revalidate` ;
`Vary: Authorization, X-Personal-Link-Token, X-BM-As` dans les deux cas.
