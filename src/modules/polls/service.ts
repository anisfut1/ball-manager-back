import type { DbClient } from "../../db/client.js";
import type { ClubRole, Database } from "../../db/types.js";
import { badRequest, conflict, notFound } from "../../api-error.js";
import { paths } from "../../links/links.js";
import { notify } from "../push/service.js";
import { recordReminder, reminderDedupeKey, reminderRecipients, reminderStatus } from "../reminders/service.js";
import { formatTeamNameWithGender } from "../../util/team-name.js";
import type {
  CreatePollDto,
  PollAudienceDto,
  PollAudiencePreviewDto,
  PollDto,
  PollRecipientDto,
  PollRecipientListDto,
  PollRemindDto,
  PollRemindResultDto,
  PollResultsDto,
  PollTeamOptionListDto,
  UpdatePollDto,
} from "../../contracts/polls.js";
import { NO_CATEGORY_LABEL, compareCategories, pollCategoryOf } from "./category.js";

/**
 * Sondages du club, côté admin (club_admin et correspondant_club).
 *
 * - Les destinataires sont figés à l'envoi (`club_poll_recipients`) : catégorie,
 *   équipe et « joignable » ne changent plus ensuite.
 * - « Joignable » = peut voir le sondage (lien de compte actif hors `request`,
 *   ou session d'appareil valide), jamais « a un jeton de notification ».
 * - Aucune route ne renvoie d'e-mail, de téléphone, de date de naissance ni de
 *   numéro de licence : les colonnes lues sur `licencies` sont listées une à une.
 */

export interface PollCtx {
  db: DbClient;
  clubId: string;
  clubSlug: string;
  userId: string;
  membershipId: string;
  roles: readonly ClubRole[];
}

/** Ce dont le cœur des sondages a besoin : sondages d'équipe (coach sans compte) et admin partagent les mêmes fonctions. */
export type PollCore = Pick<PollCtx, "db" | "clubId">;

export const POLL_MIN_OPTIONS = 2;
export const POLL_MAX_OPTIONS = 20;

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 1000;
const INSERT_CHUNK = 500;

export type PollRow = {
  id: string;
  club_id: string;
  scope: "club" | "team";
  /** `null` : sondage créé avant l'introduction du titre. */
  title: string | null;
  question: string;
  details: string | null;
  answer_type: "single" | "multiple" | "text";
  audience_type: "all" | "categories" | "teams" | "staff";
  audience_categories: string[];
  audience_no_category: boolean;
  audience_team_ids: string[];
  /** Groupes cochés avec les catégories (`categories` seulement) ; absent des lignes écrites avant la migration. */
  audience_groups?: PollAudienceGroup[];
  status: "draft" | "sent" | "closed";
  results_visibility: "staff" | "respondents";
  auto_remind: boolean;
  targeted_count: number | null;
  reachable_count: number | null;
  sent_at: string | null;
  closes_at: string;
  closed_at: string | null;
  created_at: string;
  /** Fiche qui signe le sondage (sondage d'équipe : jamais notifiée de son propre sondage). */
  created_by_licencie_id: string | null;
};
type PollAudienceGroup = "staff" | "coaches";
type RecipientRow = { poll_id: string; licencie_id: string; category: string | null; team_id: string | null; reachable: boolean };
type ResponseRow = { poll_id: string; licencie_id: string; option_ids: string[] | null; text_answer: string | null; answered_at: string };
type OptionRow = { id: string; poll_id: string; position: number; label: string };

/** Audience validée : catégories nommées, « sans catégorie » à part, équipes. */
interface Audience {
  type: PollAudienceDto["type"];
  categories: string[];
  noCategory: boolean;
  teamIds: string[];
  groups: PollAudienceGroup[];
}

export interface Person {
  id: string;
  firstName: string;
  lastName: string;
  teamId: string | null;
  category: string | null;
  /** Ancienne définition, réservée à l'audience historique `staff` : admin, coordinateur ou coach. */
  staff: boolean;
  /** Groupe « Staff » : admin ou coordinateur, sans les coachs. */
  isStaff: boolean;
  /** Groupe « Coachs » : coach qui coache au moins une équipe. */
  isCoach: boolean;
  /** Équipes coachées (lien personnel) : vide si la fiche n'est pas coach. Même règle que `coachesTeam`. */
  coachedTeamIds: string[];
}

// ─── Lecture ─────────────────────────────────────────────────────────────────

/** Lit toutes les pages (PostgREST plafonne une réponse à 1000 lignes). */
export async function fetchAll<T>(page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, what: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await page(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`${what} illisibles : ${error.message}`);
    const rows = data ?? [];
    out.push(...rows);
    if (rows.length < PAGE_SIZE) return out;
  }
}

export async function loadTeams(db: DbClient, clubId: string): Promise<Map<string, { name: string; category: string | null }>> {
  const rows = await fetchAll((from, to) => db.from("teams").select("id, name, category, sexe").eq("club_id", clubId).order("id").range(from, to), "Équipes");
  return new Map(rows.map((t) => [t.id, { name: formatTeamNameWithGender(t.name, t.sexe), category: t.category }]));
}

/** Licenciés actifs du club avec leur catégorie de sondage (colonnes listées une à une : aucune donnée personnelle de contact). */
export async function loadPeople(db: DbClient, clubId: string, teams: Map<string, { name: string; category: string | null }>): Promise<Person[]> {
  const rows = await fetchAll(
    (from, to) =>
      db
        .from("licencies")
        .select("id, first_name, last_name, team_id, category_label, public_admin, public_coordinator, public_coach, coached_team_ids")
        .eq("club_id", clubId)
        .eq("active", true)
        .order("id")
        .range(from, to),
    "Licenciés",
  );
  return rows.map((l) => {
    const coachedTeamIds = l.public_coach === true ? (l.coached_team_ids ?? []) : [];
    return {
      id: l.id,
      firstName: l.first_name,
      lastName: l.last_name,
      teamId: l.team_id ?? null,
      category: pollCategoryOf({ teamCategory: l.team_id ? (teams.get(l.team_id)?.category ?? null) : null, categoryLabel: l.category_label }),
      staff: l.public_admin === true || l.public_coordinator === true || l.public_coach === true,
      isStaff: l.public_admin === true || l.public_coordinator === true,
      isCoach: coachedTeamIds.length > 0,
      coachedTeamIds,
    };
  });
}

export async function reachableSet(db: DbClient, clubId: string): Promise<Set<string>> {
  const { data, error } = await db.rpc("reachable_licencie_ids", { p_club_id: clubId, p_licencie_ids: null });
  if (error) throw new Error(`Licenciés joignables illisibles : ${error.message}`);
  return new Set((data ?? []) as string[]);
}

