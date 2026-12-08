import type { DbClient } from "../db/client.js";
import type { FbiJobRow } from "../db/types.js";
import { logError, logInfo } from "../logger.js";
import { createDerogationWithVerification, noteOfficialResult, type CreateDerogationParams, type OfficialConversation } from "../modules/derogations/create-derogation.js";
import { respondWithVerification, type RespondToDerogationParams } from "../modules/derogations/respond-derogation.js";
import { finishFbiWriteJob, withVercelFbiSession, type FbiWriteResult } from "../modules/derogations/fbi-write-routing.js";
import { notifyDeferredDerogationOutcome } from "../modules/push/hooks.js";
import type { SharedFbiSession } from "./shared-session.js";

/**
 * Écriture FBI mise en file (`create_derogation` / `respond_derogation`) :
 * traitée par le worker du poste du club dans SA session, ou — s'il s'est
 * arrêté avant — par Vercel avec sa propre connexion. Jamais rejouée :
 * le résultat (succès ou message FBI) est rangé dans `result`, une erreur
 * inattendue passe le job en `failed`.
 */
/**
 * Nouvel essai automatique (rien d'envoyé, ou envoi incertain revérifié
 * avant tout renvoi) : FBI coupe souvent la connexion pendant des heures,
 * même depuis le poste du club (constaté les 06/12 et 08/12/2026 : 6 essais
 * en 10 min, puis abandon sans prévenir personne). Les essais s'espacent
 * donc (2, 4, 8, 16, 32 puis 60 min) pendant 24 h avant d'abandonner.
 */
const FIRST_RETRY_DELAY_MS = 2 * 60_000;
const MAX_RETRY_DELAY_MS = 60 * 60_000;
export const AUTO_RETRY_WINDOW_MS = 24 * 60 * 60_000;

/** Délai avant le prochain essai, ou `null` quand la fenêtre de 24 h est écoulée. */
export function nextRetryDelayMs(attemptCount: number, firstQueuedAt: Date, now: Date = new Date()): number | null {
  if (now.getTime() - firstQueuedAt.getTime() >= AUTO_RETRY_WINDOW_MS) return null;
  const exponent = Math.max(0, Math.min(attemptCount - 1, 10));
  return Math.min(FIRST_RETRY_DELAY_MS * 2 ** exponent, MAX_RETRY_DELAY_MS);
}

export const GAVE_UP_NOT_SENT_MESSAGE = {
  create_derogation: "Dérogation NON envoyée : FBI est resté injoignable pendant 24 h (rien n'a été enregistré sur FBI). Renvoie la demande depuis l'appli, ou dépose-la directement sur FBI.",
  respond_derogation: "Réponse NON envoyée : FBI est resté injoignable pendant 24 h (rien n'a été enregistré sur FBI). Réponds à nouveau depuis l'appli, ou directement sur FBI.",
} as const;

/** Au-delà, la personne qui a envoyé n'attend plus la réponse à l'écran : on la prévient par notification. */
const CALLER_WAIT_MS = 2 * 60_000;

export async function processDerogationWriteJob(supabase: DbClient, job: FbiJobRow, shared?: SharedFbiSession): Promise<FbiWriteResult | null> {
  const payload = (job.payload ?? {}) as { params?: Record<string, unknown>; conversation?: OfficialConversation | null; verifyFirst?: boolean; since?: string };
  const since = new Date(payload.since ?? job.created_at);
  await supabase.from("fbi_jobs").update({ status: "running", started_at: new Date().toISOString() }).eq("id", job.id);
  try {
    if (!payload.params || payload.params.clubId !== job.club_id) throw new Error("Données de l'envoi absentes ou d'un autre club.");
    const run = (session: SharedFbiSession): Promise<FbiWriteResult> =>
      job.type === "create_derogation"
        ? createDerogationWithVerification(supabase, session, payload.params as unknown as CreateDerogationParams, { since, verifyFirst: payload.verifyFirst === true })
        : respondWithVerification(supabase, session, payload.params as unknown as RespondToDerogationParams, { verifyFirst: payload.verifyFirst === true });
    let result: FbiWriteResult & { notSent?: boolean; verifyLater?: boolean } = shared ? await run(shared) : await withVercelFbiSession(supabase, job.club_id, "Écriture FBI en file", { jobId: job.id }, run);
    // Rien d'envoyé (FBI injoignable) ou envoi incertain à revérifier : la demande reste en file,
    // reprise par le poste du club ou Vercel — FBI relu avant tout renvoi (jamais de doublon).
    const notSent = "notSent" in result && result.notSent === true;
    const verifyLater = "verifyLater" in result && result.verifyLater === true;
    const retryDelay = notSent || verifyLater ? nextRetryDelayMs(job.attempt_count, since) : null;
    if (retryDelay !== null) {
      await supabase
        .from("fbi_jobs")
        .update({
          status: "pending",
          claimed_at: null,
          claimed_by: null,
          scheduled_at: new Date(Date.now() + retryDelay).toISOString(),
          last_error: result.message,
          payload: { ...payload, verifyFirst: payload.verifyFirst === true || verifyLater, since: since.toISOString() },
        })
        .eq("id", job.id);
      return null;
    }
    // Rien n'a pu partir en 24 h : un échec clair, jamais un « en attente » qui ne bouge plus.
    if (notSent) result = { outcome: "error", message: GAVE_UP_NOT_SENT_MESSAGE[job.type === "respond_derogation" ? "respond_derogation" : "create_derogation"] };
    // La conversation d'abord : quand l'appelant voit le job terminé, le message y est déjà.
    if (job.type === "create_derogation" && payload.conversation) await noteOfficialResult(supabase, job.club_id, payload.conversation, result, true);
    await finishFbiWriteJob(supabase, job.id, { outcome: result.outcome, message: result.message });
    if (job.type === "create_derogation" && !payload.conversation && Date.now() - new Date(job.created_at).getTime() > CALLER_WAIT_MS) {
      await notifyDeferredDerogationOutcome(supabase, { clubId: job.club_id, jobId: job.id, outcome: result.outcome });
    }
    logInfo("Écriture FBI traitée", { jobId: job.id, type: job.type, outcome: result.outcome, via: shared ? "worker local" : "vercel" });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : "Erreur interne.";
    logError("Écriture FBI en file : échec", error, { jobId: job.id, type: job.type });
    if (job.type === "create_derogation" && payload.conversation) {
      await noteOfficialResult(supabase, job.club_id, payload.conversation, { outcome: "error", message }, true).catch(() => undefined);
    }
    await finishFbiWriteJob(supabase, job.id, { failed: message });
    return null;
  }
}
