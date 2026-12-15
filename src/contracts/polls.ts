import { z } from "./zod.js";
import { ReminderHistoryEntryDtoSchema, ReminderMessageSchema, ReminderStatusDtoSchema } from "./reminders.js";

/** Sondages du club (espace admin) : voir src/modules/polls/. */

export const PollAnswerTypeSchema = z.enum(["single", "multiple", "text"]).openapi("PollAnswerType");
export const PollStatusSchema = z.enum(["draft", "sent", "closed"]).openapi("PollStatus");
export const PollResultsVisibilitySchema = z.enum(["staff", "respondents"]).openapi("PollResultsVisibility");
export const PollAudienceTypeSchema = z
  .enum(["all", "categories", "teams", "staff"])
  .openapi("PollAudienceType", { description: "`staff` est obsolète (admins, coordinateurs et coachs) : accepté pour les brouillons existants, à remplacer par `categories` + `groups`." });

/** Groupe de personnes coché avec les catégories : `staff` = admins et coordinateurs (sans les coachs), `coaches` = licenciés qui coachent au moins une équipe. */
export const PollAudienceGroupSchema = z.enum(["staff", "coaches"]).openapi("PollAudienceGroup");

/**
 * Audience d'un sondage. `categories` : valeurs de `GET …/polls/categories`,
 * `null` = « Sans catégorie ». `teamIds` : équipes du club.
 */
export const PollAudienceDtoSchema = z
  .object({
    type: PollAudienceTypeSchema,
    categories: z.array(z.string().trim().min(1).max(40).nullable()).max(30).optional(),
    teamIds: z.array(z.string().uuid()).max(100).optional(),
    /** Groupes ajoutés aux catégories (union, sans doublon) ; uniquement avec `type: "categories"`. Facultatif. */
    groups: z.array(PollAudienceGroupSchema).max(2).refine((g) => new Set(g).size === g.length, "Chaque groupe ne peut être choisi qu'une fois.").optional(),
  })
  .strict()
  .openapi("PollAudienceDto");
export type PollAudienceDto = z.infer<typeof PollAudienceDtoSchema>;

/** Titre court d'un sondage (« Tournoi de Noël »), en plus de sa question. Obligatoire pour tout nouveau sondage. */
export const PollTitleSchema = z.string({ error: "Donne un titre au sondage." }).trim().min(1, "Donne un titre au sondage.").max(80, "Le titre fait 80 caractères au plus.");

export const CreatePollDtoSchema = z
  .object({
    title: PollTitleSchema,
    question: z.string().trim().min(1, "Écris la question du sondage.").max(200, "La question fait 200 caractères au plus."),
    details: z.string().trim().max(1000, "Les précisions font 1000 caractères au plus.").nullish(),
    answerType: PollAnswerTypeSchema,
    /** Libellés des choix : 2 à 20 pour `single` et `multiple`, aucun pour `text`. */
    options: z.array(z.string().trim().min(1, "Un choix ne peut pas être vide.").max(120, "Un choix fait 120 caractères au plus.")).max(20, "20 choix au plus.").optional(),
    /** Fin du sondage (ISO 8601, dans le futur). */
    closesAt: z.string().datetime({ offset: true, message: "closesAt doit être une date ISO 8601." }),
    audience: PollAudienceDtoSchema,
    /** Qui voit les résultats agrégés : `staff` (défaut) ou aussi les répondants. Jamais de réponses nominatives pour les répondants. */
    resultsVisibility: PollResultsVisibilitySchema.optional(),
    /** Relance automatique 48 h avant la clôture (défaut : oui). */
    autoRemind: z.boolean().optional(),
  })
  .strict()
  .openapi("CreatePollDto");
export type CreatePollDto = z.infer<typeof CreatePollDtoSchema>;

export const UpdatePollDtoSchema = CreatePollDtoSchema.partial().strict().openapi("UpdatePollDto");
export type UpdatePollDto = z.infer<typeof UpdatePollDtoSchema>;

