-- Groupes d'audience d'un sondage du club : « staff » (admins et coordinateurs)
-- et « coaches » (licenciés qui coachent au moins une équipe), cochés en plus
-- des catégories d'âge.
--
-- Colonne ajoutée avec une valeur par défaut vide : les sondages existants
-- n'ont aucun groupe et gardent exactement leur audience. La contrainte sur
-- `audience_type` ne change pas.
--
-- Compatible avec le code en place : rien n'est supprimé ni renommé.
-- À appliquer AVANT de déployer l'API qui l'écrit.

alter table public.club_polls
  add column audience_groups text[] not null default '{}'
  check (audience_groups <@ array['staff', 'coaches']::text[]);
