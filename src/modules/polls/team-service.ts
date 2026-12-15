import { badRequest, conflict, forbidden } from "../../api-error.js";
import type { CreateTeamPollDto, PollDto, PollRecipientListDto, PollRemindDto, PollRemindResultDto, PollResultsDto, TeamPollListDto } from "../../contracts/polls.js";
import { canManageTeam, type TrainingActor } from "../trainings/service.js";
import { pollNotFound } from "./public-service.js";
import { UUID_PATTERN, checkedClosesAt, checkedOptions, closePoll, deletePoll, fetchAll, freezeAndNotify, getPoll, insertOptions, isOpen, loadPeople, loadTeams, pollRecipients, pollResults, reachableSet, remindPollAs, TEAM_POLL_REMINDER_BODY, type Person, type PollCore, type PollRow, type RecipientFilter } from "./service.js";

/**
 * Sondages d'équipe, côté coach (espace public, sans compte obligatoire).
 *
 * - Droits : ceux de la Vie d'équipe (`canManageTeam`), jamais une règle à part.
 * - Un sondage d'équipe n'est visible que de qui gère TOUTES ses équipes ;
 *   sinon, comme pour un sondage inconnu : 404 `POLL_NOT_FOUND`.
 * - Destinataires figés = licenciés actifs dont l'équipe principale est une équipe visée
 *   (coachs compris) + licenciés actifs qui coachent une équipe visée, sans doublon
 *   (`teamPollAudience`). Règle propre aux sondages : les entraînements, eux, excluent
 *   les coachs (`reminders/training.ts`).
 * - Le créateur (fiche qui signe) est destinataire comme les autres, mais jamais notifié
 *   de son propre sondage (envoi, relance manuelle, relance automatique).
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

/**
 * Destinataires d'un sondage d'équipe : l'union, sans doublon, des licenciés dont `teamId` est une équipe
 * visée (coachs compris) et de ceux qui coachent une équipe visée (même si leur équipe principale est une autre).
 * `people` : licenciés ACTIFS. Chacun garde sa propre fiche (catégorie et équipe principale figées telles quelles).
 */
