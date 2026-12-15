import type { DbClient } from "../../db/client.js";
import { paths } from "../../links/links.js";
import { logError } from "../../logger.js";
import { localDateKey, localTimeKey, zonedWallClock } from "../../util/timezone.js";
import { staffLicencieIds } from "./hooks.js";
import { fetchAll, POLL_REMINDER_BODY, POLL_REMINDER_TITLE, TEAM_POLL_REMINDER_BODY } from "../polls/service.js";
import { recordReminder, reminderBlock, reminderStatus, type ReminderSubjectType } from "../reminders/service.js";
import { awaitingTrainingResponse } from "../reminders/training.js";
import { notify, type NotificationInput } from "./service.js";

/**
 * Rappels programmés (2026-12-04). Appelés par `/internal/cron/push`, donc
 * toutes les 15 min environ (relai GitHub Actions, docs/DEPLOYMENT.md) :
 * chaque rappel a une FENÊTRE (ex. « le match commence dans moins de 24 h »)
 * et une clé d'idempotence, si bien qu'il part une seule fois, au premier
 * passage dans la fenêtre. Rien n'est envoyé la nuit (heure du club).
 *
 * Textes sans nom (écran verrouillé). Jamais pour un match ou une séance
 * annulé, ni passé.
 *
 * Les rappels de réponse (sondage, convocation, entraînement) partagent les
 * limites des relances manuelles (module `reminders`) : jamais deux relances
 * à moins de 12 h d'intervalle, 3 au plus par sujet, automatiques comprises.
 * Quand l'un part, il laisse une ligne `automatic = true` dans l'historique.
 */

const HOUR = 3_600_000;
/** Aucun rappel avant 7 h ni à partir de 22 h, heure du club. */
export const QUIET_BEFORE_HOUR = 7;
export const QUIET_FROM_HOUR = 22;

/** Fenêtres, en heures avant le début. `min` évite un rappel absurde juste avant le coup d'envoi. */
export const REMINDER_WINDOWS = {
  convocationResponse: { max: 48, min: 3 },
  tableIncomplete: { max: 48, min: 3 },
  matchEve: { max: 24, min: 2 },
  tableEve: { max: 24, min: 3 },
  tableSoon: { max: 2.25, min: 0.5 },
  pollClosing: { max: 48, min: 2 },
  trainingResponse: { max: 24, min: 3 },
  trainingSoon: { max: 3, min: 0.75 },
} as const;

/** Convocation tout juste envoyée ou relancée par le coach : pas de rappel automatique par-dessus. */
const RECENT_CONTACT_MS = 12 * HOUR;

const within = (startsAt: string, now: Date, w: { max: number; min: number }) => {
  const delta = new Date(startsAt).getTime() - now.getTime();
  return delta <= w.max * HOUR && delta > w.min * HOUR;
};

export function isQuietHour(now: Date, timezone: string): boolean {
  const { hour } = zonedWallClock(now, timezone);
  return hour < QUIET_BEFORE_HOUR || hour >= QUIET_FROM_HOUR;
}

/** « aujourd'hui à 20:00 » / « demain à 10:30 », dans le fuseau du club. */
export function whenLabel(startsAt: string, now: Date, timezone: string): string {
  const start = new Date(startsAt);
  const sameDay = localDateKey(start, timezone) === localDateKey(now, timezone);
  return `${sameDay ? "aujourd'hui" : "demain"} à ${localTimeKey(start, timezone).slice(0, 5)}`;
}

interface MatchRow {
  id: string;
  team_id: string | null;
  match_datetime: string;
  is_home: boolean | null;
}
interface ConvocationRow {
  id: string;
  match_id: string;
  revision: number;
  sent_at: string | null;
  reminded_at: string | null;
}
interface RecipientRow {
  convocation_id: string;
  licencie_id: string;
  response: "PENDING" | "CONFIRMED" | "DECLINED";
  removed_at: string | null;
}
interface OccurrenceRow {
  id: string;
  team_id: string;
  starts_at: string;
}

/** Sujet d'une relance : son historique décide si le rappel part, et reçoit une ligne quand il part. */
interface PlannedSubject {
  subjectType: ReminderSubjectType;
  subjectId: string;
  teamId?: string | null;
  since?: string | null;
}
type Planned = Omit<NotificationInput, "clubId"> & { subject?: PlannedSubject };