/** Catégories ayant au moins un licencié actif, dans l'ordre d'affichage ; « Sans catégorie » (`null`) en dernier. */
export function categoriesOf(people: readonly Person[]): { category: string | null; label: string; count: number }[] {
  const counts = new Map<string | null, number>();
  for (const p of people) counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  return [...counts.entries()].sort(([a], [b]) => compareCategories(a, b)).map(([category, count]) => ({ category, label: category ?? NO_CATEGORY_LABEL, count }));
}

export async function listCategories(ctx: PollCore) {
  const people = await loadPeople(ctx.db, ctx.clubId, await loadTeams(ctx.db, ctx.clubId));
  return {
    categories: categoriesOf(people),
    groups: [
      { group: "staff" as const, label: "Staff", count: people.filter((p) => p.isStaff).length },
      { group: "coaches" as const, label: "Coachs", count: people.filter((p) => p.isCoach).length },
    ],
  };
}

/** Équipes proposables dans un sondage : actives, avec au moins un licencié actif (une équipe vide ne touche personne). Requêtes en nombre fixe. */
export async function listTeamOptions(ctx: PollCore): Promise<PollTeamOptionListDto> {
  const rows = await fetchAll((from, to) => ctx.db.from("teams").select("id, name, category, sexe, active").eq("club_id", ctx.clubId).order("id").range(from, to), "Équipes");
  const names = new Map(rows.map((t) => [t.id, { name: formatTeamNameWithGender(t.name, t.sexe), category: t.category }]));
  const people = await loadPeople(ctx.db, ctx.clubId, names);
  const reachable = await reachableSet(ctx.db, ctx.clubId);
  const teams = rows
    .filter((t) => t.active !== false)
    .map((t) => {
      const members = teamMembers(people, [t.id]);
      return { id: t.id, name: names.get(t.id)!.name, category: t.category ?? null, sexe: t.sexe ?? null, targeted: members.length, reachable: members.filter((p) => reachable.has(p.id)).length };
    })
    .filter((t) => t.targeted >= 1)
    .sort((a, b) => a.name.localeCompare(b.name, "fr"));
  return { teams };
}

// ─── Audience ────────────────────────────────────────────────────────────────

function unknownCategory(value: string | null): never {
  throw badRequest(`Catégorie inconnue : ${value ?? NO_CATEGORY_LABEL}.`, "UNKNOWN_CATEGORY");
}

/** Vérifie les catégories contre celles qui existent (licenciés actifs). `null` = « Sans catégorie ». */
function checkedCategories(values: readonly (string | null)[], available: readonly { category: string | null }[]): { categories: string[]; noCategory: boolean } {
  const known = new Set(available.map((c) => c.category));
  const categories: string[] = [];
  let noCategory = false;
  for (const value of values) {
    if (!known.has(value)) unknownCategory(value);
    if (value === null) noCategory = true;
    else if (!categories.includes(value)) categories.push(value);
  }
  return { categories, noCategory };
}

function validateAudience(raw: PollAudienceDto, people: readonly Person[], teams: Map<string, unknown>): Audience {
  const categories = raw.categories ?? [];
  const teamIds = [...new Set(raw.teamIds ?? [])];
  const groups = raw.groups ?? [];
  if (groups.length > 0 && raw.type !== "categories") throw badRequest("Les groupes Staff et Coachs ne s'ajoutent qu'à une audience par catégories.", "AUDIENCE_INVALID");
  if (raw.type === "all" || raw.type === "staff") {
    if (categories.length > 0 || teamIds.length > 0) throw badRequest("Cette audience n'accepte ni catégorie ni équipe.", "AUDIENCE_INVALID");
    return { type: raw.type, categories: [], noCategory: false, teamIds: [], groups: [] };
  }
  if (raw.type === "categories") {
    if (teamIds.length > 0) throw badRequest("Une audience par catégories n'accepte pas d'équipe.", "AUDIENCE_INVALID");
    if (categories.length === 0 && groups.length === 0) throw badRequest("Choisis au moins une catégorie ou un groupe.", "AUDIENCE_EMPTY");
    return { type: "categories", ...checkedCategories(categories, categoriesOf(people)), teamIds: [], groups: [...new Set(groups)] };
  }
  if (categories.length > 0) throw badRequest("Une audience par équipes n'accepte pas de catégorie.", "AUDIENCE_INVALID");
  if (teamIds.length === 0) throw badRequest("Choisis au moins une équipe.", "AUDIENCE_EMPTY");
  if (teamIds.some((id) => !teams.has(id))) throw badRequest("Équipe inconnue pour ce club.", "UNKNOWN_TEAM");
  return { type: "teams", categories: [], noCategory: false, teamIds, groups: [] };
}

/**
 * Membres des équipes données : LA seule définition de « qui est dans une équipe » pour les sondages
 * (audience `teams` de l'envoi, équipes proposables). Aujourd'hui : `licencies.team_id`.
 * À étendre aux équipes secondaires d'un licencié : modifier ici, et nulle part ailleurs.
 */
export function teamMembers(people: readonly Person[], teamIds: readonly string[]): Person[] {
  return people.filter((p) => p.teamId !== null && teamIds.includes(p.teamId));
}

/**
 * Audience `categories` : UNION des personnes dont la catégorie d'âge est choisie (« Sans catégorie » compris),
 * des admins et coordinateurs si le groupe `staff` est coché, des coachs si `coaches` l'est.
 * Une seule passe sur `people` : chacun n'apparaît qu'une fois, dans l'ordre d'origine.
 */
export function categoriesAudience(people: readonly Person[], audience: Pick<Audience, "categories" | "noCategory" | "groups">): Person[] {
  const staff = audience.groups.includes("staff");
  const coaches = audience.groups.includes("coaches");
  return people.filter((p) => (p.category === null ? audience.noCategory : audience.categories.includes(p.category)) || (staff && p.isStaff) || (coaches && p.isCoach));
}

export function audiencePeople(people: readonly Person[], audience: Audience): Person[] {
  switch (audience.type) {
    case "all":
      return [...people];
    case "staff":
      return people.filter((p) => p.staff);
    case "categories":
      return categoriesAudience(people, audience);
    case "teams":
      return teamMembers(people, audience.teamIds);
  }
}

function audienceOfRow(row: PollRow): Audience {
  return { type: row.audience_type, categories: row.audience_categories, noCategory: row.audience_no_category, teamIds: row.audience_team_ids, groups: row.audience_groups ?? [] };
}

