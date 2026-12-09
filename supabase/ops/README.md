# Scripts de maintenance (hors migrations)

Lancés À LA MAIN avec `psql`, jamais par `supabase db push`. Chacun a un aperçu en lecture seule puis une mise à jour transactionnelle : si le nombre de lignes modifiées n'est pas `expected_rows`, tout est annulé. Aucun nom ni e-mail n'est affiché. Nécessite `psql` 13 ou plus.

| Script | Effet |
|---|---|
| `backfill-email-match.sql` | liens `request` actifs vers une fiche staff, e-mail du compte vérifié = e-mail de la fiche → `email_match` |
| `backfill-email-match-all.sql` | liens `request` actifs vers une fiche NON staff, e-mail du compte vérifié = e-mail de la fiche → `email_match` |
| `backfill-club-validated.sql` | liens listés à la main (validés par le club) → `admin` |

```bash
psql "$DATABASE_URL" -v expected_rows=0 -f supabase/ops/backfill-email-match.sql   # aperçu ; N = nombre de lignes affichées
psql "$DATABASE_URL" -v expected_rows=N -f supabase/ops/backfill-email-match.sql   # mise à jour
```

Contexte : hotfix « rattachement sans preuve vers une fiche staff » (un lien `request` ne donne plus de droits staff).
