import { z } from "./zod.js";
import { ReminderStatusDtoSchema } from "./reminders.js";
import { ClubPollActionSchema } from "./polls.js";
import { CoachMatchActionSchema, ConvocationResponseActionSchema, LaundryDutyActionSchema, MatchAvailabilityActionSchema } from "./convocations.js";

/**
 * Vie d'équipe — entraînements (Lot 1, retour du club 2026-10-09). Voir
 * docs/TEAM_LIFE.md. Mêmes schémas pour les routes de l'espace club
 * (comptes) et de l'espace public (lien personnel).
 */

const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Heure au format HH:MM.");
const DATE = z.string().date("Date au format AAAA-MM-JJ.");

export const TrainingResponseValueSchema = z.enum(["PRESENT", "ABSENT", "UNCERTAIN"]).openapi("TrainingResponseValue");
export type TrainingResponseValue = z.infer<typeof TrainingResponseValueSchema>;

/** Lieu : un gymnase du club OU un lieu libre (jamais un gymnase codé en dur). */
export const TrainingLocationDtoSchema = z
  .object({ clubVenueId: z.string().uuid().nullable(), label: z.string().nullable(), address: z.string().nullable() })
  .openapi("TrainingLocationDto");

export const TrainingSlotInputSchema = z
  .object({
    weekday: z.number().int().min(0).max(6).openapi({ description: "0 = dimanche … 6 = samedi" }),
    startTime: TIME,
    endTime: TIME,
    clubVenueId: z.string().uuid().nullable().optional(),
    locationLabel: z.string().trim().min(1).max(120).nullable().optional(),
  })
  .refine((s) => s.endTime > s.startTime, { message: "L'heure de fin doit être après l'heure de début." })
  .openapi("TrainingSlotInput");

/** Toute la semaine d'une équipe en un envoi : un créneau = une série. */
export const CreateTrainingSeriesDtoSchema = z
  .object({ slots: z.array(TrainingSlotInputSchema).min(1, "Ajoute au moins un créneau.").max(7), startsOn: DATE, endsOn: DATE })
  .refine((b) => b.endsOn >= b.startsOn, { message: "La date de fin doit être après la date de début." })
  .openapi("CreateTrainingSeriesDto");

/** Modifier un créneau à partir d'une date : les séances passées ne bougent jamais. */
export const UpdateTrainingSeriesDtoSchema = z
  .object({
    fromDate: DATE,
    weekday: z.number().int().min(0).max(6).optional(),
    startTime: TIME.optional(),
    endTime: TIME.optional(),
    clubVenueId: z.string().uuid().nullable().optional(),
    locationLabel: z.string().trim().min(1).max(120).nullable().optional(),
    endsOn: DATE.optional(),
  })
  .openapi("UpdateTrainingSeriesDto");

export const TrainingSeriesDtoSchema = z
  .object({
    id: z.string(),
    teamId: z.string(),
    weekday: z.number(),
    startTime: z.string(),
    endTime: z.string(),
    location: TrainingLocationDtoSchema,
    startsOn: z.string(),
    endsOn: z.string(),
    upcomingCount: z.number(),
  })
  .openapi("TrainingSeriesDto");
export type TrainingSeriesDto = z.infer<typeof TrainingSeriesDtoSchema>;

export const TrainingSeriesListDtoSchema = z.object({ series: z.array(TrainingSeriesDtoSchema) }).openapi("TrainingSeriesListDto");

export const TrainingCountsDtoSchema = z
  .object({ present: z.number(), absent: z.number(), uncertain: z.number(), noResponse: z.number(), total: z.number() })
  .openapi("TrainingCountsDto");
export type TrainingCountsDto = z.infer<typeof TrainingCountsDtoSchema>;

export const TrainingOccurrenceDtoSchema = z
  .object({
    id: z.string(),
    seriesId: z.string().nullable(),
    team: z.object({ id: z.string(), name: z.string() }),
    startsAt: z.string(),
    endsAt: z.string(),
    location: TrainingLocationDtoSchema,
    status: z.enum(["scheduled", "cancelled"]),
    cancelReason: z.string().nullable(),
    isModified: z.boolean(),
    /** Réponses de l'équipe : coachs / admins seulement (jamais visible d'un parent). */
    counts: TrainingCountsDtoSchema.nullable(),
    canManage: z.boolean(),
    /** Séance commencée : relevé des absents / retards possible (coachs / admins). */
    attendance: z.object({ late: z.number(), absent: z.number(), recorded: z.boolean() }).nullable(),
  })
  .openapi("TrainingOccurrenceDto");
