import type { DbClient } from "../../db/client.js";
import { paths } from "../../links/links.js";
import { cancelledBody, formatMatchWhen, matchChangeDedupeKey, matchHeadline, movedBody } from "./match-change-message.js";
import { notify } from "./service.js";

/**
 * Déclencheurs qui ne viennent pas d'une action du coach : changements
 * détectés par la synchro FFBB, séances modifiées / annulées. Textes courts
 * et sans nom (écran verrouillé) ; le détail est dans l'app.
 */

/** Joueurs actifs de l'équipe (leurs parents sont prévenus via les comptes liés à leur fiche ; les coachs qui ne jouent pas dans l'équipe sont ajoutés à part, voir `teamCoachIds`). */
async function teamLicencieIds(db: DbClient, clubId: string, teamId: string): Promise<string[]> {
  const { data } = await db.from("licencies").select("id").eq("club_id", clubId).eq("team_id", teamId).eq("active", true);
  return ((data ?? []) as { id: string }[]).map((l) => l.id);
}

/** Licenciés affectés à la table de marque de ce match. */
async function matchTableLicencieIds(db: DbClient, clubId: string, matchId: string): Promise<string[]> {
  const { data } = await db.from("table_assignments").select("licencie_id").eq("club_id", clubId).eq("match_id", matchId);
  return ((data ?? []) as { licencie_id: string }[]).map((a) => a.licencie_id);
}

/**
 * Qui est prévenu d'un changement de match : joueurs de l'équipe (et, via
 * leurs comptes liés, leurs parents), coachs de l'équipe, table de marque du
 * match, administrateurs et coordinateurs du club. Un licencié cumulant
 * plusieurs rôles n'apparaît qu'une fois (`notify` dédoublonne aussi les jetons).
 */
async function matchChangeRecipientIds(db: DbClient, clubId: string, matchId: string, teamId: string): Promise<string[]> {
  const groups = await Promise.all([teamLicencieIds(db, clubId, teamId), teamCoachIds(db, clubId, teamId), matchTableLicencieIds(db, clubId, matchId), staffLicencieIds(db, clubId, ["public_admin", "public_coordinator"])]);
  return [...new Set(groups.flat())];
}

/** Statuts qui annulent le match à sa date prévue : titre propre à chacun. */
const CALLED_OFF_TITLES: Record<string, string> = { cancelled: "Match annulé", postponed: "Match reporté", forfeit: "Match forfait" };

/**
 * Match à venir déplacé (date / heure / salle), annulé, reporté ou forfait,
 * quelle que soit la source (synchro FFBB, rapprochement FBI). Jamais pour un
 * score ni pour un match passé. `diffs` porte l'ancienne valeur quand elle
 * est connue ; `opponentName` / `venueLabel` sont relus du match s'ils ne
 * sont pas fournis.
 */