export const PollAudiencePreviewRequestDtoSchema = z.object({ audience: PollAudienceDtoSchema }).strict().openapi("PollAudiencePreviewRequestDto");

export const PollCategoryDtoSchema = z.object({ category: z.string().nullable().openapi({ description: "`null` : Sans catégorie" }), label: z.string(), count: z.number().int() }).openapi("PollCategoryDto");
export const PollTeamOptionDtoSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    category: z.string().nullable(),
    sexe: z.enum(["M", "F"]).nullable(),
    /** Licenciés actifs de l'équipe. */
    targeted: z.number().int(),
    /** Parmi eux, ceux qui peuvent voir le sondage dans l'app. */
    reachable: z.number().int(),
  })
  .openapi("PollTeamOptionDto");
export const PollTeamOptionListDtoSchema = z.object({ teams: z.array(PollTeamOptionDtoSchema) }).openapi("PollTeamOptionListDto");
export type PollTeamOptionListDto = z.infer<typeof PollTeamOptionListDtoSchema>;
export const PollGroupDtoSchema = z.object({ group: PollAudienceGroupSchema, label: z.string(), count: z.number().int().openapi({ description: "Licenciés actifs du groupe" }) }).openapi("PollGroupDto");
export const PollCategoryListDtoSchema = z.object({ categories: z.array(PollCategoryDtoSchema), groups: z.array(PollGroupDtoSchema).openapi({ description: "Toujours Staff puis Coachs, même à 0" }) }).openapi("PollCategoryListDto");

export const PollOptionDtoSchema = z.object({ id: z.string().uuid(), position: z.number().int(), label: z.string() }).openapi("PollOptionDto");

/** Équipe visée par un sondage d'équipe. */
export const PollTeamDtoSchema = z.object({ id: z.string().uuid(), name: z.string() }).openapi("PollTeamDto");

export const PollDtoSchema = z
  .object({
    id: z.string().uuid(),
    scope: z.enum(["club", "team"]),
    /** `null` pour un sondage créé avant l'introduction du titre. */
    title: z.string().nullable(),
    question: z.string(),
    details: z.string().nullable(),
    answerType: PollAnswerTypeSchema,
    options: z.array(PollOptionDtoSchema),
    audience: z.object({ type: PollAudienceTypeSchema, categories: z.array(z.string().nullable()), teamIds: z.array(z.string().uuid()), groups: z.array(PollAudienceGroupSchema) }),
    status: PollStatusSchema,
    resultsVisibility: PollResultsVisibilitySchema,
    autoRemind: z.boolean(),
    /** `status = 'sent'` et la date de fin n'est pas passée. */
    open: z.boolean(),
    closesAt: z.string(),
    sentAt: z.string().nullable(),
    closedAt: z.string().nullable(),
    createdAt: z.string(),
    /** Effectifs figés à l'envoi (`null` pour un brouillon). */
    targeted: z.number().int().nullable(),
    reachable: z.number().int().nullable(),
    /** Équipes visées, pour un sondage d'équipe (`scope = 'team'`) seulement. */
    teams: z.array(PollTeamDtoSchema).optional(),
    /** Liste seulement : réponses reçues (0 pour un brouillon). */
    answered: z.number().int().optional(),
    /** Liste seulement : joignables sans réponse, comme `results.totals.noResponse` (0 pour un brouillon). */
    noResponse: z.number().int().optional(),
  })
  .openapi("PollDto");
export type PollDto = z.infer<typeof PollDtoSchema>;

/** Corps de `POST …/polls/:pollId/reopen` : `closesAt` facultatif (gardé s'il est encore dans le futur, sinon obligatoire). */
export const PollReopenDtoSchema = z
  .object({ closesAt: z.string().datetime({ offset: true, message: "closesAt doit être une date ISO 8601." }).optional().openapi({ description: "Nouvelle fin (ISO 8601, dans le futur). Absent : la date actuelle est gardée si elle est dans le futur, sinon 400 POLL_CLOSES_AT_REQUIRED." }) })
  .strict()
  .openapi("PollReopenDto");
