import { createHash } from "node:crypto";
import { formatTeamNameWithGender } from "../../util/team-name.js";

/**
 * Texte des notifications de changement de match. Jamais de donnée de
 * personne : équipe, adversaire, date, salle. Une valeur inconnue est omise
 * (jamais « null » ni « undefined »).
 */

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T/;

/** Instant ISO lisible (« dim. 17 janv. à 13:00 ») dans le fuseau du club ; `null` si la valeur n'est pas un instant ISO valide. */
export function formatMatchWhen(value: string | null | undefined, timezone: string): string | null {
  if (!value || !ISO_INSTANT.test(value)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat("fr-FR", { timeZone: timezone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")} à ${get("hour")}:${get("minute")}`;
}

/** « U15 (F) vs ADVERSAIRE » (l'adversaire n'apparaît que s'il est connu). */
export function matchHeadline(team: { name: string; sexe: "M" | "F" | null } | null, opponent: string | null | undefined): string {
  const teamLabel = team ? formatTeamNameWithGender(team.name, team.sexe) : "";
  const opponentLabel = opponent?.trim() ? `vs ${opponent.trim()}` : "";
  return [teamLabel, opponentLabel].filter(Boolean).join(" ") || "Match de ton équipe";
}

/** Match déplacé : « {équipe} vs {adversaire} : {nouvelle date}, {salle} ». */
export function movedBody(headline: string, when: string | null, venue: string | null | undefined): string {
  const tail = [when, venue?.trim() || null].filter(Boolean).join(", ");
  return tail ? `${headline} : ${tail}` : headline;
}

/** Match annulé, reporté ou forfait : « {équipe} vs {adversaire} du {date initiale} ». */
export function cancelledBody(headline: string, initialWhen: string | null): string {
  return initialWhen ? `${headline} du ${initialWhen}` : headline;
}

/**
 * Clé d'idempotence d'un changement de match, tirée de son CONTENU (même match,
 * mêmes champs, mêmes anciennes et nouvelles valeurs, même statut final) et non
 * de la synchro qui l'a vu : deux passages qui voient le même changement ne
 * notifient qu'une fois, A→B puis B→C notifie deux fois. 12 caractères
 * hexadécimaux : la clé reste sous les 64 octets de `apns-collapse-id`.
 */
export function matchChangeDedupeKey(matchId: string, status: string, diffs: readonly { field: string; oldValue?: string | null; newValue: string | null }[]): string {
  const changes = diffs
    .map((d) => `${d.field}:${d.oldValue ?? ""}→${d.newValue ?? ""}`)
    .sort()
    .join("|");
  const hash = createHash("sha256").update(`${changes}|status=${status}`).digest("hex").slice(0, 12);
  return `match-change:${matchId}:${hash}`;
}