/** Combien de personnes seraient visées, et combien peuvent voir le sondage. N'écrit rien. */
export async function audiencePreview(ctx: PollCtx, raw: PollAudienceDto): Promise<PollAudiencePreviewDto> {
  const teams = await loadTeams(ctx.db, ctx.clubId);
  const people = await loadPeople(ctx.db, ctx.clubId, teams);
  const targeted = audiencePeople(people, validateAudience(raw, people, teams));
  const reachable = await reachableSet(ctx.db, ctx.clubId);
  const reachableCount = targeted.filter((p) => reachable.has(p.id)).length;
  return { targeted: targeted.length, reachable: reachableCount, unreachable: targeted.length - reachableCount };
}

// ─── Brouillons ──────────────────────────────────────────────────────────────

export function toDto(row: PollRow, options: readonly OptionRow[], now: Date): PollDto {
  return {
    id: row.id,
    scope: row.scope,
    title: row.title ?? null,
    question: row.question,
    details: row.details,
    answerType: row.answer_type,
    options: options.filter((o) => o.poll_id === row.id).sort((a, b) => a.position - b.position).map((o) => ({ id: o.id, position: o.position, label: o.label })),
    audience: { type: row.audience_type, categories: [...row.audience_categories, ...(row.audience_no_category ? [null] : [])], teamIds: row.audience_team_ids, groups: row.audience_groups ?? [] },
    status: row.status,
    resultsVisibility: row.results_visibility,
    autoRemind: row.auto_remind,
    open: isOpen(row, now),
    closesAt: row.closes_at,
    sentAt: row.sent_at,
    closedAt: row.closed_at,
    createdAt: row.created_at,
    targeted: row.targeted_count,
    reachable: row.reachable_count,
  };
}

/** Ouvert : envoyé et pas encore arrivé à échéance. */
export function isOpen(row: Pick<PollRow, "status" | "closes_at">, now: Date): boolean {
  return row.status === "sent" && now.getTime() < Date.parse(row.closes_at);
}

export function checkedOptions(answerType: PollRow["answer_type"], options: readonly string[]): string[] {
  const labels = options.map((o) => o.trim());
  if (answerType === "text") {
    if (labels.length > 0) throw badRequest("Un sondage à réponse libre n'a pas de choix.", "POLL_OPTIONS_INVALID");
    return [];
  }
  if (labels.length < POLL_MIN_OPTIONS || labels.length > POLL_MAX_OPTIONS) throw badRequest(`Propose entre ${POLL_MIN_OPTIONS} et ${POLL_MAX_OPTIONS} choix.`, "POLL_OPTIONS_INVALID");
  if (new Set(labels.map((l) => l.toLocaleLowerCase("fr"))).size !== labels.length) throw badRequest("Chaque choix doit avoir un libellé différent.", "POLL_OPTIONS_INVALID");
  return labels;
}

export function checkedClosesAt(raw: string, now: Date): string {
  const at = Date.parse(raw);
  if (Number.isNaN(at) || at <= now.getTime()) throw badRequest("La date de fin du sondage doit être dans le futur.", "CLOSES_AT_PAST");
  return new Date(at).toISOString();
}

export async function loadPoll(ctx: PollCore, pollId: string): Promise<PollRow> {
  if (!UUID_PATTERN.test(pollId)) throw notFound("Sondage introuvable.");
  const { data, error } = await ctx.db.from("club_polls").select("*").eq("id", pollId).eq("club_id", ctx.clubId).maybeSingle();
  if (error) throw new Error(`Sondage illisible : ${error.message}`);
  if (!data) throw notFound("Sondage introuvable.");
  return data as PollRow;
}

export async function loadOptions(ctx: PollCore, pollId: string): Promise<OptionRow[]> {
  const { data, error } = await ctx.db.from("club_poll_options").select("id, poll_id, position, label").eq("poll_id", pollId).eq("club_id", ctx.clubId).order("position");
  if (error) throw new Error(`Choix illisibles : ${error.message}`);
  return (data ?? []) as OptionRow[];
}

export async function insertOptions(ctx: PollCore, pollId: string, labels: readonly string[]): Promise<void> {
  if (labels.length === 0) return;
  const { error } = await ctx.db.from("club_poll_options").insert(labels.map((label, position) => ({ poll_id: pollId, club_id: ctx.clubId, position, label })));
  if (error) throw new Error(`Enregistrement des choix échoué : ${error.message}`);
}

async function creatorLicencieId(ctx: PollCtx): Promise<string | null> {
  const { data } = await ctx.db.from("club_memberships").select("licencie_id").eq("id", ctx.membershipId).maybeSingle();
  return (data as { licencie_id: string | null } | null)?.licencie_id ?? null;
}

export async function getPoll(ctx: PollCore, pollId: string, now: Date = new Date()): Promise<PollDto> {
  const row = await loadPoll(ctx, pollId);
  return toDto(row, await loadOptions(ctx, row.id), now);
}

/** `scope` absent = sondages du club (comportement historique) ; `team` = sondages d'équipe, avec le nom de leurs équipes. */
export async function listPolls(ctx: PollCtx, now: Date = new Date(), scope: PollRow["scope"] = "club"): Promise<{ polls: PollDto[] }> {
  const rows = await fetchAll((from, to) => ctx.db.from("club_polls").select("*").eq("club_id", ctx.clubId).eq("scope", scope).order("created_at", { ascending: false }).range(from, to), "Sondages");
  const options = await fetchAll((from, to) => ctx.db.from("club_poll_options").select("id, poll_id, position, label").eq("club_id", ctx.clubId).order("poll_id").order("position").range(from, to), "Choix");
  const teams = scope === "team" ? await loadTeams(ctx.db, ctx.clubId) : null;
  const counts = await listCounts(ctx, (rows as PollRow[]).filter((r) => r.status !== "draft").map((r) => r.id));
  return {
    polls: (rows as PollRow[]).map((row) => {
      const dto = { ...toDto(row, options, now), ...(counts.get(row.id) ?? { answered: 0, noResponse: 0 }) };
      return teams ? { ...dto, teams: row.audience_team_ids.map((id) => ({ id, name: teams.get(id)?.name ?? "Équipe" })) } : dto;
    }),
  };
}

/**
 * `answered` et `noResponse` de chaque sondage envoyé, avec les règles de `results.totals`
 * (`noResponse` = joignables sans réponse). Deux requêtes, quel que soit le nombre de sondages.
 */
