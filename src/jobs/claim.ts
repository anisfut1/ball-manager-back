import type { DbClient } from "../db/client.js";
import type { FbiJobRow } from "../db/types.js";

/**
 * `claim_next_fbi_job`/`claim_next_fbi_job_for_club` sont déclarées
 * `returns public.fbi_jobs` (une seule ligne composite, jamais `SETOF`) —
 * quand rien n'est disponible, la fonction PL/pgSQL fait `return null`,
 * mais un appel RPC sur une fonction à ligne unique renvoie TOUJOURS
 * exactement une ligne, y compris quand cette ligne EST null : PostgREST
 * la sérialise alors comme un objet dont CHAQUE colonne vaut `null`
 * (`{ id: null, club_id: null, ... }`), jamais un `null` JSON bare — confirmé
 * en production le 2026-09-24 via `select * from
 * claim_next_fbi_job_for_club(...)` directement. Sans ce garde-fou, le
 * *ligne fantôme* passait le test `!job` de `processJobBatch` (un objet
 * est toujours "truthy"), incrémentait `claimed` à tort et partait en
 * traitement avec un job aux champs tous `null` — la file ne se vidait
 * donc jamais (`claimed` ne retombait jamais à 0), et chaque appel RPC
 * "réclamait" un job fantôme en plus des vrais. `id === null` est le
 * même sentinel que la fonction SQL utilise déjà en interne
 * (`if claimed_job.id is null then return null`).
 */
function isPhantomRow(row: FbiJobRow | null): boolean {
  return row === null || row.id === null;
}

/**
 * Réclame le prochain job éligible via `claim_next_fbi_job` (FOR UPDATE
 * SKIP LOCKED côté Postgres, voir supabase/migrations/20260921110000_fbi_jobs.sql)
 * — c'est CETTE fonction SQL, jamais une logique applicative, qui garantit
 * qu'aucun job n'est traité deux fois, et qu'un club n'a jamais plus d'une
 * session FBI active simultanément quel que soit le nombre d'invocations
 * de Vercel Function en cours. `supabase` DOIT être le client service role
 * (§20 de la demande : la fonction reste service_role only, voir la
 * migration `20260921110040_fbi_jobs_execute_lockdown.sql`).
 */
export async function claimNextJob(supabase: DbClient, workerId: string): Promise<FbiJobRow | null> {
  const { data, error } = await supabase.rpc("claim_next_fbi_job", { p_worker_id: workerId });

  if (error) {
    throw new Error(`Réclamation d'un job FBI échouée : ${error.message}`);
  }

  return isPhantomRow(data) ? null : data;
}

/**
 * Variante scopée à UN club de `claimNextJob`, via `claim_next_fbi_job_for_club`
 * (supabase/migrations/20260924100000_fbi_jobs_claim_for_club.sql) — utilisée
 * par `POST /v1/clubs/:clubId/integrations/fbi/process-jobs` pour ne jamais
 * réclamer/traiter les jobs d'un autre club depuis une route `/v1/*`.
 */
export async function claimNextJobForClub(supabase: DbClient, clubId: string, workerId: string): Promise<FbiJobRow | null> {
  const { data, error } = await supabase.rpc("claim_next_fbi_job_for_club", { p_club_id: clubId, p_worker_id: workerId });

  if (error) {
    throw new Error(`Réclamation d'un job FBI (club) échouée : ${error.message}`);
  }

  return isPhantomRow(data) ? null : data;
}

/**
 * Prochain job `discover_emarque` dû d'un club, à traiter dans la session
 * FBI DÉJÀ ouverte par l'appelant (qui détient le job actif du club) — voir
 * supabase/migrations/20261006140000_fbi_discover_session_claim.sql.
 */
export async function claimNextDiscoverJobInSession(supabase: DbClient, clubId: string, workerId: string): Promise<FbiJobRow | null> {
  const { data, error } = await supabase.rpc("claim_next_discover_job_in_session", { p_club_id: clubId, p_worker_id: workerId });

  if (error) {
    throw new Error(`Réclamation d'un job e-Marque dans la session FBI échouée : ${error.message}`);
  }

  return isPhantomRow(data) ? null : data;
}

/** Jobs du worker local traités ailleurs (écritures FBI : `processWriteJobs`). */
const LOCAL_WRITE_TYPES = ["create_derogation", "respond_derogation"];

/**
 * Prochain job du worker local (ops/fbi-local-worker), sans passer par
 * `claim_next_fbi_job_for_club` (2026-12-08) : depuis le 21/11, FBI bloque
 * l'adresse du poste 4 à 5 h presque après chaque recherche de feuille
 * e-Marque (26 blocages sur 33, contre 1 sur 44 avant). Dérogations,
 * calendrier et licences passent donc d'abord, les feuilles en dernier, et
 * seulement quand le worker les permet (`includeEmarque`).
 */
export async function claimNextLocalJob(supabase: DbClient, clubId: string, workerId: string, options: { includeEmarque: boolean }): Promise<FbiJobRow | null> {
  // Jobs restés « claimed » après un arrêt brutal : remis en file (même appel que la fonction SQL).
  await (supabase.rpc as unknown as (fn: string) => PromiseLike<unknown>)("recover_stale_fbi_jobs").then(
    () => undefined,
    () => undefined,
  );
  const excluded = options.includeEmarque ? LOCAL_WRITE_TYPES : [...LOCAL_WRITE_TYPES, "discover_emarque"];
  const { data: candidates, error } = await supabase
    .from("fbi_jobs")
    .select("id, type, attempt_count, scheduled_at")
    .eq("club_id", clubId)
    .eq("status", "pending")
    .lte("scheduled_at", new Date().toISOString())
    .not("type", "in", `(${excluded.join(",")})`)
    .order("scheduled_at", { ascending: true })
    .limit(20);
  if (error) throw new Error(`Réclamation d'un job FBI (worker local) échouée : ${error.message}`);
  const ordered = orderLocalJobs((candidates ?? []) as { id: string; type: string; attempt_count: number }[]);
  for (const next of ordered) {
    const { data: claimed } = await supabase
      .from("fbi_jobs")
      .update({ status: "claimed", claimed_at: new Date().toISOString(), claimed_by: workerId, attempt_count: next.attempt_count + 1 })
      .eq("id", next.id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();
    if (claimed) return claimed as FbiJobRow;
  }
  return null;
}

/** Feuilles e-Marque en dernier, ordre d'arrivée conservé pour le reste. */
export function orderLocalJobs<T extends { type: string }>(jobs: readonly T[]): T[] {
  return [...jobs.filter((j) => j.type !== "discover_emarque"), ...jobs.filter((j) => j.type === "discover_emarque")];
}