export type PollReopenDto = z.infer<typeof PollReopenDtoSchema>;

export const PollListDtoSchema = z.object({ polls: z.array(PollDtoSchema) }).openapi("PollListDto");

export const PollAudiencePreviewDtoSchema = z.object({ targeted: z.number().int(), reachable: z.number().int(), unreachable: z.number().int() }).openapi("PollAudiencePreviewDto");
export type PollAudiencePreviewDto = z.infer<typeof PollAudiencePreviewDtoSchema>;

const PollOptionCountDtoSchema = z.object({ id: z.string().uuid(), label: z.string(), count: z.number().int() });

export const PollResultsDtoSchema = z
  .object({
    pollId: z.string().uuid(),
    /** `null` pour un sondage créé avant l'introduction du titre. */
    title: z.string().nullable(),
    answerType: PollAnswerTypeSchema,
    status: PollStatusSchema,
    open: z.boolean(),
    closesAt: z.string(),
    /** Calculés sur les catégories demandées (toutes si `categories` est absent). */
    totals: z.object({
      targeted: z.number().int(),
      reachable: z.number().int(),
      unreachable: z.number().int(),
      /** Toutes les réponses, y compris celles d'un licencié non joignable à l'envoi. */
      answered: z.number().int(),
      /** Joignables sans réponse : ceux qu'une relance atteint. */
      noResponse: z.number().int(),
      /** Non joignables sans réponse. */
      unreachableNoResponse: z.number().int(),
    }),
    /** Décompte par choix ; vide pour un sondage à texte libre. */
    options: z.array(PollOptionCountDtoSchema),
    byCategory: z.array(
      z.object({
        category: z.string().nullable(),
        label: z.string(),
        targeted: z.number().int(),
        reachable: z.number().int(),
        answered: z.number().int(),
        noResponse: z.number().int(),
        unreachableNoResponse: z.number().int(),
        options: z.array(PollOptionCountDtoSchema),
      }),
    ),
    reminders: ReminderStatusDtoSchema.extend({
      history: z.array(
        ReminderHistoryEntryDtoSchema.extend({
          /** Même valeur que `count` (nom d'origine, conservé). */
          recipients: z.number().int(),
          /** Parmi les personnes relancées, celles qui ont répondu après cette relance. */
          answeredSince: z.number().int(),
        }),
      ),
    }),
  })
  .openapi("PollResultsDto");
export type PollResultsDto = z.infer<typeof PollResultsDtoSchema>;

/** Corps de `POST …/polls/:pollId/remind` : tout est facultatif (sans filtre, on relance tous les joignables sans réponse). */
export const PollRemindDtoSchema = z
  .object({
    categories: z.array(z.string().nullable()).optional().openapi({ description: "Catégories visées ; `null` = Sans catégorie (même sens que `_none` dans les filtres)." }),
    licencieIds: z.array(z.string().uuid()).max(5000).optional().openapi({ description: "Restreint aux licenciés donnés ; un identifiant non éligible est ignoré." }),
    message: ReminderMessageSchema,
  })
  .openapi("PollRemindDto");
export type PollRemindDto = z.infer<typeof PollRemindDtoSchema>;

export const PollRemindResultDtoSchema = z.object({ reminded: z.number().int(), reminders: ReminderStatusDtoSchema }).openapi("PollRemindResultDto");
export type PollRemindResultDto = z.infer<typeof PollRemindResultDtoSchema>;

export const PollRecipientDtoSchema = z
  .object({
    licencieId: z.string().uuid(),
    firstName: z.string(),
    lastName: z.string(),
    category: z.string().nullable(),
    team: z.object({ id: z.string().uuid(), name: z.string() }).nullable(),
    reachable: z.boolean(),
    response: z.object({ optionIds: z.array(z.string().uuid()), optionLabels: z.array(z.string()), text: z.string().nullable() }).nullable(),
    answeredAt: z.string().nullable(),
  })
  .openapi("PollRecipientDto");