export type TrainingOccurrenceDto = z.infer<typeof TrainingOccurrenceDtoSchema>;

export const TrainingOccurrenceListDtoSchema = z.object({ trainings: z.array(TrainingOccurrenceDtoSchema) }).openapi("TrainingOccurrenceListDto");

/** Présence RÉELLE relevée par le coach après le début de la séance (≠ réponse prévue). */
export const TrainingAttendanceValueSchema = z.enum(["PRESENT", "LATE", "ABSENT"]).openapi("TrainingAttendanceValue");
export type TrainingAttendanceValue = z.infer<typeof TrainingAttendanceValueSchema>;

export const TrainingRosterEntryDtoSchema = z
  .object({
    licencie: z.object({ id: z.string(), firstName: z.string(), lastName: z.string(), photoUrl: z.string().nullable() }),
    response: TrainingResponseValueSchema.nullable(),
    respondedAt: z.string().nullable(),
    /** `null` = non relevé (présent par défaut). */
    attendance: TrainingAttendanceValueSchema.nullable(),
  })
  .openapi("TrainingRosterEntryDto");

export const TrainingOccurrenceDetailDtoSchema = z
  .object({
    training: TrainingOccurrenceDtoSchema,
    roster: z.array(TrainingRosterEntryDtoSchema),
    /** Relances de la séance (même forme que les convocations). Le détail est réservé à qui gère l'équipe : jamais renvoyé aux autres (403). */
    reminders: ReminderStatusDtoSchema,
  })
  .openapi("TrainingOccurrenceDetailDto");

/** Modifier UNE séance (la série ne change pas). */
export const UpdateTrainingOccurrenceDtoSchema = z
  .object({ date: DATE, startTime: TIME, endTime: TIME, clubVenueId: z.string().uuid().nullable().optional(), locationLabel: z.string().trim().min(1).max(120).nullable().optional() })
  .refine((b) => b.endTime > b.startTime, { message: "L'heure de fin doit être après l'heure de début." })
  .openapi("UpdateTrainingOccurrenceDto");

export const CancelTrainingOccurrenceDtoSchema = z.object({ reason: z.string().trim().max(200).nullable().optional() }).openapi("CancelTrainingOccurrenceDto");

export const PutTrainingAttendanceDtoSchema = z.object({ status: TrainingAttendanceValueSchema }).openapi("PutTrainingAttendanceDto");

export const TrainingRemindResultDtoSchema = z.object({ reminded: z.number().int(), reminders: ReminderStatusDtoSchema }).openapi("TrainingRemindResultDto");
export type TrainingRemindResultDto = z.infer<typeof TrainingRemindResultDtoSchema>;

export const PutTrainingResponseDtoSchema = z.object({ response: TrainingResponseValueSchema }).openapi("PutTrainingResponseDto");

export const TrainingResponseResultDtoSchema = z
  .object({ occurrenceId: z.string(), licencieId: z.string(), response: TrainingResponseValueSchema, respondedAt: z.string() })
  .openapi("TrainingResponseResultDto");

/** Planning : matchs FFBB (table `matches`, jamais recopiés) + entraînements, dans une seule liste. */
export const PlanningEventDtoSchema = z
  .object({
    kind: z.enum(["MATCH", "TRAINING"]),
    id: z.string(),
    team: z.object({ id: z.string(), name: z.string() }).nullable(),
    startsAt: z.string(),
    endsAt: z.string().nullable(),
    title: z.string(),
    isHome: z.boolean().nullable(),
    location: z.string().nullable(),
    /** Adresse du lieu d'une séance (même source que `TrainingOccurrenceDto.location.address`) ; `null` pour un match. */
    locationAddress: z.string().nullable(),
    status: z.string(),
  })
  .openapi("PlanningEventDto");
export type PlanningEventDto = z.infer<typeof PlanningEventDtoSchema>;

