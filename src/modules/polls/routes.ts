import { Hono, type Context } from "hono";
import type { AppEnv } from "../../auth/context.js";
import { badRequest, forbidden } from "../../api-error.js";
import { requireAuth, requireClubMembership } from "../../auth/middleware.js";
import { createServiceSupabaseClient } from "../../db/client.js";
import { parse } from "../trainings/routes.js";
import { CreatePollDtoSchema, PollAudiencePreviewRequestDtoSchema, PollRemindDtoSchema, PollReopenDtoSchema, UpdatePollDtoSchema } from "../../contracts/polls.js";
import { audiencePreview, closePoll, createDraft, deletePoll, exportCsv, getPoll, listCategories, listPolls, listTeamOptions, pollRecipients, pollResults, remindPoll, reopenPoll, loadPoll, sendPoll, updateDraft, type PollCtx } from "./service.js";

/**
 * `/v1/clubs/{clubId}/polls` — sondages du club (espace admin).
 *
 * Le garde JWT laisse passer tout membre du club : chaque route vérifie
 * elle-même le rôle (`club_admin` ou `correspondant_club`), l'export CSV est
 * réservé à `club_admin`.
 */
export const pollsAdminRouter = new Hono<AppEnv>();
pollsAdminRouter.use("*", requireAuth, requireClubMembership);

const NO_STORE = { "Cache-Control": "no-store" };

/** Valeur de `categories` qui désigne « Sans catégorie ». */
export const NO_CATEGORY_PARAM = "_none";

function pollCtx(c: Context<AppEnv>): PollCtx {
  const { club, membershipId, roles } = c.get("club");
  return { db: createServiceSupabaseClient(), clubId: club.id, clubSlug: club.slug, userId: c.get("user").id, membershipId, roles };
}

function managerCtx(c: Context<AppEnv>): PollCtx {
  const ctx = pollCtx(c);
  if (!ctx.roles.includes("club_admin") && !ctx.roles.includes("correspondant_club")) {
    throw forbidden("Réservé aux administrateurs et aux correspondants du club.", "POLL_MANAGER_REQUIRED");
  }
  return ctx;
}

function categoriesQuery(c: Context<AppEnv>): (string | null)[] | undefined {
  const raw = c.req.query("categories");
  if (raw === undefined || raw === "") return undefined;
  return raw.split(",").map((v) => v.trim()).filter(Boolean).map((v) => (v === NO_CATEGORY_PARAM ? null : v));
}

function recipientFilter(c: Context<AppEnv>) {
  return { status: c.req.query("status") || undefined, categories: categoriesQuery(c), q: c.req.query("q") || undefined };
}

pollsAdminRouter.get("/teams", async (c) => c.json(await listTeamOptions(managerCtx(c)), 200, NO_STORE));
pollsAdminRouter.get("/categories", async (c) => c.json(await listCategories(managerCtx(c)), 200, NO_STORE));
pollsAdminRouter.get("/", async (c) => {
  const ctx = managerCtx(c);
  const scope = c.req.query("scope");
  if (scope !== undefined && scope !== "club" && scope !== "team") throw badRequest("scope doit valoir club ou team.", "INVALID_SCOPE");
  return c.json(await listPolls(ctx, new Date(), scope), 200, NO_STORE);
});
pollsAdminRouter.post("/", async (c) => {
  const ctx = managerCtx(c);
  return c.json(await createDraft(ctx, await parse(CreatePollDtoSchema, c)), 201, NO_STORE);
});
pollsAdminRouter.post("/audience-preview", async (c) => {
  const ctx = managerCtx(c);
  return c.json(await audiencePreview(ctx, (await parse(PollAudiencePreviewRequestDtoSchema, c)).audience), 200, NO_STORE);
});
pollsAdminRouter.get("/:pollId", async (c) => c.json(await getPoll(managerCtx(c), c.req.param("pollId")), 200, NO_STORE));
pollsAdminRouter.patch("/:pollId", async (c) => {
  const ctx = managerCtx(c);
  return c.json(await updateDraft(ctx, c.req.param("pollId"), await parse(UpdatePollDtoSchema, c)), 200, NO_STORE);
});
pollsAdminRouter.delete("/:pollId", async (c) => {
  await deletePoll(managerCtx(c), c.req.param("pollId"));
  return c.body(null, 204);
});
pollsAdminRouter.post("/:pollId/send", async (c) => c.json(await sendPoll(managerCtx(c), c.req.param("pollId")), 200, NO_STORE));
pollsAdminRouter.post("/:pollId/close", async (c) => c.json(await closePoll(managerCtx(c), c.req.param("pollId")), 200, NO_STORE));
pollsAdminRouter.post("/:pollId/reopen", async (c) => {
  const ctx = managerCtx(c);
  const body = await parse(PollReopenDtoSchema, c);
  return c.json(await reopenPoll(ctx, await loadPoll(ctx, c.req.param("pollId")), body.closesAt, new Date()), 200, NO_STORE);
});
pollsAdminRouter.post("/:pollId/remind", async (c) => {
  const ctx = managerCtx(c);
  return c.json(await remindPoll(ctx, c.req.param("pollId"), await parse(PollRemindDtoSchema, c)), 200, NO_STORE);
});
pollsAdminRouter.get("/:pollId/results", async (c) => c.json(await pollResults(managerCtx(c), c.req.param("pollId"), { categories: categoriesQuery(c) }), 200, NO_STORE));
pollsAdminRouter.get("/:pollId/recipients", async (c) => {
  const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
  return c.json(await pollRecipients(managerCtx(c), c.req.param("pollId"), { ...recipientFilter(c), cursor: c.req.query("cursor") || undefined, limit: Number.isFinite(limit) ? limit : undefined }), 200, NO_STORE);
});

/** GET …/export.csv — `club_admin` seulement (les réponses libres peuvent être sensibles). */
pollsAdminRouter.get("/:pollId/export.csv", async (c) => {
  const ctx = managerCtx(c);
  if (!ctx.roles.includes("club_admin")) throw forbidden("L'export est réservé aux administrateurs du club.", "POLL_EXPORT_ADMIN_ONLY");
  const csv = await exportCsv(ctx, c.req.param("pollId"), recipientFilter(c));
  return c.body(csv, 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="sondage.csv"', ...NO_STORE });
});