export async function notifyMatchChange(
  db: DbClient,
  input: {
    clubId: string;
    matchId: string;
    teamId: string | null;
    matchDatetime: string | null;
    status: string;
    diffs: readonly { field: string; oldValue?: string | null; newValue: string | null }[];
    /** Plus utilisé pour dédoublonner (la clé vient du contenu du changement) ; gardé pour les appelants existants. */
    syncRunId?: string;
    opponentName?: string | null;
    venueLabel?: string | null;
  },
  now: Date = new Date(),
): Promise<void> {
  if (!input.teamId || input.diffs.length === 0) return;
  const statusDiff = input.diffs.find((d) => d.field === "status");
  const calledOff = Boolean(statusDiff && input.status in CALLED_OFF_TITLES);
  const moved = input.diffs.some((d) => d.field === "match_datetime" || d.field === "venue_raw_label");
  if (!calledOff && !moved) return;
  if (!calledOff && (!input.matchDatetime || new Date(input.matchDatetime).getTime() <= now.getTime())) return;
  if (!calledOff && input.status !== "scheduled") return;
  const licencieIds = await matchChangeRecipientIds(db, input.clubId, input.matchId, input.teamId);

  const { data: club } = await db.from("clubs").select("timezone").eq("id", input.clubId).maybeSingle();
  const timezone = (club as { timezone: string | null } | null)?.timezone ?? null;
  const { data: team } = await db.from("teams").select("name, sexe").eq("club_id", input.clubId).eq("id", input.teamId).maybeSingle();
  let opponent = input.opponentName;
  let venue = input.venueLabel;
  if (opponent === undefined || venue === undefined) {
    const { data: match } = await db.from("matches").select("opponent_name, venue_raw_label").eq("club_id", input.clubId).eq("id", input.matchId).maybeSingle();
    const row = match as { opponent_name: string | null; venue_raw_label: string | null } | null;
    opponent ??= row?.opponent_name ?? null;
    venue ??= row?.venue_raw_label ?? null;
  }
  const headline = matchHeadline(team as { name: string; sexe: "M" | "F" | null } | null, opponent);
  const when = (value: string | null | undefined) => (timezone ? formatMatchWhen(value, timezone) : null);

  let title: string;
  let body: string;
  if (calledOff) {
    const initial = input.diffs.find((d) => d.field === "match_datetime")?.oldValue ?? input.matchDatetime;
    title = CALLED_OFF_TITLES[input.status]!;
    body = cancelledBody(headline, when(initial));
  } else {
    const newVenue = input.diffs.find((d) => d.field === "venue_raw_label")?.newValue ?? venue;
    title = "Match modifié";
    body = movedBody(headline, when(input.matchDatetime), newVenue);
  }
  await notify(db, {
    clubId: input.clubId,
    kind: calledOff ? "MATCH_CANCELLED" : "MATCH_CHANGED",
    dedupeKey: matchChangeDedupeKey(input.matchId, input.status, input.diffs),
    licencieIds,
    title,
    body,
    path: (slug) => paths.match(slug, input.matchId),
  });
}

/** Au-delà, un score qui apparaît est un rattrapage de synchro : pas de notification. */
const RESULT_MAX_AGE_MS = 72 * 3_600_000;

/**
 * Synchro FFBB : le score d'un match de l'équipe vient d'être publié
 * (il n'y en avait pas avant). Une seule notification par match.
 */
export async function notifyMatchResult(
  db: DbClient,
  input: { clubId: string; matchId: string; teamId: string | null; isHome: boolean | null; matchDatetime: string | null; scoreHome: number | null; scoreAway: number | null; diffs: readonly { field: string; oldValue?: string | null; newValue: string | null }[] },
  now: Date = new Date(),
): Promise<void> {
  if (!input.teamId || input.isHome === null || input.scoreHome === null || input.scoreAway === null) return;
  const firstScore = input.diffs.some((d) => (d.field === "score_home" || d.field === "score_away") && (d.oldValue ?? null) === null && d.newValue !== null);
  if (!firstScore || !input.matchDatetime) return;
  const age = now.getTime() - new Date(input.matchDatetime).getTime();
  if (age < 0 || age > RESULT_MAX_AGE_MS) return;
  const ours = input.isHome ? input.scoreHome : input.scoreAway;
  const theirs = input.isHome ? input.scoreAway : input.scoreHome;
  const outcome = ours > theirs ? "Victoire" : ours < theirs ? "Défaite" : "Match nul";
  const licencieIds = await teamLicencieIds(db, input.clubId, input.teamId);
  await notify(db, {
    clubId: input.clubId,
    kind: "MATCH_RESULT",
    dedupeKey: `match-result:${input.matchId}`,
    licencieIds,
    title: "Résultat du match",
    body: `${outcome} ${ours}-${theirs}. Retrouve le détail du match dans l'appli.`,
    path: (slug) => paths.match(slug, input.matchId),
  });
}

