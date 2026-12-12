import type { DbClient } from "../db/client.js";
import type { FbiJobRow } from "../db/types.js";
import { getFbiCredentials } from "../integrations/fbi/credentials-store.js";
import { BrowserFbiClient, type BrowserFbiSession } from "../integrations/fbi/browser-client.js";
import { launchServerlessBrowser } from "../integrations/fbi/browser-launcher.js";
import type { Browser } from "playwright-core";
import type { SharedFbiSession } from "./shared-session.js";
import { classifyFbiLoginStatus, FbiError } from "../integrations/fbi/errors.js";
import { reconcileFbiSchedule, type OurMatchForReconciliation } from "../integrations/fbi/schedule-reconciliation.js";
import { nextErrorBackoffSeconds } from "./backoff.js";
import { getEnv } from "../config/env.js";
import { logError, logInfo } from "../logger.js";
import { notifyMatchChange } from "../modules/push/hooks.js";

async function rescheduleJob(supabase: DbClient, job: FbiJobRow, delaySeconds: number, lastError: string | null): Promise<void> {
  await supabase
    .from("fbi_jobs")
    .update({ status: "pending", scheduled_at: new Date(Date.now() + delaySeconds * 1000).toISOString(), last_error: lastError })
    .eq("id", job.id);
}

async function failJob(supabase: DbClient, job: FbiJobRow, message: string): Promise<void> {
  await supabase.from("fbi_jobs").update({ status: "failed", finished_at: new Date().toISOString(), last_error: message }).eq("id", job.id);
}

async function recordLoginOutcome(supabase: DbClient, clubId: string, success: boolean, message: string | null): Promise<void> {
  const now = new Date().toISOString();
  await supabase.from("fbi_integration_status").upsert(
    { club_id: clubId, configured: true, last_login_at: now, last_login_success: success, last_job_at: now, last_job_status: success ? "success" : "error", last_error: success ? null : message, updated_at: now },
    { onConflict: "club_id" },
  );
}

/** Clé stable d'une anomalie, pour rapprocher un résultat de rapprochement fraîchement calculé aux lignes déjà ouvertes en base (voir la contrainte fbi_schedule_discrepancies_unique_open, même logique côté application). */
function discrepancyKey(d: { divisionCode: string | null; numero: string | null; kind: string; fieldName: string | null }): string {
  return [d.divisionCode ?? "", d.numero ?? "", d.kind, d.fieldName ?? ""].join("::");
}

/**
 * Traite un job `reconcile_schedule` : login FBI (navigateur, voir
 * browser-client.ts), récupère TOUT le calendrier FBI du club, le compare
 * aux rencontres déjà synchronisées FFBB (`reconcileFbiSchedule`, fonction
 * pure), puis journalise les anomalies dans `fbi_schedule_discrepancies`.
 *
 * Revirement du 2026-09-27 (demande du club : "FBI doit emporter sur FFBB
 * car les vraies infos proviennent de FBI") : pour chaque anomalie
 * `kind: "mismatch"` (date/heure ou salle — les deux seuls champs comparés,
 * voir schedule-reconciliation.ts), la correction FBI est désormais écrite
 * directement dans `matches` (jamais pour `missing_in_ffbb`/`missing_in_fbi`,
 * qui restent des anomalies à traiter manuellement — FBI seul n'a pas assez
 * d'information pour créer/compléter un match).
 *
 * Un seul job PAR CLUB (jamais par match, contrainte
 * fbi_jobs_unique_pending_reconcile_schedule) — déclenché à la demande
 * (bouton admin) pour l'instant, voir POST .../fbi/reconcile-schedule.
 */