async function listCounts(ctx: PollCore, pollIds: readonly string[]): Promise<Map<string, { answered: number; noResponse: number }>> {
  const counts = new Map<string, { answered: number; noResponse: number }>();
  if (pollIds.length === 0) return counts;
  const [recipients, responses] = await Promise.all([
    fetchAll((from, to) => ctx.db.from("club_poll_recipients").select("poll_id, licencie_id, category, team_id, reachable").eq("club_id", ctx.clubId).in("poll_id", pollIds).order("poll_id").order("licencie_id").range(from, to), "Destinataires"),
    fetchAll((from, to) => ctx.db.from("club_poll_responses").select("poll_id, licencie_id").eq("club_id", ctx.clubId).in("poll_id", pollIds).order("poll_id").order("licencie_id").range(from, to), "Réponses"),
  ]);
  const answeredKeys = new Set((responses as { poll_id: string; licencie_id: string }[]).map((r) => `${r.poll_id}:${r.licencie_id}`));
  const byPoll = new Map<string, { recipient: RecipientRow; response: boolean | null }[]>();
  for (const recipient of recipients as RecipientRow[]) {
    const response = answeredKeys.has(`${recipient.poll_id}:${recipient.licencie_id}`) ? true : null;
    byPoll.set(recipient.poll_id, [...(byPoll.get(recipient.poll_id) ?? []), { recipient, response }]);
  }
  for (const id of pollIds) {
    const entries = byPoll.get(id) ?? [];
    counts.set(id, { answered: entries.filter((e) => e.response).length, noResponse: awaiting(entries).noResponse });
  }
  return counts;
}

export async function createDraft(ctx: PollCtx, dto: CreatePollDto, now: Date = new Date()): Promise<PollDto> {
  const labels = checkedOptions(dto.answerType, dto.options ?? []);
  const closesAt = checkedClosesAt(dto.closesAt, now);
  const teams = await loadTeams(ctx.db, ctx.clubId);
  const audience = validateAudience(dto.audience, await loadPeople(ctx.db, ctx.clubId, teams), teams);

  const { data, error } = await ctx.db
    .from("club_polls")
    .insert({
      club_id: ctx.clubId,
      scope: "club",
      title: dto.title,
      question: dto.question,
      details: dto.details || null,
      answer_type: dto.answerType,
      audience_type: audience.type,
      audience_categories: audience.categories,
      audience_no_category: audience.noCategory,
      audience_team_ids: audience.teamIds,
      audience_groups: audience.groups,
      closes_at: closesAt,
      results_visibility: dto.resultsVisibility ?? "staff",
      auto_remind: dto.autoRemind ?? true,
      created_by: ctx.userId,
      created_by_licencie_id: await creatorLicencieId(ctx),
    })
    .select("*")
    .single();
  if (error || !data) throw new Error(`Création du sondage échouée : ${error?.message}`);
  try {
    await insertOptions(ctx, data.id, labels);
  } catch (e) {
    await ctx.db.from("club_polls").delete().eq("id", data.id).eq("club_id", ctx.clubId);
    throw e;
  }
  return getPoll(ctx, data.id, now);
}

export async function updateDraft(ctx: PollCtx, pollId: string, dto: UpdatePollDto, now: Date = new Date()): Promise<PollDto> {
  const row = await loadPoll(ctx, pollId);
  if (row.status !== "draft") throw conflict("Ce sondage est déjà envoyé : il ne peut plus être modifié.", "POLL_ALREADY_SENT");
  const current = await loadOptions(ctx, row.id);

  const answerType = dto.answerType ?? row.answer_type;
  const labels = checkedOptions(answerType, dto.options ?? (dto.answerType && dto.answerType !== row.answer_type ? [] : current.map((o) => o.label)));
  const patch: Database["public"]["Tables"]["club_polls"]["Update"] = { answer_type: answerType, updated_at: now.toISOString() };
  if (dto.title !== undefined) patch.title = dto.title;
  if (dto.question !== undefined) patch.question = dto.question;
  if (dto.details !== undefined) patch.details = dto.details || null;
  if (dto.resultsVisibility !== undefined) patch.results_visibility = dto.resultsVisibility;
  if (dto.autoRemind !== undefined) patch.auto_remind = dto.autoRemind;
  if (dto.closesAt !== undefined) patch.closes_at = checkedClosesAt(dto.closesAt, now);
  if (dto.audience !== undefined) {
    const teams = await loadTeams(ctx.db, ctx.clubId);
    const audience = validateAudience(dto.audience, await loadPeople(ctx.db, ctx.clubId, teams), teams);
    Object.assign(patch, { audience_type: audience.type, audience_categories: audience.categories, audience_no_category: audience.noCategory, audience_team_ids: audience.teamIds, audience_groups: audience.groups });
  }

  const { data: updated, error } = await ctx.db.from("club_polls").update(patch).eq("id", row.id).eq("club_id", ctx.clubId).eq("status", "draft").select("id");
  if (error) throw new Error(`Modification du sondage échouée : ${error.message}`);
  if (!updated || updated.length === 0) throw conflict("Ce sondage est déjà envoyé : il ne peut plus être modifié.", "POLL_ALREADY_SENT");

  if (dto.options !== undefined || answerType !== row.answer_type) {
    await ctx.db.from("club_poll_options").delete().eq("poll_id", row.id).eq("club_id", ctx.clubId);
    await insertOptions(ctx, row.id, labels);
  }
  return getPoll(ctx, row.id, now);
}

/**
 * Supprime définitivement un sondage, quel que soit son statut. Ordre : notifications en attente
 * annulées, relances effacées, puis le sondage (cascade : options, destinataires, réponses).
 * Une notification déjà envoyée (ou en cours d'envoi) n'est pas touchée.
 */
export async function deletePoll(ctx: PollCore, pollId: string): Promise<void> {
  const row = await loadPoll(ctx, pollId);
  const { data: reminders, error: reminderError } = await ctx.db.from("response_reminders").select("id").eq("club_id", ctx.clubId).eq("subject_type", "club_poll").eq("subject_id", row.id);
  if (reminderError) throw new Error(`Relances illisibles : ${reminderError.message}`);
  // Réouvertures : une clé par réouverture (`poll:<id>:reopen:<epoch>`), retrouvée par son préfixe.
  const { data: reopened, error: reopenedError } = await ctx.db.from("notification_outbox").select("dedupe_key").eq("club_id", ctx.clubId).eq("kind", "POLL_REOPENED").eq("status", "pending");
  if (reopenedError) throw new Error(`Notifications illisibles : ${reopenedError.message}`);
  const reopenKeys = ((reopened ?? []) as { dedupe_key: string }[]).map((r) => r.dedupe_key).filter((key) => key.startsWith(`poll:${row.id}:reopen:`));
  const keys = [`poll:${row.id}:new`, `poll-auto:${row.id}`, ...reopenKeys, ...((reminders ?? []) as { id: string }[]).map((r) => reminderDedupeKey(r.id))];
  // « expired » est un statut déjà prévu par la file : le cron ne reprend que « pending ».
  const { error: outboxError } = await ctx.db.from("notification_outbox").update({ status: "expired" }).eq("club_id", ctx.clubId).eq("status", "pending").in("dedupe_key", keys);
  if (outboxError) throw new Error(`Annulation des notifications échouée : ${outboxError.message}`);
  const { error: remindersDeleteError } = await ctx.db.from("response_reminders").delete().eq("club_id", ctx.clubId).eq("subject_type", "club_poll").eq("subject_id", row.id);
  if (remindersDeleteError) throw new Error(`Suppression des relances échouée : ${remindersDeleteError.message}`);
  const { error } = await ctx.db.from("club_polls").delete().eq("id", row.id).eq("club_id", ctx.clubId);
  if (error) throw new Error(`Suppression du sondage échouée : ${error.message}`);
}