/** Séance à venir modifiée ou annulée (une seule séance, par le coach). */
export async function notifyTrainingChange(
  db: DbClient,
  input: { clubId: string; occurrence: { id: string; team_id: string; starts_at: string; updated_at?: string | null }; change: "changed" | "cancelled" },
  now: Date = new Date(),
): Promise<void> {
  if (new Date(input.occurrence.starts_at).getTime() <= now.getTime()) return;
  const licencieIds = await teamLicencieIds(db, input.clubId, input.occurrence.team_id);
  await notify(db, {
    clubId: input.clubId,
    kind: input.change === "cancelled" ? "TRAINING_CANCELLED" : "TRAINING_CHANGED",
    dedupeKey: `training:${input.occurrence.id}:${input.change}:${input.occurrence.updated_at ?? now.toISOString()}`,
    licencieIds,
    title: input.change === "cancelled" ? "Entraînement annulé" : "Entraînement modifié",
    body: input.change === "cancelled" ? "Une séance d'entraînement de ton équipe est annulée." : "L'horaire ou le lieu d'une séance d'entraînement a changé.",
    path: (slug) => paths.training(slug, { id: input.occurrence.id, teamId: input.occurrence.team_id }, "family"),
  });
}

// ─── Déclencheurs sur action (2026-12-04) ───────────────────────────────────
// Même règle que plus haut : textes courts et SANS nom (écran verrouillé).
// Celui qui fait l'action n'est jamais notifié de sa propre action.

type StaffFlag = "public_admin" | "public_coordinator";

/** Licenciés actifs du club portant au moins un de ces rôles de l'espace licencié. */
export async function staffLicencieIds(db: DbClient, clubId: string, flags: readonly StaffFlag[]): Promise<string[]> {
  const { data } = await db.from("licencies").select("id, public_admin, public_coordinator").eq("club_id", clubId).eq("active", true);
  return ((data ?? []) as ({ id: string } & Record<StaffFlag, boolean | null>)[]).filter((l) => flags.some((f) => l[f] === true)).map((l) => l.id);
}

/** Coachs (licenciés) de cette équipe. */
export async function teamCoachIds(db: DbClient, clubId: string, teamId: string): Promise<string[]> {
  const { data } = await db.from("licencies").select("id, public_coach, coached_team_ids").eq("club_id", clubId).eq("active", true);
  return ((data ?? []) as { id: string; public_coach: boolean | null; coached_team_ids: string[] | null }[]).filter((l) => l.public_coach === true && (l.coached_team_ids ?? []).includes(teamId)).map((l) => l.id);
}

const isFuture = (iso: string | null, now: Date) => Boolean(iso) && new Date(iso as string).getTime() > now.getTime();

/** Table de marque : quelqu'un d'autre te désigne (et l'ancien titulaire, s'il est remplacé, est prévenu). */
export async function notifyTableAssigned(
  db: DbClient,
  input: { clubId: string; matchId: string; role: string; licencieId: string; previousLicencieId: string | null; actorLicencieId: string | null; matchDatetime: string | null },
  now: Date = new Date(),
): Promise<void> {
  if (!isFuture(input.matchDatetime, now)) return;
  const stamp = now.toISOString();
  if (input.licencieId !== input.actorLicencieId && input.licencieId !== input.previousLicencieId) {
    await notify(db, {
      clubId: input.clubId,
      kind: "TABLE_ASSIGNED",
      dedupeKey: `table-assigned:${input.matchId}:${input.role}:${input.licencieId}:${stamp}`,
      licencieIds: [input.licencieId],
      title: "Table de marque",
      body: "Tu es désigné·e à la table de marque d'un prochain match.",
      path: (slug) => paths.tables(slug),
    });
  }
  if (input.previousLicencieId && input.previousLicencieId !== input.licencieId && input.previousLicencieId !== input.actorLicencieId) {
    await notify(db, {
      clubId: input.clubId,
      kind: "TABLE_REMOVED",
      dedupeKey: `table-removed:${input.matchId}:${input.role}:${input.previousLicencieId}:${stamp}`,
      licencieIds: [input.previousLicencieId],
      title: "Table de marque",
      body: "Tu n'es plus désigné·e à la table de marque d'un match.",
      path: (slug) => paths.tables(slug),
    });
  }
}