async function matchReminders(db: DbClient, club: { id: string; timezone: string }, now: Date): Promise<Planned[]> {
  const horizon = new Date(now.getTime() + 48 * HOUR).toISOString();
  const { data: matchRows } = await db.from("matches").select("id, team_id, match_datetime, is_home, status").eq("club_id", club.id).eq("status", "scheduled").gt("match_datetime", now.toISOString()).lte("match_datetime", horizon);
  const matches = ((matchRows ?? []) as (MatchRow & { status: string })[]).filter((m) => m.match_datetime && m.status === "scheduled");
  if (matches.length === 0) return [];
  const matchIds = matches.map((m) => m.id);
  const out: Planned[] = [];

  // ── Convocations : sans réponse à J-2, puis rappel de match la veille ──
  const { data: convRows } = await db.from("match_convocations").select("id, match_id, revision, sent_at, reminded_at").eq("club_id", club.id).in("match_id", matchIds);
  const convocations = ((convRows ?? []) as ConvocationRow[]).filter((c) => c.revision > 0);
  const { data: recipientRows } = convocations.length
    ? await db.from("match_convocation_recipients").select("convocation_id, licencie_id, response, removed_at").eq("club_id", club.id).in("convocation_id", convocations.map((c) => c.id))
    : { data: [] };
  const recipients = ((recipientRows ?? []) as RecipientRow[]).filter((r) => !r.removed_at);
  const convocationByMatch = new Map(convocations.map((c) => [c.match_id, c]));

  const teamIds = [...new Set(matches.map((m) => m.team_id).filter((id): id is string => Boolean(id)))];
  const { data: rosterRows } = teamIds.length ? await db.from("licencies").select("id, team_id").eq("club_id", club.id).eq("active", true).in("team_id", teamIds) : { data: [] };
  const roster = (rosterRows ?? []) as { id: string; team_id: string }[];

  for (const match of matches) {
    const convocation = convocationByMatch.get(match.id);
    const convoked = convocation ? recipients.filter((r) => r.convocation_id === convocation.id) : [];

    if (convocation && within(match.match_datetime, now, REMINDER_WINDOWS.convocationResponse)) {
      const lastContact = Math.max(convocation.sent_at ? new Date(convocation.sent_at).getTime() : 0, convocation.reminded_at ? new Date(convocation.reminded_at).getTime() : 0);
      const waiting = convoked.filter((r) => r.response === "PENDING").map((r) => r.licencie_id);
      if (waiting.length > 0 && now.getTime() - lastContact > RECENT_CONTACT_MS) {
        out.push({
          kind: "RESPONSE_REMINDER",
          dedupeKey: `auto-convocation-reminder:${convocation.id}:r${convocation.revision}`,
          licencieIds: waiting,
          title: "Convocation sans réponse",
          body: "Tu n'as pas encore répondu à ta convocation. Confirme ta présence.",
          path: (slug) => paths.convocation(slug, match.id),
          subject: { subjectType: "match_convocation", subjectId: convocation.id, teamId: match.team_id, since: convocation.sent_at },
        });
      }
    }

    if (match.team_id && within(match.match_datetime, now, REMINDER_WINDOWS.matchEve)) {
      const players = convocation ? convoked.filter((r) => r.response !== "DECLINED").map((r) => r.licencie_id) : roster.filter((l) => l.team_id === match.team_id).map((l) => l.id);
      out.push({
        kind: "MATCH_REMINDER",
        dedupeKey: `match-reminder:${match.id}`,
        licencieIds: players,
        title: "Rappel de match",
        body: `Match ${whenLabel(match.match_datetime, now, club.timezone)}. Retrouve le lieu et l'heure de rendez-vous dans l'appli.`,
        path: (slug) => paths.match(slug, match.id),
      });
    }
  }

  // ── Table de marque (matchs à domicile) ──
  const home = matches.filter((m) => m.is_home === true);
  if (home.length > 0) {
    const homeIds = home.map((m) => m.id);
    const [{ data: assignmentRows }, { data: overrideRows }] = await Promise.all([
      db.from("table_assignments").select("match_id, role, licencie_id").eq("club_id", club.id).in("match_id", homeIds),
      db.from("match_referee_overrides").select("match_id, no_referee_needed").eq("club_id", club.id).in("match_id", homeIds),
    ]);
    const assignments = (assignmentRows ?? []) as { match_id: string; role: string; licencie_id: string }[];
    const noReferee = new Set(((overrideRows ?? []) as { match_id: string; no_referee_needed: boolean }[]).filter((o) => o.no_referee_needed).map((o) => o.match_id));
    let staff: string[] | null = null;

    for (const match of home) {
      const mine = assignments.filter((a) => a.match_id === match.id && !(a.role === "REFEREE" && noReferee.has(match.id)));
      const assigned = [...new Set(mine.map((a) => a.licencie_id))];
      const when = whenLabel(match.match_datetime, now, club.timezone);
      if (assigned.length > 0 && within(match.match_datetime, now, REMINDER_WINDOWS.tableEve)) {
        out.push({ kind: "TABLE_REMINDER", dedupeKey: `table-eve:${match.id}`, licencieIds: assigned, title: "Rappel table de marque", body: `Tu tiens la table de marque ${when}.`, path: (slug) => paths.tables(slug) });
      }
      if (assigned.length > 0 && within(match.match_datetime, now, REMINDER_WINDOWS.tableSoon)) {
        out.push({ kind: "TABLE_REMINDER", dedupeKey: `table-soon:${match.id}`, licencieIds: assigned, title: "Table de marque", body: `C'est bientôt : tu tiens la table de marque ${when}.`, path: (slug) => paths.tables(slug) });
      }
      const total = noReferee.has(match.id) ? 3 : 4;
      if (new Set(mine.map((a) => a.role)).size < total && within(match.match_datetime, now, REMINDER_WINDOWS.tableIncomplete)) {
        staff ??= await staffLicencieIds(db, club.id, ["public_admin", "public_coordinator"]);
        out.push({ kind: "TABLE_INCOMPLETE", dedupeKey: `table-incomplete:${match.id}`, licencieIds: staff, title: "Table de marque incomplète", body: `Il manque du monde à la table d'un match ${when}.`, path: (slug) => paths.tables(slug) });
      }
    }
  }
  return out;
}