export function teamPollAudience(people: readonly Person[], teamIds: readonly string[]): Person[] {
  const targeted = new Set(teamIds);
  return people.filter((p) => (p.teamId !== null && targeted.has(p.teamId)) || p.coachedTeamIds.some((t) => targeted.has(t)));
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

  const people = teamPollAudience(await loadPeople(ctx.db, ctx.clubId, teams), teamIds);
  const reachable = await reachableSet(ctx.db, ctx.clubId);
  if (!people.some((p) => reachable.has(p.id))) throw conflict("Personne ne peut voir ce sondage dans l'app : l'audience est vide.", "POLL_EMPTY_AUDIENCE");

  const signingId = signingLicencieId(caller, teamIds);
  const { data, error } = await ctx.db
    .from("club_polls")
    .insert({
      club_id: ctx.clubId,
      scope: "team",
      title: dto.title,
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
      created_by_licencie_id: signingId,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`Création du sondage échouée : ${error?.message}`);
  try {
    await insertOptions(ctx, data.id, labels);
    await freezeAndNotify(ctx, { id: data.id }, people, reachable, { title: TEAM_POLL_NEW_TITLE, body: TEAM_POLL_NEW_BODY }, now, signingId);
  } catch (e) {
    // Pas de brouillon d'équipe orphelin. Mais un sondage déjà envoyé (échec de la notification) garde ses
    // destinataires figés : on ne le supprime pas, comme pour l'envoi admin.
    const { data: current } = await ctx.db.from("club_polls").select("status").eq("id", data.id).eq("club_id", ctx.clubId).maybeSingle();
    if ((current as { status: string } | null)?.status === "draft") {
      await ctx.db.from("club_poll_options").delete().eq("poll_id", data.id).eq("club_id", ctx.clubId);
      await ctx.db.from("club_polls").delete().eq("id", data.id).eq("club_id", ctx.clubId).eq("status", "draft");
    }
    throw e;
  }
  return withTeams(await getPoll(ctx, data.id, now), teams);
}

function withTeams(dto: PollDto, teams: Map<string, { name: string }>): PollDto {
  return { ...dto, teams: dto.audience.teamIds.map((id) => ({ id, name: teams.get(id)?.name ?? "Équipe" })) };
}

// ─── Lecture, résultats, clôture ─────────────────────────────────────────────

/**
 * Sondage d'équipe que l'appelant gère (TOUTES ses équipes). Inconnu, brouillon,
 * `scope = 'club'`, autre club, équipe non gérée : la même 404 `POLL_NOT_FOUND`.
 */
export async function managedTeamPoll(ctx: PollCore, caller: TeamPollCaller, pollId: string): Promise<PollRow> {
  if (!UUID_PATTERN.test(pollId)) throw pollNotFound();
  const { data, error } = await ctx.db.from("club_polls").select("*").eq("id", pollId).eq("club_id", ctx.clubId).maybeSingle();
  if (error) throw new Error(`Sondage illisible : ${error.message}`);
  const row = data as PollRow | null;
  if (!row || row.scope !== "team" || row.status === "draft" || !managesAll(caller.actor, row.audience_team_ids)) throw pollNotFound();
  return row;
}

const RECENTLY_CLOSED_DAYS = 30;

/** Sondages d'équipe gérés : ouverts d'abord (fin la plus proche en tête), puis clos depuis moins de 30 jours (le plus récent en tête). */
export async function listTeamPolls(ctx: PollCore, caller: TeamPollCaller, now: Date = new Date()): Promise<TeamPollListDto> {
  const rows = await fetchAll<PollRow>((from, to) => ctx.db.from("club_polls").select("*").eq("club_id", ctx.clubId).eq("scope", "team").neq("status", "draft").order("id").range(from, to), "Sondages d'équipe");
  const endOf = (r: PollRow) => Date.parse(r.closed_at ?? r.closes_at);
  const since = now.getTime() - RECENTLY_CLOSED_DAYS * 86_400_000;
  const kept = rows.filter((r) => managesAll(caller.actor, r.audience_team_ids) && (isOpen(r, now) || endOf(r) >= since));
  if (kept.length === 0) return { polls: [] };

  const ids = kept.map((r) => r.id);
  const [teams, recipients, responses] = await Promise.all([
    loadTeams(ctx.db, ctx.clubId),
    fetchAll<{ poll_id: string; licencie_id: string; reachable: boolean }>((from, to) => ctx.db.from("club_poll_recipients").select("poll_id, licencie_id, reachable").eq("club_id", ctx.clubId).in("poll_id", ids).order("poll_id").order("licencie_id").range(from, to), "Destinataires"),
    fetchAll<{ poll_id: string; licencie_id: string }>((from, to) => ctx.db.from("club_poll_responses").select("poll_id, licencie_id").eq("club_id", ctx.clubId).in("poll_id", ids).order("poll_id").order("licencie_id").range(from, to), "Réponses"),
  ]);
  const answeredKeys = new Set(responses.map((r) => `${r.poll_id}:${r.licencie_id}`));

  const summaries = kept.map((r) => ({
    open: isOpen(r, now),
    end: endOf(r),
    dto: {
      id: r.id,
      title: r.title ?? null,
      question: r.question,
      answerType: r.answer_type,
      status: r.status as "sent" | "closed",
      open: isOpen(r, now),
      closesAt: r.closes_at,
      closedAt: r.closed_at,
      sentAt: r.sent_at,
      teams: r.audience_team_ids.map((id) => ({ id, name: teams.get(id)?.name ?? "Équipe" })),
      targeted: r.targeted_count ?? 0,
      reachable: r.reachable_count ?? 0,
      answered: responses.filter((x) => x.poll_id === r.id).length,
      noResponse: recipients.filter((x) => x.poll_id === r.id && x.reachable && !answeredKeys.has(`${r.id}:${x.licencie_id}`)).length,
    },
  }));
  const byClosing = (a: (typeof summaries)[number], b: (typeof summaries)[number]) => (a.open ? Date.parse(a.dto.closesAt) - Date.parse(b.dto.closesAt) : b.end - a.end);
  return { polls: [...summaries.filter((s) => s.open).sort(byClosing), ...summaries.filter((s) => !s.open).sort(byClosing)].map((s) => s.dto) };
}

export async function teamPollResults(ctx: PollCore, caller: TeamPollCaller, pollId: string, filter: { categories?: (string | null)[] }, now: Date = new Date()): Promise<PollResultsDto> {
  const row = await managedTeamPoll(ctx, caller, pollId);
  return pollResults(ctx, row.id, filter, now);
}

export async function teamPollRecipients(ctx: PollCore, caller: TeamPollCaller, pollId: string, filter: RecipientFilter & { cursor?: string }): Promise<PollRecipientListDto> {
  const row = await managedTeamPoll(ctx, caller, pollId);
  return pollRecipients(ctx, row.id, filter);
}

/** Texte de la relance : jamais la question ni le message du coach (écran verrouillé). */
export const TEAM_POLL_REMINDER_TITLE = "Réponse attendue";

/** Relance les joignables sans réponse : mêmes règles (12 h, 3 au plus) que l'admin, historique partagé. */
export async function remindTeamPoll(ctx: PollCore, caller: TeamPollCaller, pollId: string, dto: PollRemindDto, now: Date = new Date()): Promise<PollRemindResultDto> {
  const row = await managedTeamPoll(ctx, caller, pollId);
  return remindPollAs(ctx, row.id, dto, { userId: caller.accountUserId, licencieId: signingLicencieId(caller, row.audience_team_ids) }, { title: TEAM_POLL_REMINDER_TITLE, body: TEAM_POLL_REMINDER_BODY }, now);
}

export async function closeTeamPoll(ctx: PollCore, caller: TeamPollCaller, pollId: string, now: Date = new Date()): Promise<PollDto> {
  const row = await managedTeamPoll(ctx, caller, pollId);
  const closed = await closePoll(ctx, row.id, now);
  return withTeams(closed, await loadTeams(ctx.db, ctx.clubId));
}

/** Supprime définitivement un sondage d'équipe géré (mêmes effets que côté admin) ; 404 sinon. */
export async function deleteTeamPoll(ctx: PollCore, caller: TeamPollCaller, pollId: string): Promise<void> {
  const row = await managedTeamPoll(ctx, caller, pollId);
  await deletePoll(ctx, row.id);
}