/** Poste libéré : par un responsable → le titulaire est prévenu ; par le titulaire lui-même → les responsables. */
export async function notifyTableRemoved(
  db: DbClient,
  input: { clubId: string; matchId: string; role: string; licencieId: string; actorLicencieId: string | null; matchDatetime: string | null },
  now: Date = new Date(),
): Promise<void> {
  if (!isFuture(input.matchDatetime, now)) return;
  const stamp = now.toISOString();
  if (input.licencieId !== input.actorLicencieId) {
    await notify(db, {
      clubId: input.clubId,
      kind: "TABLE_REMOVED",
      dedupeKey: `table-removed:${input.matchId}:${input.role}:${input.licencieId}:${stamp}`,
      licencieIds: [input.licencieId],
      title: "Table de marque",
      body: "Tu n'es plus désigné·e à la table de marque d'un match.",
      path: (slug) => paths.tables(slug),
    });
    return;
  }
  const staff = (await staffLicencieIds(db, input.clubId, ["public_admin", "public_coordinator"])).filter((id) => id !== input.actorLicencieId);
  await notify(db, {
    clubId: input.clubId,
    kind: "TABLE_WITHDRAWN",
    dedupeKey: `table-withdrawn:${input.matchId}:${input.role}:${stamp}`,
    licencieIds: staff,
    title: "Désistement à la table",
    body: "Un poste de table de marque vient de se libérer sur un prochain match.",
    path: (slug) => paths.tables(slug),
  });
}

/** Lavage des maillots : le coach te désigne. */
export async function notifyLaundryAssigned(db: DbClient, input: { clubId: string; matchId: string; licencieId: string; actorLicencieId: string | null; assignedAt: string }): Promise<void> {
  if (input.licencieId === input.actorLicencieId) return;
  await notify(db, {
    clubId: input.clubId,
    kind: "LAUNDRY_ASSIGNED",
    dedupeKey: `laundry:${input.matchId}:${input.licencieId}:${input.assignedAt}`,
    licencieIds: [input.licencieId],
    title: "Lavage des maillots",
    body: "C'est ton tour de laver les maillots après un prochain match.",
    path: (slug) => paths.match(slug, input.matchId),
  });
}

/** Nouvelle tâche de coach : la personne désignée, sinon tous les coachs du club. */
export async function notifyCoachTask(db: DbClient, input: { clubId: string; taskId: string; licencieId: string | null }): Promise<void> {
  let licencieIds = input.licencieId ? [input.licencieId] : [];
  if (!input.licencieId) {
    const { data } = await db.from("licencies").select("id, public_coach").eq("club_id", input.clubId).eq("active", true);
    licencieIds = ((data ?? []) as { id: string; public_coach: boolean | null }[]).filter((l) => l.public_coach === true).map((l) => l.id);
  }
  await notify(db, {
    clubId: input.clubId,
    kind: "COACH_TASK_NEW",
    dedupeKey: `coach-task:${input.taskId}`,
    licencieIds,
    title: "Nouvelle tâche",
    body: "Le club t'a confié une nouvelle tâche de coach.",
    path: (slug) => paths.clubHome(slug),
  });
}

/** Un joueur convoqué décline : les coachs de l'équipe doivent le savoir tout de suite. */
export async function notifyConvocationDeclined(db: DbClient, input: { clubId: string; matchId: string; teamId: string; licencieId: string; actorLicencieId: string | null; respondedAt: string }): Promise<void> {
  const coaches = (await teamCoachIds(db, input.clubId, input.teamId)).filter((id) => id !== input.actorLicencieId);
  await notify(db, {
    clubId: input.clubId,
    kind: "CONVOCATION_DECLINED",
    dedupeKey: `convocation-declined:${input.matchId}:${input.licencieId}:${input.respondedAt}`,
    licencieIds: coaches,
    title: "Absence sur une convocation",
    body: "Un joueur convoqué ne pourra pas venir à un prochain match.",
    path: (slug) => paths.matchManage(slug, input.matchId),
  });
}

/** Demande de dérogation créée ou nouveau créneau proposé : coordinateurs (à défaut administrateurs), en plus de l'email. */
export async function notifyDerogationRequestPush(db: DbClient, input: { clubId: string; requestId: string; kind: "created" | "reproposed"; actorLicencieId: string | null }, now: Date = new Date()): Promise<void> {
  let staff = await staffLicencieIds(db, input.clubId, ["public_coordinator"]);
  if (staff.length === 0) staff = await staffLicencieIds(db, input.clubId, ["public_admin"]);
  await notify(db, {
    clubId: input.clubId,
    kind: "DEROGATION_REQUEST",
    dedupeKey: `derogation-request:${input.requestId}:${input.kind}:${now.toISOString()}`,
    licencieIds: staff.filter((id) => id !== input.actorLicencieId),
    title: "Demande de dérogation",
    body: input.kind === "created" ? "Un coach demande à déplacer un match." : "Un nouveau créneau est proposé pour une demande de dérogation.",
    path: (slug) => paths.derogation(slug, input.requestId),
  });
}

