import { Hono, type Context } from "hono";
import type { DbClient } from "../../db/client.js";
import type { AppEnv } from "../../auth/context.js";
import { badRequest, forbidden } from "../../api-error.js";
import { requireAnyClubRole, requireAuth, requireClubMembership } from "../../auth/middleware.js";
import { createServiceSupabaseClient } from "../../db/client.js";
import { resolvePublicClub, type PublicClub } from "../public/club-resolver.js";
import { licencieFromRequest } from "../public/credential.js";
import { parse } from "../trainings/routes.js";
import { CoachTaskWeekDtoSchema, CreateCoachTaskDtoSchema, UpdateCoachTaskDtoSchema } from "../../contracts/coach-tasks.js";
import { checklistFor, createTask, currentWeek, deleteTask, historyFor, listForAdmin, mondayOf, setDone, updateTask } from "./service.js";

/** Checklist hebdomadaire des coachs — voir docs/COACH_TASKS.md. */

const NO_STORE = { "Cache-Control": "no-store" };

function weekOf(raw: string | undefined, timezone: string): string {
  return raw ? mondayOf(raw) : currentWeek(timezone);
}

/** `/v1/clubs/{clubId}/coach-tasks` — les admins du club affectent les tâches. */
export const coachTasksAdminRouter = new Hono<AppEnv>();
coachTasksAdminRouter.use("*", requireAuth, requireClubMembership, requireAnyClubRole(["club_admin"]));

coachTasksAdminRouter.get("/", async (c) => {
  const { club } = c.get("club");
  return c.json(await listForAdmin(createServiceSupabaseClient(), club.id, weekOf(c.req.query("week"), club.timezone)), 200, NO_STORE);
});

/** GET …/coach-tasks/history?taskId=&licencieId= — chaque coche / décoche, avec le jour et l'heure. */
coachTasksAdminRouter.get("/history", async (c) => {
  const history = await historyFor(createServiceSupabaseClient(), c.get("club").club.id, { taskId: c.req.query("taskId") || undefined, licencieId: c.req.query("licencieId") || undefined });
  return c.json(history, 200, NO_STORE);
});

coachTasksAdminRouter.post("/", async (c) => {
  const body = await parse(CreateCoachTaskDtoSchema, c);
  const { club } = c.get("club");
  const id = await createTask(createServiceSupabaseClient(), club.id, body, { userId: c.get("user").id, timezone: club.timezone });
  return c.json({ id }, 201, NO_STORE);
});

coachTasksAdminRouter.patch("/:taskId", async (c) => {
  const body = await parse(UpdateCoachTaskDtoSchema, c);
  await updateTask(createServiceSupabaseClient(), c.get("club").club.id, c.req.param("taskId"), body);
  return c.body(null, 204);
});

coachTasksAdminRouter.delete("/:taskId", async (c) => {
  await deleteTask(createServiceSupabaseClient(), c.get("club").club.id, c.req.param("taskId"));
  return c.body(null, 204);
});

/**
 * `/v1/public/clubs/{clubSlug}/coach-tasks` — « Ma checklist de la semaine »
 * du coach connecté (compte, session d'appareil ou lien personnel).
 */
interface PublicEnv {
  Variables: { supabase: DbClient; publicClub: PublicClub };
}

export const publicCoachTasksRouter = new Hono<PublicEnv>();
publicCoachTasksRouter.use("*", resolvePublicClub<PublicEnv>());

/** Semaine cochable : la semaine en cours ou une semaine passée, jamais une semaine à venir. */
function checkableWeek(c: Context<PublicEnv>, raw: string | undefined): string {
  const now = currentWeek(c.get("publicClub").timezone);
  const week = raw ? mondayOf(raw) : now;
  if (week > now) throw badRequest("Impossible de cocher une semaine à venir.", "FUTURE_WEEK");
  return week;
}

/**
 * Gestion depuis l'espace licencié : réservée aux licenciés actifs cochés
 * « Admin » dans Joueurs (`public_admin`), mêmes droits que la page
 * Administration > Tâches coachs.
 */
async function requirePublicAdmin(c: Context<PublicEnv>): Promise<{ db: DbClient; clubId: string; timezone: string }> {
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const me = await licencieFromRequest(c.req, db, club.id);
  const { data } = await db.from("licencies").select("public_admin, active").eq("id", me.id).eq("club_id", club.id).maybeSingle();
  const row = data as { public_admin: boolean | null; active: boolean | null } | null;
  if (me.weakLink || row?.public_admin !== true || row.active === false) throw forbidden("Réservé aux admins du club.", "NOT_CLUB_ADMIN");
  return { db, clubId: club.id, timezone: club.timezone };
}

publicCoachTasksRouter.get("/admin", async (c) => {
  const { db, clubId, timezone } = await requirePublicAdmin(c);
  return c.json(await listForAdmin(db, clubId, weekOf(c.req.query("week"), timezone)), 200, NO_STORE);
});

publicCoachTasksRouter.get("/admin/history", async (c) => {
  const { db, clubId } = await requirePublicAdmin(c);
  return c.json(await historyFor(db, clubId, { taskId: c.req.query("taskId") || undefined, licencieId: c.req.query("licencieId") || undefined }), 200, NO_STORE);
});

publicCoachTasksRouter.post("/admin", async (c) => {
  const { db, clubId, timezone } = await requirePublicAdmin(c);
  const body = await parse(CreateCoachTaskDtoSchema, c);
  const id = await createTask(db, clubId, body, { userId: null, timezone });
  return c.json({ id }, 201, NO_STORE);
});

publicCoachTasksRouter.patch("/admin/:taskId", async (c) => {
  const { db, clubId } = await requirePublicAdmin(c);
  const body = await parse(UpdateCoachTaskDtoSchema, c);
  await updateTask(db, clubId, c.req.param("taskId"), body);
  return c.body(null, 204);
});

publicCoachTasksRouter.delete("/admin/:taskId", async (c) => {
  const { db, clubId } = await requirePublicAdmin(c);
  await deleteTask(db, clubId, c.req.param("taskId"));
  return c.body(null, 204);
});

publicCoachTasksRouter.get("/", async (c) => {
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const me = await licencieFromRequest(c.req, db, club.id);
  return c.json(await checklistFor(db, club.id, me, weekOf(c.req.query("week"), club.timezone)), 200, NO_STORE);
});

publicCoachTasksRouter.put("/:taskId/done", async (c) => {
  const body = await parse(CoachTaskWeekDtoSchema, c);
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const me = await licencieFromRequest(c.req, db, club.id);
  const week = checkableWeek(c, body.week);
  await setDone(db, club.id, me, c.req.param("taskId"), week, true);
  return c.json(await checklistFor(db, club.id, me, week), 200, NO_STORE);
});

publicCoachTasksRouter.delete("/:taskId/done", async (c) => {
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const me = await licencieFromRequest(c.req, db, club.id);
  const week = checkableWeek(c, c.req.query("week"));
  await setDone(db, club.id, me, c.req.param("taskId"), week, false);
  return c.json(await checklistFor(db, club.id, me, week), 200, NO_STORE);
});
