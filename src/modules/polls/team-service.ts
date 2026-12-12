import { badRequest, conflict, forbidden } from "../../api-error.js";
import type { CreateTeamPollDto, PollDto } from "../../contracts/polls.js";
import { canManageTeam, type TrainingActor } from "../trainings/service.js";
import { trainingRosters } from "../reminders/training.js";
import { fetchAll, freezeAndNotify, insertOptions, isOpen, loadPeople, loadTeams, reachableSet, checkedClosesAt, checkedOptions, getPoll, type PollCore, type PollRow } from "./service.js";

/**
 * Sondages d'équipe, côté coach (espace public, sans compte obligatoire).
 *
 * - Droits : ceux de la Vie d'équipe (`canManageTeam`), jamais une règle à part.
 * - Un sondage d'équipe n'est visible que de qui gère TOUTES ses équipes ;
 *   sinon, comme pour un sondage inconnu : 404 `POLL_NOT_FOUND`.
 * - Destinataires figés = licenciés actifs des équipes, hors coachs de l'équipe
 *   (même règle que les entraînements : `reminders/training.ts`).
 */

/** Ce que la route connaît de l'appelant : droits fusionnés, personnes suivies (dans l'ordre de `tokens`), compte éventuel. */
export interface TeamPollCaller {
  actor: TrainingActor;
  people: readonly { licencieId: string; isAdmin: boolean; coachTeamList: readonly string[] }[];
  accountUserId: string | null;
}

/** Au plus ce nombre de sondages d'équipe ouverts par équipe. */
export const TEAM_POLL_MAX_OPEN = 5;

/** Texte de la notification : jamais la question (écran verrouillé). */
export const TEAM_POLL_NEW_TITLE = "Sondage de l'équipe";
export const TEAM_POLL_NEW_BODY = "Ton coach te pose une question, réponds dans l'app.";

/**
 * Fiche qui signe le sondage : la première personne suivie qui coache toutes les
 * équipes, sinon la première qui en coache une, sinon la première admin, sinon `null`.
 */
export function signingLicencieId(caller: TeamPollCaller, teamIds: readonly string[]): string | null {
  const { people } = caller;
  return (
    people.find((p) => teamIds.every((t) => p.coachTeamList.includes(t))) ??
    people.find((p) => teamIds.some((t) => p.coachTeamList.includes(t))) ??
    people.find((p) => p.isAdmin) ??
    null
  )?.licencieId ?? null;
}

/** Équipes gérées par l'appelant parmi `teamIds` : toutes ou rien (un seul oubli suffit à refuser). */
export function managesAll(actor: TrainingActor, teamIds: readonly string[]): boolean {
  return teamIds.length > 0 && teamIds.every((id) => canManageTeam(actor, id));
}

/** Sondages d'équipe envoyés et encore ouverts qui visent `teamId` (le filtre est fait ici : aucun opérateur de tableau côté base). */
async function openTeamPollCount(ctx: PollCore, teamId: string, now: Date): Promise<number> {
  const rows = await fetchAll<Pick<PollRow, "id" | "status" | "closes_at" | "audience_team_ids">>(
    (from, to) => ctx.db.from("club_polls").select("id, status, closes_at, audience_team_ids").eq("club_id", ctx.clubId).eq("scope", "team").eq("status", "sent").order("id").range(from, to),
    "Sondages d'équipe",
  );
  return rows.filter((r) => isOpen(r, now) && r.audience_team_ids.includes(teamId)).length;
}

/** Crée ET envoie un sondage d'équipe. Rien n'est écrit avant que droits, limites et audience soient vérifiés. */
export async function createTeamPoll(ctx: PollCore, caller: TeamPollCaller, dto: CreateTeamPollDto, now: Date = new Date()): Promise<PollDto> {
  const teamIds = [...new Set(dto.teamIds)];
  if (!managesAll(caller.actor, teamIds)) throw forbidden("Tu ne coaches pas toutes ces équipes.", "NOT_TEAM_COACH");

  // Mêmes validations que l'admin : les fonctions sont celles du service.
  const labels = checkedOptions(dto.answerType, dto.options ?? []);
  const closesAt = checkedClosesAt(dto.closesAt, now);
  const teams = await loadTeams(ctx.db, ctx.clubId);
  if (teamIds.some((id) => !teams.has(id))) throw badRequest("Équipe inconnue pour ce club.", "UNKNOWN_TEAM");

  for (const teamId of teamIds) {
    if ((await openTeamPollCount(ctx, teamId, now)) >= TEAM_POLL_MAX_OPEN) throw conflict(`Cette équipe a déjà ${TEAM_POLL_MAX_OPEN} sondages ouverts : clos-en un avant d'en créer un autre.`, "TOO_MANY_OPEN_TEAM_POLLS");
  }

  const rosters = await trainingRosters(ctx.db, ctx.clubId, teamIds);
  const playerIds = new Set([...rosters.values()].flat().map((p) => p.id));
  const people = (await loadPeople(ctx.db, ctx.clubId, teams)).filter((p) => playerIds.has(p.id));
  const reachable = await reachableSet(ctx.db, ctx.clubId);
  if (!people.some((p) => reachable.has(p.id))) throw conflict("Personne ne peut voir ce sondage dans l'app : l'audience est vide.", "POLL_EMPTY_AUDIENCE");

  const { data, error } = await ctx.db
    .from("club_polls")
    .insert({
      club_id: ctx.clubId,
      scope: "team",
      question: dto.question,
      details: dto.details || null,
      answer_type: dto.answerType,
      audience_type: "teams",
      audience_categories: [],
      audience_no_category: false,
      audience_team_ids: teamIds,
      closes_at: closesAt,
      results_visibility: dto.resultsVisibility ?? "staff",
      auto_remind: dto.autoRemind ?? true,
      created_by: caller.accountUserId,
      created_by_licencie_id: signingLicencieId(caller, teamIds),
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`Création du sondage échouée : ${error?.message}`);
  try {
    await insertOptions(ctx, data.id, labels);
    await freezeAndNotify(ctx, { id: data.id }, people, reachable, { title: TEAM_POLL_NEW_TITLE, body: TEAM_POLL_NEW_BODY }, now);
  } catch (e) {
    // Pas de brouillon d'équipe orphelin : un échec ne laisse rien derrière lui.
    await ctx.db.from("club_poll_options").delete().eq("poll_id", data.id).eq("club_id", ctx.clubId);
    await ctx.db.from("club_polls").delete().eq("id", data.id).eq("club_id", ctx.clubId);
    throw e;
  }
  return withTeams(await getPoll(ctx, data.id, now), teams);
}

function withTeams(dto: PollDto, teams: Map<string, { name: string }>): PollDto {
  return { ...dto, teams: dto.audience.teamIds.map((id) => ({ id, name: teams.get(id)?.name ?? "Équipe" })) };
}
