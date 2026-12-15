-- Titre court d'un sondage, en plus de sa question.
--
-- Colonne facultative côté base : les sondages existants n'ont pas de titre
-- (`null`) et restent lisibles. L'obligation du titre pour les nouveaux
-- sondages est portée par l'API.
--
-- Compatible avec le code en place : une colonne nullable ajoutée, rien n'est
-- supprimé ni renommé. À appliquer AVANT de déployer l'API qui l'écrit.

alter table public.club_polls
  add column title text
  check (title is null or char_length(btrim(title)) between 1 and 80);