// ─── Envoi et clôture ────────────────────────────────────────────────────────

/** Texte de la notification : jamais la question (visible sur un écran verrouillé). */
export const POLL_NEW_TITLE = "Sondage du club";
export const POLL_NEW_BODY = "Le club te pose une question, réponds dans l'app.";

/** Titre et corps de la notification d'un nouveau sondage (jamais la question). */
export interface PollNotificationText {
  title: string;
  body: string;
}

/**
 * Fige l'audience d'un brouillon puis prévient les joignables : réserve l'envoi
 * (deux envois simultanés ne figent pas deux fois), enregistre les destinataires
 * (catégorie, équipe, « joignable »), notifie. 409 `POLL_EMPTY_AUDIENCE` si
 * personne n'est joignable. Partagé par les sondages du club et d'équipe.
 * `silentLicencieId` : destinataire comme les autres (figé, compté, joignable)
 * mais jamais notifié (le créateur d'un sondage d'équipe).
 */
export async function freezeAndNotify(ctx: PollCore, row: Pick<PollRow, "id">, people: readonly Person[], reachable: ReadonlySet<string>, text: PollNotificationText, now: Date, silentLicencieId: string | null = null): Promise<void> {
  const reachableIds = people.filter((p) => reachable.has(p.id)).map((p) => p.id);
  if (reachableIds.length === 0) throw conflict("Personne ne peut voir ce sondage dans l'app : l'audience est vide.", "POLL_EMPTY_AUDIENCE");

  // Réserve l'envoi d'abord : deux envois simultanés ne figent pas deux fois l'audience.
  const { data: claimed, error: claimError } = await ctx.db
    .from("club_polls")
    .update({ status: "sent", sent_at: now.toISOString(), updated_at: now.toISOString(), targeted_count: people.length, reachable_count: reachableIds.length })
    .eq("id", row.id)
    .eq("club_id", ctx.clubId)
    .eq("status", "draft")
    .select("id");
  if (claimError) throw new Error(`Envoi du sondage échoué : ${claimError.message}`);
  if (!claimed || claimed.length === 0) throw conflict("Ce sondage est déjà envoyé.", "POLL_ALREADY_SENT");

  try {
    const recipients = people.map((p) => ({ poll_id: row.id, club_id: ctx.clubId, licencie_id: p.id, category: p.category, team_id: p.teamId, reachable: reachable.has(p.id) }));
    for (let i = 0; i < recipients.length; i += INSERT_CHUNK) {
      const { error } = await ctx.db.from("club_poll_recipients").insert(recipients.slice(i, i + INSERT_CHUNK));
      if (error) throw new Error(`Enregistrement des destinataires échoué : ${error.message}`);
    }
  } catch (e) {
    // Retour au brouillon : rien de figé à moitié.
    await ctx.db.from("club_poll_recipients").delete().eq("poll_id", row.id).eq("club_id", ctx.clubId);
    await ctx.db.from("club_polls").update({ status: "draft", sent_at: null, targeted_count: null, reachable_count: null }).eq("id", row.id).eq("club_id", ctx.clubId);
    throw e;
  }

  const notified = reachableIds.filter((id) => id !== silentLicencieId);
  if (notified.length === 0) return;
  await notify(ctx.db, {
    clubId: ctx.clubId,
    kind: "POLL_NEW",
    dedupeKey: `poll:${row.id}:new`,
    licencieIds: notified,
    title: text.title,
    body: text.body,
    path: (slug) => paths.poll(slug, row.id),
  });
}

/**
 * Envoie un brouillon : fige les destinataires (licenciés actifs de l'audience,
 * avec leur catégorie, leur équipe et « joignable »), passe le sondage en `sent`,
 * puis prévient les seuls joignables.
 */
export async function sendPoll(ctx: PollCtx, pollId: string, now: Date = new Date()): Promise<PollDto> {
  const row = await loadPoll(ctx, pollId);
  if (row.status !== "draft") throw conflict("Ce sondage est déjà envoyé.", "POLL_ALREADY_SENT");
  // Un brouillon d'avant l'introduction du titre n'en a pas : il en faut un avant l'envoi.
  if (!row.title?.trim()) throw badRequest("Donne un titre au sondage avant de l'envoyer.", "POLL_TITLE_REQUIRED");
  if (Date.parse(row.closes_at) <= now.getTime()) throw conflict("La date de fin est passée : modifie-la avant d'envoyer.", "POLL_CLOSES_AT_PAST");

  const teams = await loadTeams(ctx.db, ctx.clubId);
  const people = audiencePeople(await loadPeople(ctx.db, ctx.clubId, teams), audienceOfRow(row));
  await freezeAndNotify(ctx, row, people, await reachableSet(ctx.db, ctx.clubId), { title: POLL_NEW_TITLE, body: POLL_NEW_BODY }, now);
  return getPoll(ctx, row.id, now);
}

/** Clôture à la main : `sent` → `closed`. */
export async function closePoll(ctx: PollCore, pollId: string, now: Date = new Date()): Promise<PollDto> {
  const row = await loadPoll(ctx, pollId);
  if (row.status === "draft") throw conflict("Ce sondage n'est pas encore envoyé.", "POLL_NOT_SENT");
  if (row.status === "closed") throw conflict("Ce sondage est déjà clos.", "POLL_ALREADY_CLOSED");
  const { data, error } = await ctx.db.from("club_polls").update({ status: "closed", closed_at: now.toISOString(), updated_at: now.toISOString() }).eq("id", row.id).eq("club_id", ctx.clubId).eq("status", "sent").select("id");
  if (error) throw new Error(`Clôture du sondage échouée : ${error.message}`);
  if (!data || data.length === 0) throw conflict("Ce sondage est déjà clos.", "POLL_ALREADY_CLOSED");
  return getPoll(ctx, row.id, now);
}

/** Au plus ce nombre de sondages d'équipe ouverts par équipe. */
export const TEAM_POLL_MAX_OPEN = 5;