export type PollRecipientDto = z.infer<typeof PollRecipientDtoSchema>;

export const PollRecipientListDtoSchema = z.object({ recipients: z.array(PollRecipientDtoSchema), total: z.number().int(), nextCursor: z.string().nullable() }).openapi("PollRecipientListDto");
export type PollRecipientListDto = z.infer<typeof PollRecipientListDtoSchema>;

// ─── Côté licencié (espace public, accueil « À faire ») ─────────────────────

/** Sondage tel que le voit un licencié : jamais l'audience, les effectifs ni l'auteur. */
export const PollPublicDtoSchema = z
  .object({
    id: z.string().uuid(),
    scope: z.enum(["club", "team"]),
    /** `null` pour un sondage créé avant l'introduction du titre. */
    title: z.string().nullable(),
    question: z.string(),
    details: z.string().nullable(),
    answerType: PollAnswerTypeSchema,
    options: z.array(z.object({ id: z.string().uuid(), label: z.string() })),
    closesAt: z.string(),
    /** Seulement pour `scope = team` : nom formaté de l'équipe visée, quand il n'y en a qu'une. */
    teamName: z.string().nullable(),
  })
  .openapi("PollPublicDto");
export type PollPublicDto = z.infer<typeof PollPublicDtoSchema>;

export const PollPublicPersonDtoSchema = z
  .object({
    licencieId: z.string(),
    firstName: z.string(),
    currentResponse: z.object({ optionIds: z.array(z.string().uuid()).nullable(), textAnswer: z.string().nullable(), updatedAt: z.string() }).nullable(),
    /** Pas de réponse et une relance a été envoyée à cette personne. */
    reminded: z.boolean(),
  })
  .openapi("PollPublicPerson");
export type PollPublicPersonDto = z.infer<typeof PollPublicPersonDtoSchema>;

/**
 * Action `CLUB_POLL` de l'accueil : une par sondage, avec les personnes suivies qui en sont destinataires.
 * `open` : false pour un sondage clos à la main, encore affiché en lecture seule jusqu'à sa date de fin.
 */
export const ClubPollActionSchema = z.object({ type: z.literal("CLUB_POLL"), open: z.boolean(), poll: PollPublicDtoSchema, people: z.array(PollPublicPersonDtoSchema) }).openapi("ClubPollAction");
export type ClubPollAction = z.infer<typeof ClubPollActionSchema>;

export const PollPublicRequestDtoSchema = z.object({ tokens: z.array(z.string().min(1)).min(1).max(8) }).openapi("PollPublicRequestDto");

export const PollPublicResultsDtoSchema = z
  .object({
    answered: z.number().int(),
    /** Absent pour un sondage à texte libre : jamais les textes des autres. */
    options: z.array(z.object({ id: z.string().uuid(), label: z.string(), count: z.number().int() })).optional(),
  })
  .openapi("PollPublicResultsDto");

export const PollPublicDetailDtoSchema = z
  .object({
    poll: PollPublicDtoSchema,
    people: z.array(PollPublicPersonDtoSchema),
    open: z.boolean(),
    /** `null` sauf si les résultats sont visibles des répondants et qu'une personne suivie a répondu. */
    results: PollPublicResultsDtoSchema.nullable(),
    /** Qui voit les résultats : le staff seul, ou aussi les répondants (voir `results`). */
    resultsVisibility: z.enum(["staff", "respondents"]),
  })
  .openapi("PollPublicDetailDto");
export type PollPublicDetailDto = z.infer<typeof PollPublicDetailDtoSchema>;

export const PollRespondDtoSchema = z
  .object({
    tokens: z.array(z.string().min(1)).min(1).max(8),
    licencieId: z.string().min(1),
    optionIds: z.array(z.string()).optional(),
    textAnswer: z.string().optional(),
  })
  .openapi("PollRespondDto");
export type PollRespondDto = z.infer<typeof PollRespondDtoSchema>;

// ─── Sondages d'équipe côté coach (espace public) ───────────────────────────

