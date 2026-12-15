import type { DbClient } from "../../db/client.js";
import { ApiError, badRequest, conflict } from "../../api-error.js";
import { formatTeamNameWithGender } from "../../util/team-name.js";
import type { ClubPollAction, PollPublicDetailDto, PollPublicDto, PollPublicPersonDto, PollRespondDto } from "../../contracts/polls.js";
import { fetchAll, isOpen } from "./service.js";

/**
 * Sondages côté licencié (espace public : accueil « À faire », détail, réponse).
 *
 * Un sondage n'est visible que par les personnes SUIVIES par l'appelant qui en
 * sont destinataires (`club_poll_recipients`, figés à l'envoi). Jamais le nom,
 * l'e-mail ni la réponse d'un autre licencié.
 */

export interface PollViewer {
  licencieId: string;
  firstName: string;
}

export interface PollPublicCtx {
  db: DbClient;
  clubId: string;
}

type PollRow = {
  id: string;
  scope: "club" | "team";
  title: string | null;
  question: string;
  details: string | null;
  answer_type: "single" | "multiple" | "text";
  audience_team_ids: string[];
  status: "draft" | "sent" | "closed";
  results_visibility: "staff" | "respondents";
  closes_at: string;
};
type OptionRow = { id: string; poll_id: string; position: number; label: string };
type ResponseRow = { poll_id: string; licencie_id: string; option_ids: string[] | null; text_answer: string | null; updated_at: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLL_COLUMNS = "id, scope, title, question, details, answer_type, audience_team_ids, status, results_visibility, closes_at";

/** Même réponse pour « n'existe pas », « pas destinataire » et « pas suivi » : on ne révèle rien. */
export function pollNotFound(): ApiError {
  return new ApiError("NOT_FOUND", "Sondage introuvable.", "POLL_NOT_FOUND");
}

interface PollView {
  row: PollRow;
  options: OptionRow[];
  people: PollPublicPersonDto[];
}

/**
 * Sondages dont au moins une personne de `viewers` est destinataire, avec ses
 * choix et la réponse de chaque personne. Requêtes en nombre fixe (jamais une
 * par sondage ni par personne). `pollId` restreint à un sondage.
 */
async function loadViews(ctx: PollPublicCtx, viewers: readonly PollViewer[], filter: { pollId?: string; published: boolean }): Promise<PollView[]> {
  if (viewers.length === 0) return [];
  const ids = viewers.map((v) => v.licencieId);

  let recipientQuery = ctx.db.from("club_poll_recipients").select("poll_id, licencie_id").eq("club_id", ctx.clubId).in("licencie_id", ids);
  if (filter.pollId) recipientQuery = recipientQuery.eq("poll_id", filter.pollId);
  const { data: recipients, error: recipientError } = await recipientQuery;
  if (recipientError) throw new Error(`Destinataires illisibles : ${recipientError.message}`);
  const pollIds = [...new Set((recipients ?? []).map((r) => r.poll_id as string))];
  if (pollIds.length === 0) return [];

  let pollQuery = ctx.db.from("club_polls").select(POLL_COLUMNS).eq("club_id", ctx.clubId).in("id", pollIds);
  if (filter.published) pollQuery = pollQuery.in("status", ["sent", "closed"]);
  const [{ data: polls, error: pollError }, { data: options }, { data: responses }, { data: reminders }] = await Promise.all([
    pollQuery,
    ctx.db.from("club_poll_options").select("id, poll_id, position, label").eq("club_id", ctx.clubId).in("poll_id", pollIds).order("position"),
    ctx.db.from("club_poll_responses").select("poll_id, licencie_id, option_ids, text_answer, updated_at").eq("club_id", ctx.clubId).in("poll_id", pollIds).in("licencie_id", ids),
    ctx.db.from("response_reminders").select("subject_id, licencie_ids").eq("club_id", ctx.clubId).eq("subject_type", "club_poll").in("subject_id", pollIds),
  ]);
  if (pollError) throw new Error(`Sondages illisibles : ${pollError.message}`);

  const recipientKeys = new Set((recipients ?? []).map((r) => `${r.poll_id}:${r.licencie_id}`));
  const responseOf = new Map(((responses ?? []) as ResponseRow[]).map((r) => [`${r.poll_id}:${r.licencie_id}`, r]));
  const remindedKeys = new Set<string>();
  for (const r of (reminders ?? []) as { subject_id: string; licencie_ids: string[] }[]) for (const id of r.licencie_ids ?? []) remindedKeys.add(`${r.subject_id}:${id}`);

  return ((polls ?? []) as PollRow[]).map((row) => ({
    row,
    options: ((options ?? []) as OptionRow[]).filter((o) => o.poll_id === row.id).sort((a, b) => a.position - b.position),
    people: viewers
      .filter((v) => recipientKeys.has(`${row.id}:${v.licencieId}`))
      .map((v) => {
        const r = responseOf.get(`${row.id}:${v.licencieId}`);
        return {
          licencieId: v.licencieId,
          firstName: v.firstName,
          currentResponse: r ? { optionIds: r.option_ids, textAnswer: r.text_answer, updatedAt: r.updated_at } : null,
          reminded: !r && remindedKeys.has(`${row.id}:${v.licencieId}`),
        };
      }),
  }));
}

/** Nom formaté de l'équipe visée (sondage d'équipe ciblant une seule équipe), sinon `null`. */
async function teamNames(ctx: PollPublicCtx, rows: readonly PollRow[]): Promise<Map<string, string>> {
  const teamIds = [...new Set(rows.filter((r) => r.scope === "team" && r.audience_team_ids.length === 1).map((r) => r.audience_team_ids[0]!))];
  if (teamIds.length === 0) return new Map();
  const { data } = await ctx.db.from("teams").select("id, name, sexe").eq("club_id", ctx.clubId).in("id", teamIds);
  return new Map((data ?? []).map((t) => [t.id, formatTeamNameWithGender(t.name, t.sexe)]));
}

function toPublicPoll(view: PollView, teams: Map<string, string>): PollPublicDto {
  const { row } = view;
  return {
    id: row.id,
    scope: row.scope,
    title: row.title ?? null,
    question: row.question,
    details: row.details,
    answerType: row.answer_type,
    options: view.options.map((o) => ({ id: o.id, label: o.label })),
    closesAt: row.closes_at,
    teamName: row.scope === "team" && row.audience_team_ids.length === 1 ? (teams.get(row.audience_team_ids[0]!) ?? null) : null,
  };
}

/**
 * Accueil « À faire » : une action `CLUB_POLL` par sondage envoyé OU clos à la main dont la date de fin est
 * dans le futur et dont une personne suivie est destinataire. `open` distingue le sondage qui attend une
 * réponse de celui qui reste visible en lecture seule jusqu'à sa date de fin.
 */
export async function pollHomeActions(ctx: PollPublicCtx, viewers: readonly PollViewer[], now: Date = new Date()): Promise<ClubPollAction[]> {
  const views = (await loadViews(ctx, viewers, { published: true })).filter((v) => now.getTime() < Date.parse(v.row.closes_at));
  if (views.length === 0) return [];
  const teams = await teamNames(ctx, views.map((v) => v.row));
  return views.map((view) => ({ type: "CLUB_POLL" as const, open: isOpen({ status: view.row.status, closes_at: view.row.closes_at }, now), poll: toPublicPoll(view, teams), people: view.people }));
}

/** Détail d'un sondage pour les personnes suivies qui en sont destinataires ; 404 sinon. */
export async function pollPublicDetail(ctx: PollPublicCtx, viewers: readonly PollViewer[], pollId: string, now: Date = new Date()): Promise<PollPublicDetailDto> {
  if (!UUID_PATTERN.test(pollId)) throw pollNotFound();
  const view = (await loadViews(ctx, viewers, { pollId, published: false }))[0];
  // Un brouillon n'a pas de destinataires : même 404 que pour un sondage inconnu.
  if (!view || view.people.length === 0) throw pollNotFound();
  const teams = await teamNames(ctx, [view.row]);
  return {
    poll: toPublicPoll(view, teams),
    people: view.people,
    open: isOpen({ status: view.row.status, closes_at: view.row.closes_at }, now),
    results: await visibleResults(ctx, view),
    resultsVisibility: view.row.results_visibility,
  };
}

/** Résultats agrégés : seulement si le club les ouvre aux répondants ET qu'une personne suivie a répondu. */
async function visibleResults(ctx: PollPublicCtx, view: PollView): Promise<PollPublicDetailDto["results"]> {
  if (view.row.results_visibility !== "respondents" || !view.people.some((p) => p.currentResponse)) return null;
  const all = await fetchAll<{ option_ids: string[] | null }>(
    (from, to) => ctx.db.from("club_poll_responses").select("option_ids, licencie_id").eq("poll_id", view.row.id).eq("club_id", ctx.clubId).order("licencie_id").range(from, to),
    "Réponses",
  );
  if (view.row.answer_type === "text") return { answered: all.length };
  return { answered: all.length, options: view.options.map((o) => ({ id: o.id, label: o.label, count: all.filter((r) => (r.option_ids ?? []).includes(o.id)).length })) };
}

export const POLL_TEXT_MAX = 1000;

function answerFields(row: PollRow, options: readonly OptionRow[], dto: PollRespondDto): { option_ids: string[] | null; text_answer: string | null } {
  const invalid = (message: string) => badRequest(message, "POLL_ANSWER_INVALID");
  if (row.answer_type === "text") {
    if ((dto.optionIds ?? []).length > 0) throw invalid("Ce sondage attend une réponse écrite, sans choix.");
    const text = (dto.textAnswer ?? "").trim();
    if (text.length < 1 || text.length > POLL_TEXT_MAX) throw invalid(`La réponse doit faire entre 1 et ${POLL_TEXT_MAX} caractères.`);
    return { option_ids: null, text_answer: text };
  }
  if (dto.textAnswer !== undefined) throw invalid("Ce sondage attend des choix, pas de texte.");
  const ids = dto.optionIds ?? [];
  if (new Set(ids).size !== ids.length) throw invalid("Chaque choix ne peut être donné qu'une fois.");
  if (ids.some((id) => !options.some((o) => o.id === id))) throw invalid("Choix inconnu pour ce sondage.");
  if (row.answer_type === "single" && ids.length !== 1) throw invalid("Choisis exactement une réponse.");
  if (row.answer_type === "multiple" && ids.length < 1) throw invalid("Choisis au moins une réponse.");
  return { option_ids: ids, text_answer: null };
}

/**
 * Répond (ou modifie sa réponse) pour une personne suivie. `answeredBy` : le
 * compte quand l'accès à cette personne vient d'un compte, sinon `null` (appareil).
 */
export async function respondToPoll(
  ctx: PollPublicCtx,
  viewers: readonly PollViewer[],
  pollId: string,
  dto: PollRespondDto,
  answeredBy: { userId: string } | null,
  now: Date = new Date(),
): Promise<PollPublicDetailDto> {
  if (!UUID_PATTERN.test(pollId) || !viewers.some((v) => v.licencieId === dto.licencieId)) throw pollNotFound();
  const view = (await loadViews(ctx, viewers.filter((v) => v.licencieId === dto.licencieId), { pollId, published: false }))[0];
  if (!view || view.people.length === 0) throw pollNotFound();
  if (!isOpen({ status: view.row.status, closes_at: view.row.closes_at }, now)) throw conflict("Ce sondage est clos.", "POLL_CLOSED");
  const fields = answerFields(view.row, view.options, dto);

  // `answered_at` n'est jamais envoyé : il vaut `now()` à la première réponse et reste ensuite.
  const { error } = await ctx.db.from("club_poll_responses").upsert(
    {
      poll_id: pollId,
      licencie_id: dto.licencieId,
      club_id: ctx.clubId,
      ...fields,
      answered_by_user_id: answeredBy?.userId ?? null,
      answered_via: answeredBy ? "account" : "device",
      updated_at: now.toISOString(),
    },
    { onConflict: "poll_id,licencie_id" },
  );
  if (error) throw new Error(`Enregistrement de la réponse échoué : ${error.message}`);
  return pollPublicDetail(ctx, viewers, pollId, now);
}