async function trainingReminders(db: DbClient, club: { id: string; timezone: string }, now: Date): Promise<Planned[]> {
  const horizon = new Date(now.getTime() + 24 * HOUR).toISOString();
  const { data: occurrenceRows } = await db.from("training_occurrences").select("id, team_id, starts_at, status").eq("club_id", club.id).eq("status", "scheduled").gt("starts_at", now.toISOString()).lte("starts_at", horizon);
  const occurrences = ((occurrenceRows ?? []) as (OccurrenceRow & { status: string })[]).filter((o) => o.status === "scheduled");
  if (occurrences.length === 0) return [];

  const teamIds = [...new Set(occurrences.map((o) => o.team_id))];
  const [{ data: rosterRows }, { data: responseRows }] = await Promise.all([
    db.from("licencies").select("id, team_id").eq("club_id", club.id).eq("active", true).in("team_id", teamIds),
    db.from("training_responses").select("occurrence_id, licencie_id, response").eq("club_id", club.id).in("occurrence_id", occurrences.map((o) => o.id)),
  ]);
  const roster = (rosterRows ?? []) as { id: string; team_id: string }[];
  const responses = (responseRows ?? []) as { occurrence_id: string; licencie_id: string; response: string }[];
  const out: Planned[] = [];
  // Sans réponse : même règle que la relance manuelle (les coachs de l'équipe ne sont pas interrogés).
  const awaiting = await awaitingTrainingResponse(db, club.id, occurrences.filter((o) => within(o.starts_at, now, REMINDER_WINDOWS.trainingResponse)));

  for (const occurrence of occurrences) {
    const players = roster.filter((l) => l.team_id === occurrence.team_id).map((l) => l.id);
    const mine = responses.filter((r) => r.occurrence_id === occurrence.id);
    const absent = new Set(mine.filter((r) => r.response === "ABSENT").map((r) => r.licencie_id));
    const when = whenLabel(occurrence.starts_at, now, club.timezone);
    const path = (slug: string) => paths.training(slug, { id: occurrence.id, teamId: occurrence.team_id }, "family");

    if (within(occurrence.starts_at, now, REMINDER_WINDOWS.trainingResponse)) {
      out.push({
        kind: "TRAINING_RESPONSE_REMINDER",
        dedupeKey: `training-response:${occurrence.id}`,
        licencieIds: awaiting.get(occurrence.id) ?? [],
        title: "Présent ou absent ?",
        body: `Entraînement ${when} : indique au coach si tu seras là.`,
        path,
        subject: { subjectType: "training", subjectId: occurrence.id, teamId: occurrence.team_id },
      });
    }
    if (within(occurrence.starts_at, now, REMINDER_WINDOWS.trainingSoon)) {
      out.push({
        kind: "TRAINING_REMINDER",
        dedupeKey: `training-reminder:${occurrence.id}`,
        licencieIds: players.filter((id) => !absent.has(id)),
        title: "Rappel d'entraînement",
        body: `Entraînement ${when}.`,
        path,
      });
    }
  }
  return out;
}