export const PlanningDtoSchema = z.object({ from: z.string(), to: z.string(), events: z.array(PlanningEventDtoSchema) }).openapi("PlanningDto");

/** Home « À faire » de l'espace public : plusieurs liens personnels (ex. deux enfants sur le même téléphone). */
export const ActionCenterRequestDtoSchema = z.object({ tokens: z.array(z.string().min(1)).min(1).max(8) }).openapi("ActionCenterRequestDto");

export const ActionCenterPersonDtoSchema = z
  .object({ tokenIndex: z.number().openapi({ description: "Position du lien de cette personne dans `tokens` (pour répondre avec le bon lien)" }), licencieId: z.string(), firstName: z.string(), lastName: z.string(), team: z.object({ id: z.string(), name: z.string() }).nullable(), coachTeams: z.array(z.object({ id: z.string(), name: z.string() })) })
  .openapi("ActionCenterPersonDto");

export const ActionCenterActionDtoSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("TRAINING_RESPONSE"),
      licencieId: z.string(),
      firstName: z.string(),
      training: TrainingOccurrenceDtoSchema,
      currentResponse: TrainingResponseValueSchema.nullable(),
    }),
    z.object({
      type: z.literal("COACH_TRAINING_SUMMARY"),
      coachLicencieId: z.string(),
      training: TrainingOccurrenceDtoSchema,
    }),
    MatchAvailabilityActionSchema,
    ConvocationResponseActionSchema,
    CoachMatchActionSchema,
    LaundryDutyActionSchema,
    ClubPollActionSchema,
  ])
  .openapi("ActionCenterActionDto");

export const ActionCenterDtoSchema = z
  .object({
    people: z.array(ActionCenterPersonDtoSchema),
    /**
     * « Ajouter un enfant » utile ici : plusieurs personnes déjà sur l'appareil,
     * ou un autre licencié actif du club porte le même nom de famille (fratrie
     * probable). Un booléen seulement : jamais le nom de l'autre licencié.
     */
    canAddRelative: z.boolean(),
    /** Liens invalides ou révoqués (à oublier sur cet appareil). */
    invalidTokenIndexes: z.array(z.number()),
    actions: z.array(ActionCenterActionDtoSchema),
    upcoming: z.array(PlanningEventDtoSchema.extend({ forFirstNames: z.array(z.string()) })),
  })
  .openapi("ActionCenterDto");
export type ActionCenterDto = z.infer<typeof ActionCenterDtoSchema>;

/** Lot 4 : page Équipe (Vue d'ensemble / Planning / Effectif). */
export const TeamOverviewDtoSchema = z
  .object({
    team: z.object({ id: z.string(), name: z.string() }),
    canManage: z.boolean(),
    nextMatch: z
      .object({
        id: z.string(),
        startsAt: z.string().nullable(),
        isHome: z.boolean().nullable(),
        opponent: z.string().nullable(),
        venueName: z.string().nullable(),
        /** Adresse de la salle (gymnase du club, sinon salle FFBB) ; `null` sans salle reliée ou sans adresse. */
        venueAddress: z.string().nullable(),
        /** Coach / admin : état de la convocation (null sinon). */
        convocation: z.object({ sent: z.boolean(), convoked: z.number(), confirmed: z.number(), declined: z.number(), pending: z.number() }).nullable(),
        /** Coach / admin : disponibilités demandées et sans réponse (null sinon). */
        availability: z.object({ open: z.boolean(), noResponse: z.number() }).nullable(),
      })
      .nullable(),
    nextTraining: TrainingOccurrenceDtoSchema.nullable(),
    roster: z.array(
      z.object({
        licencie: z.object({ id: z.string(), firstName: z.string(), lastName: z.string(), photoUrl: z.string().nullable() }),
        isCoach: z.boolean(),
        /** Coach / admin : lien personnel actif (statut « compte »), null sinon. */
        hasPersonalLink: z.boolean().nullable(),
        /** Coach / admin : absences et retards sur les `sessions` dernières séances relevées (null sinon). */
        attendance: z.object({ sessions: z.number(), absent: z.number(), late: z.number() }).nullable(),
      }),
    ),
  })
  .openapi("TeamOverviewDto");
export type TeamOverviewDto = z.infer<typeof TeamOverviewDtoSchema>;
