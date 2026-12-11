import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { CoachTaskListDto, MyCoachChecklistDto } from "../../contracts/coach-tasks.js";

/** Checklist hebdomadaire des coachs (docs/COACH_TASKS.md). Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { adminlic: "al@example.test", admin: "admin@example.test", coach1: "c1@example.test", coach2: "c2@example.test", joueur: "j@example.test", adminb: "b@example.test" };

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return {
    ...actual,
    verifyAccessToken: vi.fn(async (token: string) => {
      const id = token.replace(/^jwt-/, "");
      if (!users[id]) throw new Error("jeton invalide");
      return { id, email: users[id], emailConfirmed: true };
    }),
  };
});

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");
const { mondayOf, recursOn, currentWeek } = await import("./service.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", name: "Club B", ffbb_club_id: "B1" };
const COACH1 = "44444444-4444-4444-8444-000000000001";
const COACH2 = "44444444-4444-4444-8444-000000000002";
const JOUEUR = "44444444-4444-4444-8444-000000000003";
const ADMIN_LIC = "44444444-4444-4444-8444-000000000004";
const COACH_B = "44444444-4444-4444-8444-000000000009";
const M_ADMIN = "55555555-5555-4555-8555-00000000000a";
const M_ADMIN_B = "55555555-5555-4555-8555-00000000000b";

function lic(id: string, firstName: string, coach: boolean, clubId = CLUB_A.id): FakeLicencieRow {
  return { id, club_id: clubId, first_name: firstName, last_name: "MARTIN", license_number: null, birth_date: "1990-01-01", email: null, phone: null, photo_url: null, active: true, team_id: null, public_coach: coach } as FakeLicencieRow;
}

const call = (path: string, init: { method?: string; body?: unknown; as?: string } = {}) =>
  app.request(path, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...(init.as ? { authorization: `Bearer jwt-${init.as}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const admin = (path = "", init: Parameters<typeof call>[1] = {}) => call(`/v1/clubs/${CLUB_A.id}/coach-tasks${path}`, { as: "admin", ...init });
const mine = (path = "", init: Parameters<typeof call>[1] = {}) => call(`/v1/public/clubs/club-a/coach-tasks${path}`, init);
const json = async <T>(res: Response) => (await res.json()) as T;
const WEEK = currentWeek("Europe/Paris");

async function create(body: Record<string, unknown>): Promise<string> {
  const res = await admin("", { method: "POST", body });
  expect(res.status).toBe(201);
  return (await json<{ id: string }>(res)).id;
}

beforeEach(() => {
  resetRateLimits();
  const link = (user: string, licencieId: string, clubId = CLUB_A.id) => ({ id: `${user}-${licencieId}`, club_id: clubId, user_id: user, licencie_id: licencieId, status: "active", source: "personal_link", created_at: "2026-01-01T00:00:00Z" });
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    licencies: [lic(COACH1, "Paul", true), lic(COACH2, "Léa", true), lic(JOUEUR, "Tom", false), { ...lic(ADMIN_LIC, "Inès", false), public_admin: true } as FakeLicencieRow, lic(COACH_B, "Zoé", true, CLUB_B.id)],
    memberships: [
      { id: M_ADMIN, club_id: CLUB_A.id, user_id: "admin", status: "active" },
      { id: M_ADMIN_B, club_id: CLUB_B.id, user_id: "adminb", status: "active" },
    ],
    roles: [
      { membership_id: M_ADMIN, role: "club_admin", scope_team_id: null },
      { membership_id: M_ADMIN_B, role: "club_admin", scope_team_id: null },
    ],
    accountLinks: [link("coach1", COACH1), link("coach2", COACH2), link("joueur", JOUEUR), link("adminlic", ADMIN_LIC)],
    authUsers: Object.entries(users).map(([id, email]) => ({ id, email })),
  } as Partial<FakeClubSupabaseState>);
});

describe("semaines et récurrence", () => {
  it("ramène une date à son lundi", () => {
    expect(mondayOf("2026-12-03")).toBe("2026-11-30");
    expect(mondayOf("2026-11-30")).toBe("2026-11-30");
    expect(mondayOf("2026-12-06")).toBe("2026-11-30");
  });

  it("toutes les deux semaines : une semaine sur deux à partir du départ", () => {
    const task = { recurrence: "biweekly" as const, start_week: "2026-11-30" };
    expect(recursOn(task, "2026-11-23")).toBe(false);
    expect(recursOn(task, "2026-11-30")).toBe(true);
    expect(recursOn(task, "2026-12-07")).toBe(false);
    expect(recursOn(task, "2026-12-14")).toBe(true);
  });

  it("mensuelle : la première semaine du mois (lundi entre le 1er et le 7)", () => {
    const task = { recurrence: "monthly" as const, start_week: "2026-11-02" };
    expect(recursOn(task, "2026-11-30")).toBe(false);
    expect(recursOn(task, "2026-12-07")).toBe(true);
    expect(recursOn(task, "2027-01-04")).toBe(true);
  });
});

describe("administration", () => {
  it("réservée aux admins du club", async () => {
    expect((await call(`/v1/clubs/${CLUB_A.id}/coach-tasks`)).status).toBe(401);
    // Hors du club : le club reste invisible.
    expect((await call(`/v1/clubs/${CLUB_A.id}/coach-tasks`, { as: "adminb" })).status).toBe(404);
  });

  it("une tâche pour tous les coachs : chaque coach actif est concerné, pas les joueurs", async () => {
    await create({ title: "Remplir la feuille de présence", licencieId: null, recurrence: "weekly" });
    const list = await json<CoachTaskListDto>(await admin());
    expect(list.week).toBe(WEEK);
    expect(list.coaches.map((c) => c.id).sort()).toEqual([COACH1, COACH2].sort());
    expect(list.tasks[0].targets.map((t) => t.licencieId).sort()).toEqual([COACH1, COACH2].sort());
    expect(list.tasks[0].dueThisWeek).toBe(true);
  });

  it("refuse un coach d'un autre club", async () => {
    const res = await admin("", { method: "POST", body: { title: "X", licencieId: COACH_B, recurrence: "once" } });
    expect(res.status).toBe(404);
  });

  it("modifie et supprime une tâche, jamais celle d'un autre club", async () => {
    const id = await create({ title: "Appeler les parents", licencieId: COACH1, recurrence: "once" });
    expect((await admin(`/${id}`, { method: "PATCH", body: { title: "Appeler les parents U11" } })).status).toBe(204);
    expect(state.coachTasks[0].title).toBe("Appeler les parents U11");
    expect((await call(`/v1/clubs/${CLUB_B.id}/coach-tasks/${id}`, { method: "DELETE", as: "adminb" })).status).toBe(404);
    expect((await admin(`/${id}`, { method: "DELETE" })).status).toBe(204);
    expect(state.coachTasks).toHaveLength(0);
  });

  it("voit qui a coché", async () => {
    const id = await create({ title: "Ranger le matériel", licencieId: null, recurrence: "weekly" });
    await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} });
    const list = await json<CoachTaskListDto>(await admin());
    expect(list.tasks[0].targets.find((t) => t.licencieId === COACH1)?.done).toBe(true);
    expect(list.tasks[0].targets.find((t) => t.licencieId === COACH2)?.done).toBe(false);
  });
});

describe("checklist du coach", () => {
  it("ne montre que les tâches du coach et les tâches de tous les coachs", async () => {
    await create({ title: "Pour tous", licencieId: null, recurrence: "weekly" });
    await create({ title: "Pour Léa", licencieId: COACH2, recurrence: "weekly" });
    const paul = await json<MyCoachChecklistDto>(await mine("", { as: "coach1" }));
    expect(paul.isCoach).toBe(true);
    expect(paul.items.map((i) => i.title)).toEqual(["Pour tous"]);
    const tom = await json<MyCoachChecklistDto>(await mine("", { as: "joueur" }));
    expect(tom).toEqual({ week: WEEK, isCoach: false, items: [] });
  });

  it("coche puis décoche", async () => {
    const id = await create({ title: "Pour tous", licencieId: null, recurrence: "weekly" });
    const checked = await json<MyCoachChecklistDto>(await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} }));
    expect(checked.items[0].done).toBe(true);
    // Deuxième clic : idempotent.
    expect((await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} })).status).toBe(200);
    expect(state.coachTaskCompletions).toHaveLength(1);
    const unchecked = await json<MyCoachChecklistDto>(await mine(`/${id}/done?week=${WEEK}`, { method: "DELETE", as: "coach1" }));
    expect(unchecked.items[0].done).toBe(false);
    expect(state.coachTaskCompletions).toHaveLength(0);
  });

  it("refuse de cocher la tâche d'un autre coach ou une semaine à venir", async () => {
    const id = await create({ title: "Pour Léa", licencieId: COACH2, recurrence: "weekly" });
    expect((await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} })).status).toBe(403);
    const next = mondayOf(new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10));
    expect((await mine(`/${id}/done`, { method: "PUT", as: "coach2", body: { week: next } })).status).toBe(400);
  });

  it("une tâche unique non faite reste (en retard) les semaines suivantes, puis disparaît une fois cochée", async () => {
    const last = mondayOf(new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10));
    const id = await create({ title: "Rendre les maillots", licencieId: COACH1, recurrence: "once", startWeek: last });
    const now = await json<MyCoachChecklistDto>(await mine("", { as: "coach1" }));
    expect(now.items).toEqual([expect.objectContaining({ taskId: id, done: false, overdue: true })]);
    await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} });
    const after = await json<MyCoachChecklistDto>(await mine(`?week=${mondayOf(new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10))}`, { as: "coach1" }));
    expect(after.items).toEqual([]);
  });

  it("les tâches d'un club ne fuient pas dans un autre", async () => {
    await create({ title: "Club A seulement", licencieId: null, recurrence: "weekly" });
    state.accountLinks.push({ id: "b", club_id: CLUB_B.id, user_id: "coach1", licencie_id: COACH_B, status: "active", source: "personal_link", created_at: "2026-01-01T00:00:00Z" });
    const res = await call("/v1/public/clubs/club-b/coach-tasks", { as: "coach1" });
    expect((await json<MyCoachChecklistDto>(res)).items).toEqual([]);
  });
});

describe("historique des coches (admin)", () => {
  it("journalise chaque coche et décoche, le plus récent d'abord, sans doublon pour un clic sans effet", async () => {
    const id = await create({ title: "Pour tous", licencieId: null, recurrence: "weekly" });
    // Une minute entre chaque clic : l'ordre du journal ne dépend pas de la vitesse du test.
    let clock = Date.now();
    const tick = () => vi.setSystemTime((clock += 60_000));
    vi.useFakeTimers({ toFake: ["Date"] });
    const put = () => (tick(), mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} }));
    const del = () => (tick(), mine(`/${id}/done?week=${WEEK}`, { method: "DELETE", as: "coach1" }));
    await put();
    await put(); // déjà coché : pas de nouvel événement
    await del();
    await put();
    await del();
    await del(); // déjà décoché
    await mine(`/${id}/done`, { method: "PUT", as: "coach2", body: {} });
    vi.useRealTimers();

    const all = await json<{ events: { action: string; firstName: string; taskTitle: string; week: string; at: string }[] }>(await admin("/history"));
    expect(all.events).toHaveLength(5);
    expect(all.events.every((e) => e.taskTitle === "Pour tous" && e.week === WEEK && !Number.isNaN(Date.parse(e.at)))).toBe(true);

    const paul = await json<{ events: { action: string }[] }>(await admin(`/history?licencieId=${COACH1}`));
    // Ordre chronologique : coche, décoche, recoche, décoche.
    expect(paul.events.map((e) => e.action).reverse()).toEqual(["checked", "unchecked", "checked", "unchecked"]);
  });

  it("réservé aux admins, et cloisonné par club", async () => {
    expect((await call(`/v1/clubs/${CLUB_A.id}/coach-tasks/history`, { as: "coach1" })).status).toBe(404);
    const id = await create({ title: "Pour tous", licencieId: null, recurrence: "weekly" });
    await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} });
    const other = await json<{ events: unknown[] }>(await call(`/v1/clubs/${CLUB_B.id}/coach-tasks/history`, { as: "adminb" }));
    expect(other.events).toEqual([]);
  });
});


describe("gestion depuis l'espace licencié (licencié Admin)", () => {
  const pubAdmin = (path = "", init: Parameters<typeof call>[1] = {}) => call(`/v1/public/clubs/club-a/coach-tasks/admin${path}`, init);

  it("un licencié Admin crée, voit, modifie, supprime et consulte l'historique", async () => {
    const res = await pubAdmin("", { method: "POST", as: "adminlic", body: { title: "Feuille de match", licencieId: null, recurrence: "weekly" } });
    expect(res.status).toBe(201);
    const { id } = await json<{ id: string }>(res);
    expect(state.coachTasks[0]).toEqual(expect.objectContaining({ club_id: CLUB_A.id, created_by: null }));
    const list = await json<CoachTaskListDto>(await pubAdmin("", { as: "adminlic" }));
    expect(list.tasks.map((t) => t.title)).toEqual(["Feuille de match"]);
    await mine(`/${id}/done`, { method: "PUT", as: "coach1", body: {} });
    const history = await json<{ events: { action: string }[] }>(await pubAdmin("/history", { as: "adminlic" }));
    expect(history.events.map((e) => e.action)).toEqual(["checked"]);
    expect((await pubAdmin(`/${id}`, { method: "PATCH", as: "adminlic", body: { title: "Feuille de match U13" } })).status).toBe(204);
    expect((await pubAdmin(`/${id}`, { method: "DELETE", as: "adminlic" })).status).toBe(204);
    expect(state.coachTasks).toHaveLength(0);
  });

  it("refusé aux coachs et aux joueurs", async () => {
    expect((await pubAdmin("", { as: "coach1" })).status).toBe(403);
    expect((await pubAdmin("", { method: "POST", as: "joueur", body: { title: "X", licencieId: null, recurrence: "once" } })).status).toBe(403);
    expect(state.coachTasks).toHaveLength(0);
  });
});