/**
 * Sondages ouverts qui se terminent bientôt : relance des joignables sans réponse (si l'admin n'a pas désactivé `auto_remind`).
 *
 * Réouverture : la clé de déduplication reste `poll-auto:<id>`. Une relance déjà partie (ou en file) avant la
 * clôture ne repart donc pas après une réouverture, même avec une nouvelle date de fin ; une relance jamais
 * envoyée reste possible dans les 48 h avant la nouvelle fin.
 */
async function pollReminders(db: DbClient, club: { id: string; timezone: string }, now: Date): Promise<Planned[]> {
  const horizon = new Date(now.getTime() + REMINDER_WINDOWS.pollClosing.max * HOUR).toISOString();
  const { data: pollRows } = await db.from("club_polls").select("id, scope, status, auto_remind, closes_at, created_by_licencie_id").eq("club_id", club.id).eq("status", "sent").eq("auto_remind", true).gt("closes_at", now.toISOString()).lte("closes_at", horizon);
  const polls = ((pollRows ?? []) as { id: string; scope: "club" | "team"; status: string; auto_remind: boolean; closes_at: string; created_by_licencie_id: string | null }[]).filter((p) => p.status === "sent" && p.auto_remind && within(p.closes_at, now, REMINDER_WINDOWS.pollClosing));
  if (polls.length === 0) return [];
  const pollIds = polls.map((p) => p.id);
  const [recipients, responses] = await Promise.all([
    fetchAll((from, to) => db.from("club_poll_recipients").select("poll_id, licencie_id, reachable").eq("club_id", club.id).in("poll_id", pollIds).order("licencie_id").range(from, to), "Destinataires"),
    fetchAll((from, to) => db.from("club_poll_responses").select("poll_id, licencie_id").eq("club_id", club.id).in("poll_id", pollIds).order("licencie_id").range(from, to), "Réponses"),
  ]);
  const answered = new Set(responses.map((r) => `${r.poll_id}:${r.licencie_id}`));
  return polls.map((poll) => ({
    kind: "POLL_REMINDER" as const,
    dedupeKey: `poll-auto:${poll.id}`,
    // Sondage d'équipe : la fiche qui le signe répond comme les autres mais n'est jamais relancée.
    licencieIds: recipients
      .filter((r) => r.poll_id === poll.id && r.reachable && !answered.has(`${poll.id}:${r.licencie_id}`) && !(poll.scope === "team" && r.licencie_id === poll.created_by_licencie_id))
      .map((r) => r.licencie_id),
    title: POLL_REMINDER_TITLE,
    body: poll.scope === "team" ? TEAM_POLL_REMINDER_BODY : POLL_REMINDER_BODY,
    path: (slug: string) => paths.poll(slug, poll.id),
    subject: { subjectType: "club_poll" as const, subjectId: poll.id },
  }));
}

/** Un passage : calcule les rappels dus de chaque club actif et met en file ceux qui n'y sont pas déjà. */
export async function runReminders(db: DbClient, options: { now?: Date } = {}): Promise<{ clubs: number; queued: number }> {
  const now = options.now ?? new Date();
  const { data: clubRows } = await db.from("clubs").select("id, timezone, status").eq("status", "active");
  const clubs = (clubRows ?? []) as { id: string; timezone: string; status: string }[];
  let queued = 0;
  for (const club of clubs) {
    try {
      if (isQuietHour(now, club.timezone)) continue;
      const planned = [...(await matchReminders(db, club, now)), ...(await trainingReminders(db, club, now)), ...(await pollReminders(db, club, now))].filter((p) => p.licencieIds.length > 0);
      if (planned.length === 0) continue;
      // Déjà en file ou déjà envoyé : rien à refaire (et pas de connexion APNs ouverte pour rien).
      const { data: known } = await db.from("notification_outbox").select("dedupe_key").in("dedupe_key", planned.map((p) => p.dedupeKey));
      const seen = new Set(((known ?? []) as { dedupe_key: string }[]).map((k) => k.dedupe_key));
      for (const { subject, ...item } of planned) {
        if (seen.has(item.dedupeKey)) continue;
        if (subject) {
          // Après le contrôle d'idempotence : une relance récente (manuelle ou non) ou le quota atteint font sauter le rappel.
          const key = { clubId: club.id, subjectType: subject.subjectType, subjectId: subject.subjectId, since: subject.since };
          if (reminderBlock(await reminderStatus(db, key, now), now)) continue;
          await recordReminder(db, { ...key, teamId: subject.teamId, automatic: true, licencieIds: item.licencieIds, now });
        }
        await notify(db, { ...item, clubId: club.id });
        queued += 1;
      }
    } catch (error) {
      logError("Rappels push en erreur pour un club", error, { clubId: club.id });
    }
  }
  return { clubs: clubs.length, queued };
}