export async function processReconcileScheduleJob(supabase: DbClient, job: FbiJobRow, shared?: SharedFbiSession): Promise<boolean> {
  let browser: Browser | null = null;
  let client: BrowserFbiClient;
  let session: BrowserFbiSession;
  if (shared) {
    ({ client, session } = shared);
  } else {
    const credentials = await getFbiCredentials(supabase, job.club_id);
    if (!credentials) {
      await failJob(supabase, job, "Aucun identifiant FBI enregistré pour ce club.");
      return false;
    }

    browser = await launchServerlessBrowser();
    client = new BrowserFbiClient({ baseUrl: getEnv().FBI_BASE_URL, browser });

    try {
      session = await client.login(credentials);
      await recordLoginOutcome(supabase, job.club_id, true, null);
    } catch (error) {
      const status = classifyFbiLoginStatus(error);
      const message = error instanceof FbiError ? error.message : "Connexion FBI impossible.";
      await recordLoginOutcome(supabase, job.club_id, false, message);

      if (status === "INVALID_CREDENTIALS" || status === "AUTH_FLOW_CHANGED") {
        await failJob(supabase, job, message);
      } else if (job.attempt_count >= job.max_attempts) {
        await failJob(supabase, job, `Connexion FBI en échec après ${job.attempt_count} tentatives : ${message}`);
      } else {
        await rescheduleJob(supabase, job, nextErrorBackoffSeconds(job.attempt_count), message);
      }

      logError("Job reconcile_schedule : connexion FBI échouée", error, { clubId: job.club_id, jobId: job.id, loginStatus: status });
      await browser?.close();
      return false;
    }
  }

  try {
    const fbiRows = await client.fetchScheduleRows(session);

    const { data: matches, error: matchesError } = await supabase
      .from("matches")
      .select("id, numero, match_datetime, venue_raw_label, status, competition_id, team_id, opponent_name")
      .eq("club_id", job.club_id);
    if (matchesError) throw new Error(`Lecture des rencontres du club échouée : ${matchesError.message}`);

    const competitionIds = Array.from(new Set((matches ?? []).map((m) => m.competition_id).filter((id): id is string => Boolean(id))));
    const { data: competitions, error: competitionsError } =
      competitionIds.length > 0 ? await supabase.from("competitions").select("id, code").in("id", competitionIds) : { data: [], error: null };
    if (competitionsError) throw new Error(`Lecture des compétitions échouée : ${competitionsError.message}`);

    const codeByCompetitionId = new Map((competitions ?? []).map((c) => [c.id, c.code]));

    const ourMatches: OurMatchForReconciliation[] = (matches ?? []).map((m) => ({
      id: m.id,
      competitionCode: m.competition_id ? (codeByCompetitionId.get(m.competition_id) ?? null) : null,
      numero: m.numero,
      matchDatetime: m.match_datetime,
      venueRawLabel: m.venue_raw_label,
      status: m.status,
    }));

    const freshDiscrepancies = reconcileFbiSchedule(fbiRows, ourMatches);
    const freshByKey = new Map(freshDiscrepancies.map((d) => [discrepancyKey(d), d]));

    // FBI l'emporte sur FFBB pour un écart date/heure ou salle (demande du
    // club, 2026-09-27) : applique directement la correction sur `matches`.
    // Jamais pour missing_in_ffbb/missing_in_fbi (FBI seul n'a pas assez
    // d'information pour créer/compléter un match) — voir
    // schedule-reconciliation.ts#ScheduleDiscrepancyCorrection.
    let matchesCorrected = 0;
    const corrections = new Map<string, { patch: { match_datetime?: string; venue_raw_label?: string }; diffs: { field: string; oldValue: string | null; newValue: string | null }[] }>();
    for (const discrepancy of freshDiscrepancies) {
      if (discrepancy.kind !== "mismatch" || !discrepancy.matchId || !discrepancy.correction) continue;

      const patch = "matchDatetime" in discrepancy.correction ? { match_datetime: discrepancy.correction.matchDatetime } : { venue_raw_label: discrepancy.correction.venueRawLabel };

      const { error: correctionError } = await supabase.from("matches").update(patch).eq("id", discrepancy.matchId).eq("club_id", job.club_id);
      if (correctionError) throw new Error(`Correction FBI de la rencontre ${discrepancy.matchId} échouée : ${correctionError.message}`);
      matchesCorrected += 1;

      const correction = corrections.get(discrepancy.matchId) ?? { patch: {}, diffs: [] };
      Object.assign(correction.patch, patch);
      correction.diffs.push({ field: "match_datetime" in patch ? "match_datetime" : "venue_raw_label", oldValue: discrepancy.ffbbValue, newValue: discrepancy.fbiValue });
      corrections.set(discrepancy.matchId, correction);
    }

    // Un match déplacé par FBI est notifié comme s'il l'avait été par la FFBB :
    // une seule notification par match (date et salle ensemble), une fois toutes
    // les corrections écrites. Une erreur ici ne fait jamais échouer le job.
    for (const [matchId, correction] of corrections) {
      const before = (matches ?? []).find((m) => m.id === matchId);
      if (!before) continue;
      try {
        await notifyMatchChange(supabase, {
          clubId: job.club_id,
          matchId,
          teamId: before.team_id,
          matchDatetime: correction.patch.match_datetime ?? before.match_datetime,
          status: before.status,
          diffs: correction.diffs,
          opponentName: before.opponent_name,
          venueLabel: correction.patch.venue_raw_label ?? before.venue_raw_label,
        });
      } catch (error) {
        logError("Notification de changement de match (rapprochement FBI) échouée", error, { clubId: job.club_id, jobId: job.id, matchId });
      }
    }

    const { data: openRows, error: openRowsError } = await supabase
      .from("fbi_schedule_discrepancies")
      .select("id, division_code, numero, kind, field_name")
      .eq("club_id", job.club_id)
      .is("resolved_at", null);
    if (openRowsError) throw new Error(`Lecture des anomalies ouvertes échouée : ${openRowsError.message}`);

    const openByKey = new Map(
      (openRows ?? []).map((r) => [discrepancyKey({ divisionCode: r.division_code, numero: r.numero, kind: r.kind, fieldName: r.field_name }), r.id]),
    );

    const now = new Date().toISOString();
    let created = 0;
    let updated = 0;

    for (const [key, discrepancy] of freshByKey) {
      const existingId = openByKey.get(key);
      // Une anomalie "mismatch" vient d'être corrigée automatiquement
      // ci-dessus (FBI l'emporte) : journalisée puis immédiatement résolue,
      // jamais laissée "ouverte" comme si elle attendait encore une action
      // (demande du club, 2026-09-27 — voir `auto_corrected_at`, distingue
      // ce cas d'une résolution parce que l'anomalie a simplement disparu).
      const autoCorrected = discrepancy.kind === "mismatch" && discrepancy.correction !== null;

      if (existingId) {
        await supabase
          .from("fbi_schedule_discrepancies")
          .update({
            last_seen_at: now,
            ffbb_value: discrepancy.ffbbValue,
            fbi_value: discrepancy.fbiValue,
            fbi_opponent_name: discrepancy.fbiOpponentName,
            ...(autoCorrected ? { resolved_at: now, auto_corrected_at: now } : {}),
          })
          .eq("id", existingId);
        updated += 1;
      } else {
        await supabase.from("fbi_schedule_discrepancies").insert({
          club_id: job.club_id,
          match_id: discrepancy.matchId,
          division_code: discrepancy.divisionCode,
          numero: discrepancy.numero,
          kind: discrepancy.kind,
          field_name: discrepancy.fieldName,
          ffbb_value: discrepancy.ffbbValue,
          fbi_value: discrepancy.fbiValue,
          fbi_opponent_name: discrepancy.fbiOpponentName,
          detected_at: now,
          last_seen_at: now,
          resolved_at: autoCorrected ? now : null,
          auto_corrected_at: autoCorrected ? now : null,
        });
        created += 1;
      }
    }

    // Une anomalie précédemment ouverte que ce rapprochement ne revoit plus
    // (mismatch corrigé côté FFBB, rencontre désormais alignée) est résolue
    // automatiquement — jamais une résolution manuelle nécessaire pour une
    // anomalie qui ne se reproduit plus.
    const resolvedIds = (openRows ?? []).filter((r) => !freshByKey.has(discrepancyKey({ divisionCode: r.division_code, numero: r.numero, kind: r.kind, fieldName: r.field_name }))).map((r) => r.id);
    let resolved = 0;
    if (resolvedIds.length > 0) {
      await supabase.from("fbi_schedule_discrepancies").update({ resolved_at: now }).in("id", resolvedIds);
      resolved = resolvedIds.length;
    }

    const result = {
      fbiRowsFound: fbiRows.length,
      ourMatchesExamined: ourMatches.length,
      discrepanciesCreated: created,
      discrepanciesUpdated: updated,
      discrepanciesResolved: resolved,
      matchesCorrected,
    };
    await supabase.from("fbi_jobs").update({ status: "succeeded", finished_at: new Date().toISOString(), result }).eq("id", job.id);

    logInfo("Job reconcile_schedule réussi", { clubId: job.club_id, jobId: job.id, ...result });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (job.attempt_count >= job.max_attempts) {
      await failJob(supabase, job, message);
    } else {
      await rescheduleJob(supabase, job, nextErrorBackoffSeconds(job.attempt_count), message);
    }

    logError("Job reconcile_schedule en erreur", error, { clubId: job.club_id, jobId: job.id });
    return false;
  } finally {
    if (!shared) {
      await client.closeSession(session);
      await browser?.close();
    }
  }
}
