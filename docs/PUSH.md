# Notifications push

Envoi direct à Apple (APNs) et à Google (FCM HTTP v1), sans service tiers ni
SDK. Code : `src/modules/push/` (`apns.ts`, `fcm.ts`, `service.ts`).
Les destinataires sont toujours des **licenciés** ; les appareils (sessions
d'appareil et comptes qui suivent ces licenciés) sont résolus au moment de
l'envoi. Si ni APNs ni FCM ne sont configurés, rien n'est mis en file.

## Plateformes

Les jetons portent leur plateforme : `ios` part vers APNs, `android` vers FCM.
Un service non configuré écarte ses appareils : ni envoi, ni révocation, ni
nouvel essai. Titre, corps et chemin sont les mêmes des deux côtés (ils
viennent de la ligne de `notification_outbox`).

Dans un lot, les appareils iOS partent d'abord, un par un, puis les appareils
Android par groupes de 10 en parallèle.

## FCM (Android)

Trois variables, **tout ou rien** (une variable vide compte comme absente) :

| Variable | Contenu (fichier JSON du compte de service) |
|---|---|
| `FCM_PROJECT_ID` | `project_id` |
| `FCM_CLIENT_EMAIL` | `client_email` |
| `FCM_PRIVATE_KEY` | `private_key`, avec de vrais retours à la ligne ou des `\n` |

S'il en manque une, ou si la clé est illisible, FCM est « non configuré » : un
avertissement par instance, sans valeur, et iOS n'est pas touché.

**Jeton d'accès** : JWT RS256 signé avec la clé du compte de service, échangé
sur `https://oauth2.googleapis.com/token`. Gardé en mémoire seulement,
réutilisé jusqu'à 5 minutes avant son expiration, un seul échange à la fois.

**Message** : `notification` (titre, corps), `data.path` (seule clé : `title`,
`body` et `message` seraient interprétées par `expo-notifications`), priorité
`HIGH`, `ttl` 24 h, canal `vie-du-club`, `tag` = clé d'idempotence. Chaque appel
à Google est limité à 10 s.

### Classement des erreurs

D'après `error.details[].errorCode` (`google.firebase.fcm.v1.FcmError`) ; le
statut HTTP ne sert que si `errorCode` est absent. Références :
[ErrorCode](https://firebase.google.com/docs/reference/fcm/rest/v1/ErrorCode),
[codes d'erreur](https://firebase.google.com/docs/cloud-messaging/error-codes).

| Réponse | Effet |
|---|---|
| `UNREGISTERED` (404) | Jeton révoqué, motif `FCM:UNREGISTERED` |
| `INVALID_ARGUMENT` (400), ou 400 sans `errorCode` | Ni révocation ni nouvel essai, erreur journalisée |
| `SENDER_ID_MISMATCH` (403) | Idem : configuration à vérifier |
| 401, `THIRD_PARTY_AUTH_ERROR`, 403 `PERMISSION_DENIED` | Jeton d'accès oublié, nouvel essai |
| `QUOTA_EXCEEDED` (429), `INTERNAL` (500), `UNAVAILABLE` (503) | Nouvel essai |
| Délai dépassé, erreur réseau, réponse illisible, échec OAuth, code inconnu | Nouvel essai |

Aucune révocation sur un 404 sans `errorCode` : un `FCM_PROJECT_ID` mal saisi
révoquerait tous les appareils.

Limite : le nouvel essai suit le calendrier de l'outbox (1, 2, 4, 8 min). Il
n'attend pas `Retry-After`, ni le délai d'au moins une minute que Google
recommande après un `QUOTA_EXCEEDED` au-delà du premier essai.

## Nouveaux essais, pertes et doublons

- Dès qu'**un** appareil est servi, la notification est marquée `sent` et n'est
  plus réessayée, pour ne pas doubler chez les autres. **Un appareil en échec
  passager dans ce lot ne la recevra pas** (il n'y a pas de suivi par appareil) ;
  la raison reste dans `last_error`.
- Un nouvel essai (5 au plus) n'a lieu que si aucun appareil n'a été atteint.
  Un appel hors délai que le service avait pourtant accepté peut alors doubler.
- **Fonction interrompue pendant un envoi** (limite Vercel) : après 10 minutes,
  la ligne repasse en `pending` et **tous** les appareils sont resservis, y
  compris ceux déjà atteints, iOS compris.
- Sur Android, le `tag` remplace la notification encore affichée, mais le
  téléphone peut signaler de nouveau, ou la réafficher si elle a été balayée.

## Notification de test

Vers le seul appareil qui la demande : « cet iPhone » (APNs) ou « ce
téléphone » (FCM), sans `tag`. Service non configuré : `not_configured`.

## Tests manuels

1. Après la fusion, sans les variables FCM : sur iPhone, la notification de test
   arrive toujours.
2. Après l'ajout des trois variables dans Vercel et un redéploiement : iOS
   toujours bon, aucun avertissement FCM dans les logs.
3. Avec l'app Android 1.0.8 : test depuis le profil, toucher la notification app
   ouverte, en arrière-plan puis fermée ; vérifier l'arrêt après déconnexion.

## Règles de contenu

- textes courts et **sans nom** (ils s'affichent sur l'écran verrouillé) ;
- celui qui fait l'action n'est jamais notifié de sa propre action ;
- jamais pour un match ou une séance passé, annulé ou reporté ;
- une clé d'idempotence (`dedupe_key`) par notification : mise en file une
  seule fois (voir « Nouveaux essais, pertes et doublons »).

## Sur action (`service.ts`, `hooks.ts`)

| Événement | Destinataires | Type |
|---|---|---|
| Disponibilités demandées, relance du coach | Joueurs sans réponse | `AVAILABILITY_REQUEST`, `RESPONSE_REMINDER` |
| Convocation envoyée ou modifiée | Convoqués | `CONVOCATION_NEW`, `CONVOCATION_UPDATED` |
| Un convoqué décline | Coachs de l'équipe | `CONVOCATION_DECLINED` |
| Match déplacé, annulé, reporté (synchro FFBB) | Équipe | `MATCH_CHANGED`, `MATCH_CANCELLED` |
| Séance modifiée ou annulée | Équipe | `TRAINING_CHANGED`, `TRAINING_CANCELLED` |
| Désigné à la table par quelqu'un d'autre | Le désigné | `TABLE_ASSIGNED` |
| Retiré de la table, ou remplacé | L'ancien titulaire | `TABLE_REMOVED` |
| Désistement à la table | Administrateurs et coordinateurs | `TABLE_WITHDRAWN` |
| Désigné pour le lavage des maillots | Le désigné | `LAUNDRY_ASSIGNED` |
| Nouvelle tâche de coach | Le coach désigné, sinon tous les coachs | `COACH_TASK_NEW` |
| Demande de dérogation créée, nouveau créneau, dérogation FBI reçue | Coordinateurs (à défaut administrateurs) | `DEROGATION_REQUEST` |
| Message dans une demande de dérogation | L'autre partie | `DEROGATION_MESSAGE` |
| Suivi d'une demande de dérogation | Le demandeur | `DEROGATION_UPDATED` |
| Demande d'accès au club ou à une fiche | Administrateurs | `ACCESS_REQUEST` |

## Rappels programmés (`reminders.ts`)

Calculés à chaque passage de `/internal/cron/push` (relai GitHub Actions,
toutes les 15 min environ). Chaque rappel a une fenêtre avant le début et
part une seule fois, au premier passage dans la fenêtre. Rien entre 22 h et
7 h, heure du club.

| Rappel | Fenêtre avant le début | Destinataires |
|---|---|---|
| Convocation sans réponse | 48 h à 3 h | Convoqués sans réponse (sauf envoi ou relance du coach depuis moins de 12 h) |
| Table de marque incomplète | 48 h à 3 h | Administrateurs et coordinateurs |
| Rappel de match | 24 h à 2 h | Convoqués non absents ; sans convocation, toute l'équipe |
| Rappel de table | 24 h à 3 h, puis 2 h 15 à 30 min | Désignés à la table |
| Présent ou absent à l'entraînement | 24 h à 3 h | Joueurs sans réponse |
| Rappel d'entraînement | 3 h à 45 min | Équipe, sauf ceux qui ont répondu absent |

Les fenêtres sont dans `REMINDER_WINDOWS`.
