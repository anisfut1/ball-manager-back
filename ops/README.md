# Outils `ops/`

Scripts lancés à la main, **hors** des fonctions Vercel. Aucun n'est importé par
l'API (`src/`). Les identifiants restent sur le poste qui les lance : jamais
dans un dépôt, un message ou un journal.

| Dossier | Commande | Statut | À quoi ça sert |
|---|---|---|---|
| `fbi-local-worker/` | `npm run fbi:local-worker` | **Production** | Worker FBI sur le Mac du club : e-Marque, dérogations, calendrier, et synchro FFBB (l'API FFBB refuse l'IP de Vercel depuis le 13/10/2026). Mêmes jobs et mêmes fonctions que Vercel. Service macOS automatique : `service/install.sh`. |
| `fbi-login-test/` | `npm run fbi:login-test` | Diagnostic | Une seule connexion FBI, sans base ni job, avec sonde réseau. Pour vérifier qu'un poste ou une IP accède à FBI. |
| `fbi-session-worker/` | `npm run fbi:worker`, `fbi:worker:ctl`, `fbi:probe` | Diagnostic | Test « session persistante » sur un VPS : une session FBI tient-elle dans le temps sans nouvelle connexion ? Ne touche pas au pipeline de production. |
| `fbi-proxy/` | `install.sh` (sur un VPS) | Optionnel | Proxy Squid à IP fixe vers `*.ffbb.com`, utilisé par l'API si `FBI_PROXY_URL` est défini (voir `docs/FBI.md`). |
| `emarque-debug/` | `npm run emarque:debug-licenses` | Diagnostic | Relit les zones « licence » des feuilles e-Marque mal lues, pour régler l'OCR. |
| `photos-rename/` | `npx tsx ops/photos-rename/run.ts` | Ponctuel (lot P-4.4) | Renomme les photos de licenciés envoyées avec un cache d'un an : nouvel objet (cache 1 h), fiche mise à jour, ancien supprimé. À blanc par défaut. Voir ci-dessous. |
| `docs/` | `npm run docs:routes` | Outil dev | Régénère `docs/API_ROUTES.md` depuis les routes réellement montées. À relancer après tout ajout ou retrait de route. |

Un nouvel outil ajouté ici doit avoir une ligne dans ce tableau, avec son statut.

## Renommer les photos (`photos-rename/`)

Depuis la racine du dépôt, avec Node 24. Plan Free : **aucune sauvegarde**,
l'ancien objet n'est supprimé qu'après vérification du nouveau.

1. Exporter les deux variables dans le terminal, **sans les écrire dans un
   fichier** (`read -s` évite aussi l'historique du shell) :

   ```bash
   export SUPABASE_URL="https://asihtbpfepdbafzcuosd.supabase.co"
   read -rs "SUPABASE_SERVICE_ROLE_KEY?Clé service_role : " && export SUPABASE_SERVICE_ROLE_KEY   # zsh
   ```

2. À blanc (aucune écriture). Attendu : 16 photos à traiter, 0 anomalie, 0 orphelin.

   ```bash
   npx tsx ops/photos-rename/run.ts --project-ref=asihtbpfepdbafzcuosd
   ```

3. Exécuter :

   ```bash
   npx tsx ops/photos-rename/run.ts --project-ref=asihtbpfepdbafzcuosd --execute --expected=16
   ```

4. Vérifier :
   - en base, plus aucune `photo_url` ne contient `/object/public/` :
     `select count(*) from licencies where photo_url like '%/object/public/%';` → 0 ;
   - sur le web, en admin, les photos s'affichent ;
   - l'en-tête `cache-control` d'une nouvelle URL signée indique `max-age=3600`.
5. Fermer le terminal, ce qui efface les variables.

**Garde-fous.** Le script s'arrête avant tout appel si l'hôte de `SUPABASE_URL`
n'est pas `<project-ref>.supabase.co`, et avant toute écriture si le nombre de
photos à traiter n'est pas `--expected`. La sortie ne contient que des comptes,
des identifiants de fiche et des codes. Code de sortie : `0` tout va bien, `1`
échec ou orphelin, `2` arguments, variables ou projet refusés.

**Après un échec**, relancer à blanc, puis `--execute` avec le nombre affiché.

| Code | Sens | Ancien objet |
|---|---|---|
| `telechargement`, `envoi`, `verification`, `mise-a-jour` | photo non renommée | intact |
| `mise-a-jour-incertaine` | la fiche n'a pas pu être relue ; les deux objets sont gardés | intact |
| `suppression-ancien` | fiche à jour, ancien objet resté | à supprimer à la main |
| `orphelin` | objet qu'aucune fiche ne référence (essai interrompu ou suppression en échec) | à supprimer à la main |
| `objet-absent`, `chemin-hors-fiche`, `cache-inattendu`, `type-non-pris-en-charge` | anomalie, fiche non traitée | intact |

**Supprimer un orphelin à la main** (le script ne le fait jamais) :

1. Relancer à blanc pour avoir les identifiants de fiche signalés.
2. Pour chacun, lire en base le fichier à **garder** :
   `select photo_url from licencies where id = '<id de la fiche>';`
3. Tableau de bord Supabase → Storage → `licencie-photos` → dossier du club →
   dossier de la fiche : supprimer les fichiers **autres** que celui de
   `photo_url` (si `photo_url` est vide, tous).
4. Relancer à blanc : « Objets orphelins : 0 ».

**Limite assumée.** Le renommage ne purge pas le cache du CDN : une copie de
l'ancienne adresse publique déjà en cache peut y rester jusqu'à son expiration.
Il garantit seulement que plus rien ne référence l'ancien chemin et que les
nouvelles URL signées ont un cache court.