/** Message dans une demande : l'autre partie (le demandeur si un coordinateur écrit, les coordinateurs sinon). */
export async function notifyDerogationMessage(db: DbClient, input: { clubId: string; requestId: string; authorLicencieId: string | null; requesterLicencieId: string | null }, now: Date = new Date()): Promise<void> {
  let licencieIds: string[];
  if (input.requesterLicencieId && input.requesterLicencieId !== input.authorLicencieId) licencieIds = [input.requesterLicencieId];
  else {
    licencieIds = await staffLicencieIds(db, input.clubId, ["public_coordinator"]);
    if (licencieIds.length === 0) licencieIds = await staffLicencieIds(db, input.clubId, ["public_admin"]);
  }
  await notify(db, {
    clubId: input.clubId,
    kind: "DEROGATION_MESSAGE",
    dedupeKey: `derogation-message:${input.requestId}:${now.toISOString()}`,
    licencieIds: licencieIds.filter((id) => id !== input.authorLicencieId),
    title: "Demande de dérogation",
    body: "Nouveau message sur une demande de dérogation.",
    path: (slug) => paths.derogation(slug, input.requestId),
  });
}

/** Dérogation reçue d'un autre club sur FBI, à accepter ou refuser. */
export async function notifyFbiIncomingDerogations(db: DbClient, input: { clubId: string; refKeys: readonly string[] }): Promise<void> {
  if (input.refKeys.length === 0) return;
  let staff = await staffLicencieIds(db, input.clubId, ["public_coordinator"]);
  if (staff.length === 0) staff = await staffLicencieIds(db, input.clubId, ["public_admin"]);
  await notify(db, {
    clubId: input.clubId,
    kind: "DEROGATION_REQUEST",
    dedupeKey: `fbi-incoming:${input.clubId}:${[...input.refKeys].sort().join(",")}`,
    licencieIds: staff,
    title: "Dérogation à traiter",
    body: input.refKeys.length > 1 ? "Des clubs adverses demandent à déplacer des matchs." : "Un club adverse demande à déplacer un match.",
    path: (slug) => paths.derogations(slug),
  });
}

/**
 * Dérogation officielle mise en attente (FBI injoignable au moment de
 * l'envoi), traitée plus tard par le poste du club : le résultat n'est plus
 * affiché à l'écran, coordinateurs et admins sont prévenus.
 */
export async function notifyDeferredDerogationOutcome(db: DbClient, input: { clubId: string; jobId: string; outcome: "success" | "error" | "unknown" }): Promise<void> {
  const staff = await staffLicencieIds(db, input.clubId, ["public_coordinator", "public_admin"]);
  await notify(db, {
    clubId: input.clubId,
    kind: "DEROGATION_UPDATED",
    dedupeKey: `fbi-write:${input.jobId}`,
    licencieIds: staff,
    title: input.outcome === "success" ? "Dérogation envoyée" : "Dérogation non envoyée",
    body: input.outcome === "success" ? "La demande de dérogation en attente est bien partie sur FBI." : "Une demande de dérogation n'a pas pu partir sur FBI : à renvoyer.",
    path: (slug) => paths.derogations(slug),
  });
}

/** Quelqu'un demande l'accès au club ou à une fiche : administrateurs licenciés. */
export async function notifyAccessRequest(db: DbClient, input: { clubId: string; key: string }): Promise<void> {
  await notify(db, {
    clubId: input.clubId,
    kind: "ACCESS_REQUEST",
    dedupeKey: `access-request:${input.key}`,
    licencieIds: await staffLicencieIds(db, input.clubId, ["public_admin"]),
    title: "Demande d'accès",
    body: "Une personne demande à accéder à l'espace du club.",
    path: (slug) => paths.clubHome(slug),
  });
}
