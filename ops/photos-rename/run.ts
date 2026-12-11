/**
 * Lancement de `rename.ts` sur le poste de l'exploitant (voir ops/README.md).
 * Les deux variables viennent de l'environnement du shell : aucun fichier
 * `.env` n'est lu, et `getEnv()` (qui exigerait d'autres secrets) n'est pas appelé.
 */
import { createClient } from "@supabase/supabase-js";
import type { Database } from "../../src/db/types.js";
import { main } from "./rename.js";

const REQUEST_TIMEOUT_MS = 30_000;

const timedFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

process.exitCode = await main({
  argv: process.argv.slice(2),
  env: process.env,
  createClient: (url, key) => createClient<Database>(url, key, { auth: { autoRefreshToken: false, persistSession: false }, global: { fetch: timedFetch } }),
  fetch: timedFetch,
  print: (line) => console.log(line),
});