/** Liens de l'appareil (ou `as:<licencieId>` avec un compte / une session) : même corps que l'accueil. */
const TeamPollTokensSchema = z.array(z.string().min(1)).min(1).max(8);

/** Corps de `POST …/team-polls` : créer ET envoyer en un geste (pas de brouillon sur mobile). */
export const CreateTeamPollDtoSchema = CreatePollDtoSchema.omit({ audience: true })
  .extend({
    tokens: TeamPollTokensSchema,
    teamIds: z.array(z.string().uuid()).min(1).max(20).openapi({ description: "Équipes visées ; l'appelant doit toutes les gérer (NOT_TEAM_COACH sinon)." }),
  })
  .strict()
  .openapi("CreateTeamPollDto");
export type CreateTeamPollDto = z.infer<typeof CreateTeamPollDtoSchema>;

/** Corps de `POST …/team-polls/:pollId/reopen` : les liens et la nouvelle fin (facultative). */
export const TeamPollReopenDtoSchema = PollReopenDtoSchema.extend({ tokens: TeamPollTokensSchema }).strict().openapi("TeamPollReopenDto");

/** Corps de `POST …/team-polls/list` et `…/:pollId/close` : seulement les liens. */
export const TeamPollRequestDtoSchema = z.object({ tokens: TeamPollTokensSchema }).strict().openapi("TeamPollRequestDto");

const TeamPollCategoriesSchema = z.array(z.string().nullable()).optional().openapi({ description: "Catégories voulues ; `null` = Sans catégorie ; absent = toutes. Inconnue : 400 UNKNOWN_CATEGORY." });

/** Corps de `POST …/team-polls/:pollId/results`. */
export const TeamPollResultsRequestDtoSchema = z.object({ tokens: TeamPollTokensSchema, categories: TeamPollCategoriesSchema }).strict().openapi("TeamPollResultsRequestDto");

/** Corps de `POST …/team-polls/:pollId/recipients` : mêmes filtres que l'admin, curseur opaque. */
export const TeamPollRecipientsRequestDtoSchema = z
  .object({
    tokens: TeamPollTokensSchema,
    status: z.string().optional().openapi({ description: "no_response, answered, unreachable ou option:<id>" }),
    categories: TeamPollCategoriesSchema,
    q: z.string().max(100).optional(),
    cursor: z.string().max(20).optional(),
  })
  .strict()
  .openapi("TeamPollRecipientsRequestDto");

/** Une ligne de `POST …/team-polls/list`. Jamais de coordonnées ni de numéro de licence. */
export const TeamPollSummaryDtoSchema = z
  .object({
    id: z.string().uuid(),
    /** `null` pour un sondage créé avant l'introduction du titre. */
    title: z.string().nullable(),
    question: z.string(),
    answerType: PollAnswerTypeSchema,
    /** Comme `PollDto` et `PollResultsDto` : `sent` ou `closed` (jamais `draft` ici). */
    status: PollStatusSchema,
    /** `sent` et pas encore échu. */
    open: z.boolean(),
    closesAt: z.string(),
    closedAt: z.string().nullable(),
    sentAt: z.string().nullable(),
    teams: z.array(PollTeamDtoSchema),
    targeted: z.number().int(),
    reachable: z.number().int(),
    /** Toutes les réponses reçues. */
    answered: z.number().int(),
    /** Joignables sans réponse : ceux qu'une relance atteint. */
    noResponse: z.number().int(),
  })
  .openapi("TeamPollSummaryDto");
export const TeamPollListDtoSchema = z.object({ polls: z.array(TeamPollSummaryDtoSchema) }).openapi("TeamPollListDto");
export type TeamPollListDto = z.infer<typeof TeamPollListDtoSchema>;

/** Corps de `POST …/team-polls/:pollId/remind` : mêmes champs que l'admin (`PollRemindDto`) plus les liens. */
export const TeamPollRemindDtoSchema = PollRemindDtoSchema.extend({ tokens: TeamPollTokensSchema }).strict().openapi("TeamPollRemindDto");
