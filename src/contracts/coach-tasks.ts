import { z } from "./zod.js";

/** Checklist hebdomadaire des coachs (docs/COACH_TASKS.md). */

export const CoachTaskRecurrenceSchema = z.enum(["once", "weekly", "biweekly", "monthly"]).openapi("CoachTaskRecurrence");
const WeekStart = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Semaine invalide (AAAA-MM-JJ).");

export const CreateCoachTaskDtoSchema = z
  .object({
    title: z.string().trim().min(1, "Donne un titre à la tâche.").max(160),
    notes: z.string().trim().max(1000).nullish(),
    /** `null` = tous les coachs du club (y compris ceux ajoutés plus tard). */
    licencieId: z.string().uuid().nullable(),
    recurrence: CoachTaskRecurrenceSchema,
    /** Un jour de la première semaine concernée (ramené au lundi) ; défaut : semaine en cours. */
    startWeek: WeekStart.optional(),
  })
  .strict()
  .openapi("CreateCoachTaskDto");

export const UpdateCoachTaskDtoSchema = CreateCoachTaskDtoSchema.partial().strict().openapi("UpdateCoachTaskDto");

export const CoachTaskDtoSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string(),
    notes: z.string().nullable(),
    licencieId: z.string().uuid().nullable(),
    recurrence: CoachTaskRecurrenceSchema,
    startWeek: z.string(),
    /** La tâche est à faire la semaine demandée. */
    dueThisWeek: z.boolean(),
    /** Coachs concernés cette semaine, avec leur état. */
    targets: z.array(z.object({ licencieId: z.string().uuid(), done: z.boolean(), doneAt: z.string().nullable() })),
  })
  .openapi("CoachTaskDto");

export const CoachTaskListDtoSchema = z
  .object({
    week: z.string(),
    coaches: z.array(z.object({ id: z.string().uuid(), firstName: z.string(), lastName: z.string() })),
    tasks: z.array(CoachTaskDtoSchema),
  })
  .openapi("CoachTaskListDto");

export const MyCoachChecklistDtoSchema = z
  .object({
    week: z.string(),
    isCoach: z.boolean(),
    items: z.array(
      z.object({
        taskId: z.string().uuid(),
        title: z.string(),
        notes: z.string().nullable(),
        recurrence: CoachTaskRecurrenceSchema,
        done: z.boolean(),
        doneAt: z.string().nullable(),
        /** Tâche unique d'une semaine précédente, toujours pas faite. */
        overdue: z.boolean(),
      }),
    ),
  })
  .openapi("MyCoachChecklistDto");

export const CoachTaskEventDtoSchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().uuid(),
    taskTitle: z.string(),
    licencieId: z.string().uuid(),
    firstName: z.string(),
    lastName: z.string(),
    /** Lundi de la semaine concernée. */
    week: z.string(),
    action: z.enum(["checked", "unchecked"]),
    /** Instant exact du clic (ISO). */
    at: z.string(),
  })
  .openapi("CoachTaskEventDto");

export const CoachTaskHistoryDtoSchema = z.object({ events: z.array(CoachTaskEventDtoSchema) }).openapi("CoachTaskHistoryDto");

export const CoachTaskWeekDtoSchema = z.object({ week: WeekStart.optional() }).strict().openapi("CoachTaskWeekDto");

export type CoachTaskRecurrence = z.infer<typeof CoachTaskRecurrenceSchema>;
export type CoachTaskDto = z.infer<typeof CoachTaskDtoSchema>;
export type CoachTaskListDto = z.infer<typeof CoachTaskListDtoSchema>;
export type MyCoachChecklistDto = z.infer<typeof MyCoachChecklistDtoSchema>;
export type CoachTaskHistoryDto = z.infer<typeof CoachTaskHistoryDtoSchema>;
