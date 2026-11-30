import type { DbClient } from "../../db/client.js";
import type { Database } from "../../db/types.js";
import { badRequest, forbidden, notFound } from "../../api-error.js";
import { localDateKey, parseLocalDate } from "../../util/timezone.js";
import type { CoachTaskDto, CoachTaskListDto, CoachTaskRecurrence, MyCoachChecklistDto } from "../../contracts/coach-tasks.js";

/**
 * Checklist hebdomadaire des coachs (docs/COACH_TASKS.md). Semaine = lundi →
 * dimanche dans le fuseau du club ; une semaine est désignée par son lundi
 * (« AAAA-MM-JJ »). Coachs = licenciés actifs cochés « Coach » (`public_coach`).
 */

interface TaskRow {
  id: string;
  club_id: string;
  title: string;
  notes: string | null;
  assignee_licencie_id: string | null;
  recurrence: CoachTaskRecurrence;
  start_week: string;
}
interface CompletionRow {
  task_id: string;
  licencie_id: string;
  week_start: string;
  done_at: string;
}

const DAY_MS = 86_400_000;
const toUtc = (key: string) => {
  const d = parseLocalDate(key)!;
  return Date.UTC(d.year, d.month - 1, d.day);
};
const keyOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Lundi de la semaine qui contient la date `AAAA-MM-JJ`. */
export function mondayOf(dateKey: string): string {
  const d = parseLocalDate(dateKey);
  if (!d) throw badRequest("Semaine invalide (AAAA-MM-JJ).");
  const offset = (d.weekday + 6) % 7; // lundi = 0
  return keyOf(Date.UTC(d.year, d.month - 1, d.day) - offset * DAY_MS);
}

/** Lundi de la semaine en cours dans le fuseau du club. */
export function currentWeek(timezone: string, now: Date = new Date()): string {
  return mondayOf(localDateKey(now, timezone));
}

/** La tâche récurrente tombe-t-elle la semaine `week` ? (Une tâche unique : voir `visibleOnce`.) */
export function recursOn(task: Pick<TaskRow, "recurrence" | "start_week">, week: string): boolean {
  if (week < task.start_week) return false;
  switch (task.recurrence) {
    case "once":
      return week === task.start_week;
    case "weekly":
      return true;
    case "biweekly":
      return Math.round((toUtc(week) - toUtc(task.start_week)) / (7 * DAY_MS)) % 2 === 0;
    case "monthly":
      return parseLocalDate(week)!.day <= 7;
  }
}

/**
 * Une tâche unique reste dans la liste à partir de sa semaine jusqu'à ce que
 * le coach la coche ; ensuite elle n'apparaît plus que la semaine où il l'a cochée.
 */
function onceState(task: TaskRow, week: string, done: CompletionRow | undefined): { visible: boolean; overdue: boolean } {
  if (week < task.start_week) return { visible: false, overdue: false };
  if (done) return { visible: done.week_start === week, overdue: false };
  return { visible: true, overdue: week > task.start_week };
}

async function activeCoachIds(db: DbClient, clubId: string): Promise<{ id: string; first_name: string; last_name: string }[]> {
  const { data } = await db.from("licencies").select("id, first_name, last_name").eq("club_id", clubId).eq("public_coach", true).eq("active", true).order("last_name").order("first_name");
  return (data ?? []) as { id: string; first_name: string; last_name: string }[];
}

async function tasksOf(db: DbClient, clubId: string): Promise<TaskRow[]> {
  const { data, error } = await db.from("coach_tasks").select("id, club_id, title, notes, assignee_licencie_id, recurrence, start_week").eq("club_id", clubId).order("created_at", { ascending: true });
  if (error) throw new Error(`Lecture des tâches coachs échouée : ${error.message}`);
  return (data ?? []) as TaskRow[];
}

async function completionsOf(db: DbClient, clubId: string, taskIds: string[]): Promise<CompletionRow[]> {
  if (taskIds.length === 0) return [];
  const { data } = await db.from("coach_task_completions").select("task_id, licencie_id, week_start, done_at").eq("club_id", clubId).in("task_id", taskIds);
  return (data ?? []) as CompletionRow[];
}

// ─── Administration ─────────────────────────────────────────────────────────

export async function listForAdmin(db: DbClient, clubId: string, week: string): Promise<CoachTaskListDto> {
  const [coaches, tasks] = await Promise.all([activeCoachIds(db, clubId), tasksOf(db, clubId)]);
  const completions = await completionsOf(db, clubId, tasks.map((t) => t.id));
  const coachIds = coaches.map((c) => c.id);
  const out: CoachTaskDto[] = tasks.map((task) => {
    const targetIds = task.assignee_licencie_id ? [task.assignee_licencie_id] : coachIds;
    const targets = targetIds.flatMap((licencieId) => {
      const mine = completions.filter((c) => c.task_id === task.id && c.licencie_id === licencieId);
      if (task.recurrence === "once") {
        const done = mine[0];
        const state = onceState(task, week, done);
        return state.visible ? [{ licencieId, done: Boolean(done), doneAt: done?.done_at ?? null }] : [];
      }
      if (!recursOn(task, week)) return [];
      const done = mine.find((c) => c.week_start === week);
      return [{ licencieId, done: Boolean(done), doneAt: done?.done_at ?? null }];
    });
    return {
      id: task.id,
      title: task.title,
      notes: task.notes,
      licencieId: task.assignee_licencie_id,
      recurrence: task.recurrence,
      startWeek: task.start_week,
      dueThisWeek: targets.length > 0,
      targets,
    };
  });
  return { week, coaches: coaches.map((c) => ({ id: c.id, firstName: c.first_name, lastName: c.last_name })), tasks: out };
}