/** Sondages d'équipe envoyés et encore ouverts qui visent `teamId` (le filtre est fait ici : aucun opérateur de tableau côté base). */
export async function openTeamPollCount(ctx: PollCore, teamId: string, now: Date): Promise<number> {
  const rows = await fetchAll<Pick<PollRow, "id" | "status" | "closes_at" | "audience_team_ids">>(
    (from, to) => ctx.db.from("club_polls").select("id, status, closes_at, audience_team_ids").eq("club_id", ctx.clubId).eq("scope", "team").eq("status", "sent").order("id").range(from, to),
    "Sondages d'équipe",
  );
  return rows.filter((r) => isOpen(r, now) && r.audience_team_ids.includes(teamId)).length;
}

/**
 * Texte de la notification de réouverture : ni la question ni le titre (écran verrouillé).
 * Ce n'est PAS une relance : rien dans `response_reminders`, le quota de relances ne bouge pas.
 */
export const POLL_REOPENED_TITLE = "Sondage rouvert";
export const POLL_REOPENED_BODY = "Le club a rouvert un sondage, réponds dans l'app.";
export const TEAM_POLL_REOPENED_BODY = "Ton coach a rouvert un sondage, réponds dans l'app.";

/**
 * Rouvre aux réponses un sondage clos (à la main) ou échu (`sent` dont la date de fin est passée) ;
 * partagé par la route admin et la route coach (le coach vérifie ses droits avant, `row` vient de
 * `managedTeamPoll`).
 *
 * - Brouillon : 409 `POLL_NOT_SENT` ; déjà ouvert : 409 `POLL_ALREADY_OPEN`.
 * - `closesAt` fourni : même validation qu'à la création (`checkedClosesAt`). Absent : la date actuelle
 *   est gardée si elle est encore dans le futur, sinon 400 `POLL_CLOSES_AT_REQUIRED`.
 * - Sondage d'équipe : la limite de `TEAM_POLL_MAX_OPEN` sondages ouverts par équipe s'applique.
 * - Ne touche ni les destinataires, ni les réponses, ni les compteurs figés, ni l'historique des relances.
 * - La mise à jour est conditionnelle à l'état lu (statut ET date de fin) : de deux réouvertures
 *   simultanées, une seule réussit, l'autre reçoit 409 `POLL_ALREADY_OPEN`.
 * - Notifie (`POLL_REOPENED`) les joignables sans réponse, sauf, pour un sondage d'équipe, la fiche qui le signe.
 *   La clé de déduplication porte l'instant de la réouverture : une deuxième réouverture notifie de nouveau.
 * - La relance automatique 48 h avant la fin (`poll-auto:<id>`) garde sa clé : si elle est déjà partie avant
 *   la clôture, elle ne repart pas après la réouverture (`runReminders` ignore une clé déjà vue).
 */
export async function reopenPoll(ctx: PollCore, row: PollRow, closesAt: string | undefined, now: Date): Promise<PollDto> {
  if (row.status === "draft") throw conflict("Ce sondage n'est pas encore envoyé.", "POLL_NOT_SENT");
  if (isOpen(row, now)) throw conflict("Ce sondage est déjà ouvert.", "POLL_ALREADY_OPEN");

  let newClosesAt: string;
  if (closesAt !== undefined) newClosesAt = checkedClosesAt(closesAt, now);
  else if (Date.parse(row.closes_at) > now.getTime()) newClosesAt = row.closes_at;
  else throw badRequest("La date de fin est passée : choisis une nouvelle date pour rouvrir le sondage.", "POLL_CLOSES_AT_REQUIRED");

  if (row.scope === "team") {
    for (const teamId of row.audience_team_ids) {
      if ((await openTeamPollCount(ctx, teamId, now)) >= TEAM_POLL_MAX_OPEN) throw conflict(`Cette équipe a déjà ${TEAM_POLL_MAX_OPEN} sondages ouverts : clos-en un avant d'en rouvrir un autre.`, "TOO_MANY_OPEN_TEAM_POLLS");
    }
  }

  const { data, error } = await ctx.db
    .from("club_polls")
    .update({ status: "sent", closed_at: null, closes_at: newClosesAt, updated_at: now.toISOString() })
    .eq("id", row.id)
    .eq("club_id", ctx.clubId)
    .eq("status", row.status)
    .eq("closes_at", row.closes_at)
    .select("id");
  if (error) throw new Error(`Réouverture du sondage échouée : ${error.message}`);
  if (!data || data.length === 0) throw conflict("Ce sondage est déjà ouvert.", "POLL_ALREADY_OPEN");

  await notifyReopened(ctx, row, now);
  return getPoll(ctx, row.id, now);
}

/** Prévient les joignables sans réponse (`notify` n'échoue jamais : il journalise lui-même une mise en file ratée). */
async function notifyReopened(ctx: PollCore, row: PollRow, now: Date): Promise<void> {
  const silent = row.scope === "team" ? row.created_by_licencie_id : null;
  const targets = (await loadEntries(ctx, row.id)).filter((e) => e.recipient.reachable && !e.response && (silent === null || e.recipient.licencie_id !== silent)).map((e) => e.recipient.licencie_id);
  if (targets.length === 0) return;
  await notify(ctx.db, {
    clubId: ctx.clubId,
    kind: "POLL_REOPENED",
    dedupeKey: `poll:${row.id}:reopen:${now.getTime()}`,
    licencieIds: targets,
    title: POLL_REOPENED_TITLE,
    body: row.scope === "team" ? TEAM_POLL_REOPENED_BODY : POLL_REOPENED_BODY,
    path: (slug) => paths.poll(slug, row.id),
  });
}

// ─── Résultats et destinataires ──────────────────────────────────────────────

export interface RecipientFilter {
  /** `no_response` (joignables sans réponse), `answered`, `unreachable` (non joignables sans réponse) ou `option:<id>`. */
  status?: string;
  /** Catégories voulues (`null` = Sans catégorie) ; absent = toutes. */
  categories?: (string | null)[];
  /** Recherche sur le prénom et le nom (accents et casse ignorés). */
  q?: string;
}

interface Entry {
  recipient: RecipientRow;
  firstName: string;
  lastName: string;
  teamName: string | null;
  response: ResponseRow | null;
}

const normalizeText = (value: string): string => value.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("fr").trim();

