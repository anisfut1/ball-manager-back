# Notifications push

Envoi direct à Apple (APNs), sans service tiers. Code : `src/modules/push/`.
Les destinataires sont toujours des **licenciés** ; les appareils (sessions
d'appareil et comptes qui suivent ces licenciés) sont résolus au moment de
l'envoi. Sans clé APNs sur le serveur, rien n'est mis en file.

## Plateformes

Les jetons portent leur plateforme (`ios` ou `android`). Seuls les jetons iOS
sont envoyés (APNs). Les jetons Android sont enregistrés mais pas encore
envoyés (FCM à venir) : ni envoi, ni révocation, ni nouvel essai, et la
notification de test répond `not_configured`.

Règles communes :

- textes courts et **sans nom** (ils s'affichent sur l'écran verrouillé) ;
- celui qui fait l'action n'est jamais notifié de sa propre action ;
- jamais pour un match ou une séance passé, annulé ou reporté ;
- une clé d'idempotence (`dedupe_key`) par notification : pas de doublon.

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
