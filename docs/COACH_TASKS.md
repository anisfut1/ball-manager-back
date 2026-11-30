# Checklist hebdomadaire des coachs

Les admins du club (`club_admin`) affectent des tâches aux coachs ; chaque coach
retrouve « Ma checklist de la semaine » sur l'accueil de l'espace licencié et
coche ce qui est fait.

## Règles

- **Coachs** : licenciés actifs cochés « Coach » dans Joueurs (`public_coach`).
- **Semaine** : du lundi au dimanche, dans le fuseau du club ; désignée par
  son lundi (`AAAA-MM-JJ`).
- **Affectation** : un coach précis (`licencieId`) ou tous les coachs
  (`licencieId: null`, y compris ceux ajoutés plus tard). Une tâche affectée
  à un coach précis reste visible pour lui même s'il n'est plus coché « Coach ».
- **Récurrence** :
  - `once` : apparaît à partir de sa semaine et reste (marquée « en retard »)
    jusqu'à ce que le coach la coche ; ensuite seulement dans la semaine où il
    l'a cochée.
  - `weekly` : chaque semaine.
  - `biweekly` : une semaine sur deux à partir de la semaine de départ.
  - `monthly` : la première semaine du mois (lundi entre le 1er et le 7).
- Pour une tâche de tous les coachs, chacun coche pour lui-même.
- Un coach peut cocher / décocher la semaine en cours ou une semaine passée,
  jamais une semaine à venir.

## Données

`coach_tasks` (la tâche) et `coach_task_completions` (une ligne par coach et
par semaine cochée, unique `(task_id, licencie_id, week_start)`). RLS activée
sans politique : lecture / écriture par l'API (clé de service) uniquement,
toujours filtrée par `club_id`.

## Routes

| Route | Qui |
|---|---|
| `GET /v1/clubs/{clubId}/coach-tasks?week=` | admin : tâches + état par coach |
| `POST /v1/clubs/{clubId}/coach-tasks` | admin : créer |
| `PATCH /v1/clubs/{clubId}/coach-tasks/{taskId}` | admin : modifier |
| `DELETE /v1/clubs/{clubId}/coach-tasks/{taskId}` | admin : supprimer (et ses coches) |
| `GET /v1/public/clubs/{clubSlug}/coach-tasks?week=` | coach : sa checklist |
| `PUT /v1/public/clubs/{clubSlug}/coach-tasks/{taskId}/done` | coach : cocher (`{ week? }`) |
| `DELETE /v1/public/clubs/{clubSlug}/coach-tasks/{taskId}/done?week=` | coach : décocher |

Côté coach, l'identité vient du compte, de la session d'appareil ou du lien
personnel (comme l'accueil personnel).