/** Destinataires figés, avec leur réponse (jointure faite ici : aucune liste d'identifiants dans l'URL). */
async function loadEntries(ctx: PollCore, pollId: string): Promise<Entry[]> {
  const [recipients, responses, names, teams] = await Promise.all([
    fetchAll((from, to) => ctx.db.from("club_poll_recipients").select("poll_id, licencie_id, category, team_id, reachable").eq("poll_id", pollId).eq("club_id", ctx.clubId).order("licencie_id").range(from, to), "Destinataires"),
    fetchAll((from, to) => ctx.db.from("club_poll_responses").select("poll_id, licencie_id, option_ids, text_answer, answered_at").eq("poll_id", pollId).eq("club_id", ctx.clubId).order("licencie_id").range(from, to), "Réponses"),
    fetchAll((from, to) => ctx.db.from("licencies").select("id, first_name, last_name").eq("club_id", ctx.clubId).order("id").range(from, to), "Licenciés"),
    loadTeams(ctx.db, ctx.clubId),
  ]);
  const nameOf = new Map(names.map((l) => [l.id, l]));
  const responseOf = new Map((responses as ResponseRow[]).map((r) => [r.licencie_id, r]));
  return (recipients as RecipientRow[]).map((recipient) => ({
    recipient,
    firstName: nameOf.get(recipient.licencie_id)?.first_name ?? "",
    lastName: nameOf.get(recipient.licencie_id)?.last_name ?? "",
    teamName: recipient.team_id ? (teams.get(recipient.team_id)?.name ?? null) : null,
    response: responseOf.get(recipient.licencie_id) ?? null,
  }));
}

/** Catégories d'un filtre : celles des destinataires figés ou celles qui existent aujourd'hui, sinon 400 `UNKNOWN_CATEGORY`. */
async function checkFilterCategories(ctx: PollCore, entries: readonly Entry[], values: readonly (string | null)[] | undefined): Promise<Set<string | null> | null> {
  if (!values) return null;
  const known = new Set(entries.map((e) => e.recipient.category));
  if (values.some((v) => !known.has(v))) {
    for (const c of (await listCategories(ctx)).categories) known.add(c.category);
  }
  for (const value of values) if (!known.has(value)) unknownCategory(value);
  return new Set(values);
}

function applyFilter(entries: readonly Entry[], categories: Set<string | null> | null, status: string | undefined, q: string | undefined, options: readonly OptionRow[]): Entry[] {
  let optionId: string | null = null;
  if (status !== undefined) {
    if (status.startsWith("option:")) {
      optionId = status.slice("option:".length);
      if (!options.some((o) => o.id === optionId)) throw badRequest("Choix inconnu pour ce sondage.", "INVALID_STATUS");
    } else if (!["no_response", "answered", "unreachable"].includes(status)) {
      throw badRequest("status doit valoir no_response, answered, unreachable ou option:<id>.", "INVALID_STATUS");
    }
  }
  const needle = q ? normalizeText(q) : "";
  return entries.filter((e) => {
    if (categories && !categories.has(e.recipient.category)) return false;
    // `no_response` = joignables sans réponse (ceux qu'on relance) ; `unreachable` = non joignables sans réponse.
    if (status === "no_response" && (e.response || !e.recipient.reachable)) return false;
    if (status === "answered" && !e.response) return false;
    if (status === "unreachable" && (e.response || e.recipient.reachable)) return false;
    if (optionId && !(e.response?.option_ids ?? []).includes(optionId)) return false;
    if (needle && !normalizeText(`${e.firstName} ${e.lastName} ${e.lastName} ${e.firstName}`).includes(needle)) return false;
    return true;
  });
}

/** Sans réponse : les joignables (à relancer) d'un côté, les non joignables (rien à faire dans l'app) de l'autre. */
function awaiting(entries: readonly { recipient: Pick<RecipientRow, "reachable">; response: unknown }[]): { noResponse: number; unreachableNoResponse: number } {
  return {
    noResponse: entries.filter((e) => !e.response && e.recipient.reachable).length,
    unreachableNoResponse: entries.filter((e) => !e.response && !e.recipient.reachable).length,
  };
}

function countOptions(options: readonly OptionRow[], entries: readonly Entry[]): { id: string; label: string; count: number }[] {
  return options.map((o) => ({ id: o.id, label: o.label, count: entries.filter((e) => (e.response?.option_ids ?? []).includes(o.id)).length }));
}

export async function pollResults(ctx: PollCore, pollId: string, filter: { categories?: (string | null)[] } = {}, now: Date = new Date()): Promise<PollResultsDto> {
  const row = await loadPoll(ctx, pollId);
  if (row.status === "draft") throw conflict("Ce sondage n'est pas encore envoyé.", "POLL_NOT_SENT");
  const options = row.answer_type === "text" ? [] : await loadOptions(ctx, row.id);
  const all = await loadEntries(ctx, row.id);
  const entries = applyFilter(all, await checkFilterCategories(ctx, all, filter.categories), undefined, undefined, options);

  const reachable = entries.filter((e) => e.recipient.reachable).length;
  const answered = entries.filter((e) => e.response).length; // y compris un non joignable à l'envoi qui a répondu depuis
  const groups = new Map<string | null, Entry[]>();
  for (const e of entries) groups.set(e.recipient.category, [...(groups.get(e.recipient.category) ?? []), e]);

  return {
    pollId: row.id,
    title: row.title ?? null,
    answerType: row.answer_type,
    status: row.status,
    open: isOpen(row, now),
    closesAt: row.closes_at,
    totals: { targeted: entries.length, reachable, unreachable: entries.length - reachable, answered, ...awaiting(entries) },
    options: countOptions(options, entries),
    byCategory: [...groups.entries()]
      .sort(([a], [b]) => compareCategories(a, b))
      .map(([category, group]) => ({
        category,
        label: category ?? NO_CATEGORY_LABEL,
        targeted: group.length,
        reachable: group.filter((e) => e.recipient.reachable).length,
        answered: group.filter((e) => e.response).length,
        ...awaiting(group),
        options: countOptions(options, group),
      })),
    reminders: await pollReminders(ctx, row.id, all),
  };
}

export const pollSubject = (ctx: PollCore, pollId: string) => ({ clubId: ctx.clubId, subjectType: "club_poll" as const, subjectId: pollId });

/** Historique des relances ; `answeredSince` = relancés qui ont répondu APRÈS la relance. */
async function pollReminders(ctx: PollCore, pollId: string, entries: readonly Entry[]): Promise<PollResultsDto["reminders"]> {
  const subject = pollSubject(ctx, pollId);
  const [status, recipients] = await Promise.all([reminderStatus(ctx.db, subject), reminderRecipients(ctx.db, subject)]);
  const answeredAt = new Map(entries.filter((e) => e.response).map((e) => [e.recipient.licencie_id, Date.parse(e.response!.answered_at)]));
  return {
    ...status,
    history: status.history.map((h) => ({
      ...h,
      recipients: h.count,
      answeredSince: (recipients.get(h.id) ?? []).filter((id) => (answeredAt.get(id) ?? -Infinity) > Date.parse(h.at)).length,
    })),
  };
}