async function assertLicencieInClub(db: DbClient, clubId: string, licencieId: string): Promise<void> {
  const { data } = await db.from("licencies").select("id").eq("club_id", clubId).eq("id", licencieId).maybeSingle();
  if (!data) throw notFound("Coach introuvable.");
}

export async function createTask(
  db: DbClient,
  clubId: string,
  input: { title: string; notes?: string | null; licencieId: string | null; recurrence: CoachTaskRecurrence; startWeek?: string },
  ctx: { userId: string; timezone: string; now?: Date },
): Promise<string> {
  if (input.licencieId) await assertLicencieInClub(db, clubId, input.licencieId);
  const startWeek = input.startWeek ? mondayOf(input.startWeek) : currentWeek(ctx.timezone, ctx.now);
  const { data, error } = await db
    .from("coach_tasks")
    .insert({ club_id: clubId, title: input.title, notes: input.notes || null, assignee_licencie_id: input.licencieId, recurrence: input.recurrence, start_week: startWeek, created_by: ctx.userId })
    .select("id")
    .single();
  if (error || !data) throw new Error(`Création de la tâche échouée : ${error?.message ?? "réponse vide"}`);
  return (data as { id: string }).id;
}

export async function updateTask(
  db: DbClient,
  clubId: string,
  taskId: string,
  input: { title?: string; notes?: string | null; licencieId?: string | null; recurrence?: CoachTaskRecurrence; startWeek?: string },
  now: Date = new Date(),
): Promise<void> {
  if (input.licencieId) await assertLicencieInClub(db, clubId, input.licencieId);
  const patch: Database["public"]["Tables"]["coach_tasks"]["Update"] = { updated_at: now.toISOString() };
  if (input.title !== undefined) patch.title = input.title;
  if (input.notes !== undefined) patch.notes = input.notes || null;
  if (input.licencieId !== undefined) patch.assignee_licencie_id = input.licencieId;
  if (input.recurrence !== undefined) patch.recurrence = input.recurrence;
  if (input.startWeek !== undefined) patch.start_week = mondayOf(input.startWeek);
  const { data } = await db.from("coach_tasks").update(patch).eq("club_id", clubId).eq("id", taskId).select("id");
  if (!data || data.length === 0) throw notFound("Tâche introuvable.");
}

export async function deleteTask(db: DbClient, clubId: string, taskId: string): Promise<void> {
  const { data } = await db.from("coach_tasks").delete().eq("club_id", clubId).eq("id", taskId).select("id");
  if (!data || data.length === 0) throw notFound("Tâche introuvable.");
}

// ─── Côté coach ─────────────────────────────────────────────────────────────

async function isCoach(db: DbClient, clubId: string, licencieId: string): Promise<boolean> {
  const { data } = await db.from("licencies").select("public_coach, active").eq("club_id", clubId).eq("id", licencieId).maybeSingle();
  const row = data as { public_coach: boolean | null; active: boolean | null } | null;
  return row?.public_coach === true && row.active !== false;
}

function concerns(task: TaskRow, licencieId: string, coach: boolean): boolean {
  return task.assignee_licencie_id ? task.assignee_licencie_id === licencieId : coach;
}

export async function checklistFor(db: DbClient, clubId: string, licencieId: string, week: string): Promise<MyCoachChecklistDto> {
  const coach = await isCoach(db, clubId, licencieId);
  const tasks = (await tasksOf(db, clubId)).filter((t) => concerns(t, licencieId, coach));
  const completions = (await completionsOf(db, clubId, tasks.map((t) => t.id))).filter((c) => c.licencie_id === licencieId);
  const items: MyCoachChecklistDto["items"] = [];
  for (const task of tasks) {
    const mine = completions.filter((c) => c.task_id === task.id);
    if (task.recurrence === "once") {
      const done = mine[0];
      const state = onceState(task, week, done);
      if (state.visible) items.push({ taskId: task.id, title: task.title, notes: task.notes, recurrence: task.recurrence, done: Boolean(done), doneAt: done?.done_at ?? null, overdue: state.overdue });
      continue;
    }
    if (!recursOn(task, week)) continue;
    const done = mine.find((c) => c.week_start === week);
    items.push({ taskId: task.id, title: task.title, notes: task.notes, recurrence: task.recurrence, done: Boolean(done), doneAt: done?.done_at ?? null, overdue: false });
  }
  // À faire d'abord (les plus anciennes en tête), puis ce qui est fait.
  items.sort((a, b) => Number(a.done) - Number(b.done) || Number(b.overdue) - Number(a.overdue));
  return { week, isCoach: coach || items.length > 0, items };
}

/** Coche / décoche une tâche pour la semaine `week` (seulement si elle concerne ce licencié cette semaine-là). */
export async function setDone(db: DbClient, clubId: string, licencieId: string, taskId: string, week: string, done: boolean, now: Date = new Date()): Promise<void> {
  const checklist = await checklistFor(db, clubId, licencieId, week);
  const item = checklist.items.find((i) => i.taskId === taskId);
  if (!item) throw forbidden("Cette tâche ne te concerne pas cette semaine.", "TASK_NOT_ASSIGNED");
  if (done) {
    if (item.done) return;
    const { error } = await db.from("coach_task_completions").insert({ club_id: clubId, task_id: taskId, licencie_id: licencieId, week_start: week, done_at: now.toISOString() });
    if (error && error.code !== "23505") throw new Error(`Enregistrement échoué : ${error.message}`);
    return;
  }
  await db.from("coach_task_completions").delete().eq("club_id", clubId).eq("task_id", taskId).eq("licencie_id", licencieId).eq("week_start", week);
}
