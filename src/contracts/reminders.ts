import { z } from "./zod.js";

/**
 * Relances (sondages, disponibilités de match, convocations, entraînements) :
 * historique commun lu dans `response_reminders`. Voir docs/JOBS.md et
 * `src/modules/reminders/`.
 */

/** Message facultatif du responsable : conservé dans l'historique, jamais dans la notification. */
export const ReminderMessageSchema = z.string().max(300, "Le message fait 300 caractères au plus.").optional().nullable();

export const RemindBodyDtoSchema = z.object({ message: ReminderMessageSchema }).openapi("RemindBodyDto");
export type RemindBodyDto = z.infer<typeof RemindBodyDtoSchema>;

export const ReminderHistoryEntryDtoSchema = z
  .object({
    id: z.string().uuid(),
    at: z.string(),
    automatic: z.boolean(),
    /** Qui a relancé ; `null` pour un rappel automatique. Jamais de coordonnées. */
    by: z.object({ kind: z.enum(["user", "licencie"]), firstName: z.string().nullable() }).nullable(),
    /** Nombre de personnes relancées. */
    count: z.number().int(),
    message: z.string().nullable(),
  })
  .openapi("ReminderHistoryEntryDto");
export type ReminderHistoryEntryDto = z.infer<typeof ReminderHistoryEntryDtoSchema>;

export const ReminderStatusDtoSchema = z
  .object({
    used: z.number().int(),
    max: z.number().int(),
    /** Prochaine relance possible (12 h après la dernière) ; `null` si elle est possible maintenant ou si le quota est atteint. */
    nextAllowedAt: z.string().nullable(),
    /** Plus récente d'abord. */
    history: z.array(ReminderHistoryEntryDtoSchema),
  })
  .openapi("ReminderStatusDto");
export type ReminderStatusDto = z.infer<typeof ReminderStatusDtoSchema>;