/** Texte de la relance : jamais la question ni le message du responsable (écran verrouillé). */
export const POLL_REMINDER_TITLE = "Réponse attendue";
export const POLL_REMINDER_BODY = "Le club attend ta réponse à un sondage.";
/** Même relance pour un sondage d'équipe : la voix du coach, pas celle du club. */
export const TEAM_POLL_REMINDER_BODY = "Ton coach attend ta réponse à un sondage.";

/**
 * Relance les destinataires JOIGNABLES qui n'ont pas répondu, éventuellement
 * restreints à des catégories et/ou des licenciés. Un identifiant non éligible
 * est ignoré ; s'il ne reste personne : 409 `NOTHING_TO_REMIND`.
 */
export async function remindPoll(ctx: PollCtx, pollId: string, dto: PollRemindDto, now: Date = new Date()): Promise<PollRemindResultDto> {
  return remindPollAs(ctx, pollId, dto, { userId: ctx.userId, licencieId: await creatorLicencieId(ctx) }, { title: POLL_REMINDER_TITLE, body: POLL_REMINDER_BODY }, now);
}

/** Cœur de la relance : l'expéditeur (compte et/ou fiche) et le texte de la notification viennent de l'appelant. */
export async function remindPollAs(ctx: PollCore, pollId: string, dto: PollRemindDto, sender: { userId: string | null; licencieId: string | null }, text: PollNotificationText, now: Date): Promise<PollRemindResultDto> {
  const row = await loadPoll(ctx, pollId);
  if (row.status === "draft") throw conflict("Ce sondage n'est pas encore envoyé.", "POLL_NOT_SENT");
  if (!isOpen(row, now)) throw conflict("Ce sondage est clos.", "POLL_CLOSED");

  const all = await loadEntries(ctx, row.id);
  const categories = await checkFilterCategories(ctx, all, dto.categories);
  const wanted = dto.licencieIds ? new Set(dto.licencieIds) : null;
  // Sondage d'équipe : la fiche qui le signe répond comme les autres mais n'est jamais relancée.
  const silent = row.scope === "team" ? row.created_by_licencie_id : null;
  const targets = all
    .filter((e) => e.recipient.reachable && !e.response && (silent === null || e.recipient.licencie_id !== silent))
    .filter((e) => !categories || categories.has(e.recipient.category))
    .filter((e) => !wanted || wanted.has(e.recipient.licencie_id))
    .map((e) => e.recipient.licencie_id);
  if (targets.length === 0) throw conflict("Personne à relancer : tous les joignables ont répondu.", "NOTHING_TO_REMIND");

  const reminder = await recordReminder(ctx.db, { ...pollSubject(ctx, row.id), licencieIds: targets, sentByUserId: sender.userId, sentByLicencieId: sender.licencieId, message: dto.message, now });
  await notify(ctx.db, {
    clubId: ctx.clubId,
    kind: "POLL_REMINDER",
    dedupeKey: reminderDedupeKey(reminder.id),
    licencieIds: targets,
    title: text.title,
    body: text.body,
    path: (slug) => paths.poll(slug, row.id),
  });
  return { reminded: targets.length, reminders: await reminderStatus(ctx.db, pollSubject(ctx, row.id), now) };
}

function toRecipientDto(entry: Entry, options: readonly OptionRow[]): PollRecipientDto {
  const optionIds = entry.response?.option_ids ?? [];
  return {
    licencieId: entry.recipient.licencie_id,
    firstName: entry.firstName,
    lastName: entry.lastName,
    category: entry.recipient.category,
    team: entry.recipient.team_id && entry.teamName ? { id: entry.recipient.team_id, name: entry.teamName } : null,
    reachable: entry.recipient.reachable,
    response: entry.response ? { optionIds, optionLabels: optionIds.map((id) => options.find((o) => o.id === id)?.label).filter((l): l is string => Boolean(l)), text: entry.response.text_answer } : null,
    answeredAt: entry.response?.answered_at ?? null,
  };
}

const byName = (a: Entry, b: Entry): number => a.lastName.localeCompare(b.lastName, "fr") || a.firstName.localeCompare(b.firstName, "fr") || a.recipient.licencie_id.localeCompare(b.recipient.licencie_id);

async function filteredEntries(ctx: PollCore, pollId: string, filter: RecipientFilter): Promise<{ row: PollRow; entries: Entry[]; options: OptionRow[] }> {
  const row = await loadPoll(ctx, pollId);
  if (row.status === "draft") throw conflict("Ce sondage n'est pas encore envoyé.", "POLL_NOT_SENT");
  const options = row.answer_type === "text" ? [] : await loadOptions(ctx, row.id);
  const all = await loadEntries(ctx, row.id);
  const entries = applyFilter(all, await checkFilterCategories(ctx, all, filter.categories), filter.status, filter.q, options);
  return { row, entries: entries.sort(byName), options };
}

/** Destinataires d'un sondage envoyé, paginés (curseur opaque). Jamais de coordonnées ni de numéro de licence. */
export async function pollRecipients(ctx: PollCore, pollId: string, filter: RecipientFilter & { cursor?: string; limit?: number } = {}): Promise<PollRecipientListDto> {
  const offset = filter.cursor === undefined ? 0 : Number(filter.cursor);
  if (!Number.isInteger(offset) || offset < 0) throw badRequest("Curseur invalide.", "INVALID_CURSOR");
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
  const { entries, options } = await filteredEntries(ctx, pollId, filter);
  const page = entries.slice(offset, offset + limit);
  return { recipients: page.map((e) => toRecipientDto(e, options)), total: entries.length, nextCursor: offset + limit < entries.length ? String(offset + limit) : null };
}

// ─── Export CSV ──────────────────────────────────────────────────────────────

const CSV_HEADER = ["Prénom", "Nom", "Catégorie", "Équipe", "Titre", "Joignable", "Réponse", "Date de réponse"];

/** RFC 4180 ; une cellule qui commence par `= + - @` reçoit une apostrophe (pas de formule à l'ouverture dans un tableur). */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Mêmes colonnes que la liste des destinataires, tous les destinataires qui correspondent au filtre. BOM UTF-8 en tête, fins de ligne CRLF. */
export async function exportCsv(ctx: PollCtx, pollId: string, filter: RecipientFilter = {}): Promise<string> {
  const { row, entries, options } = await filteredEntries(ctx, pollId, filter);
  const lines = [CSV_HEADER, ...entries.map((e) => {
    const dto = toRecipientDto(e, options);
    const answer = dto.response ? (dto.response.text ?? dto.response.optionLabels.join(" | ")) : "";
    return [dto.firstName, dto.lastName, dto.category ?? NO_CATEGORY_LABEL, dto.team?.name ?? "", row.title ?? "", dto.reachable ? "Oui" : "Non", answer, dto.answeredAt ?? ""];
  })];
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
}
