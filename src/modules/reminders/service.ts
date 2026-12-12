import type { DbClient } from "../../db/client.js";
import { conflict } from "../../api-error.js";
import type { ReminderHistoryEntryDto, ReminderStatusDto } from "../../contracts/reminders.js";

/**
 * Relances : UNE implémentation des règles, appelée par les sondages, les
 * disponibilités de match, les convocations et les entraînements.
 *
 * - 12 h minimum entre deux relances d'un même sujet (manuelles ou automatiques) ;
 * - 3 au plus par sujet, automatiques comprises ;
 * - le message du responsable est stocké et renvoyé dans l'historique SEULEMENT :
 *   le texte d'une notification reste générique (écran verrouillé).
 *
 * Course acceptée en V1 : on lit l'historique puis on insère, sans transaction.
 * Deux clics simultanés peuvent donc passer tous les deux (une relance de trop,
 * jamais une perte). Le coût d'un verrou ne se justifie pas pour un clic de coach.
 */

export const REMINDER_MAX = 3;
export const REMINDER_MIN_GAP_MS = 12 * 3_600_000;
export const REMINDER_MESSAGE_MAX = 300;

export type ReminderSubjectType = "club_poll" | "match_availability" | "match_convocation" | "training";

export interface ReminderSubject {
  clubId: string;
  subjectType: ReminderSubjectType;
  subjectId: string;
  /** Ignore les relances antérieures (convocation : `sent_at` de l'envoi courant). */
  since?: string | null;
}

interface ReminderRow {
  id: string;
  created_at: string;
  automatic: boolean;
  sent_by_user_id: string | null;
  sent_by_licencie_id: string | null;
  licencie_ids: string[] | null;
  message: string | null;
}

export const EMPTY_REMINDER_STATUS: ReminderStatusDto = { used: 0, max: REMINDER_MAX, nextAllowedAt: null, history: [] };

/** Vide → `null`, sinon le texte sans espaces autour. */
export function normalizeReminderMessage(message: string | null | undefined): string | null {
  const trimmed = message?.trim() ?? "";
  return trimmed === "" ? null : trimmed;
}

/** Lignes du sujet, la plus récente d'abord (relances d'avant `since` ignorées, `since` compris). */
async function loadRows(db: DbClient, subject: ReminderSubject): Promise<ReminderRow[]> {
  let query = db
    .from("response_reminders")
    .select("id, created_at, automatic, sent_by_user_id, sent_by_licencie_id, licencie_ids, message")
    .eq("club_id", subject.clubId)
    .eq("subject_type", subject.subjectType)
    .eq("subject_id", subject.subjectId);
  if (subject.since) query = query.gte("created_at", subject.since);
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) throw new Error(`Relances illisibles : ${error.message}`);
  return (data ?? []) as ReminderRow[];
}

/** Premier mot d'un nom d'affichage de compte ; une adresse e-mail n'est jamais un prénom. */
function firstWordOf(displayName: string | null | undefined): string | null {
  const name = displayName?.trim();
  if (!name || name.includes("@")) return null;
  return name.split(/\s+/)[0] ?? null;
}

/**
 * Prénoms des personnes qui ont relancé (colonne `first_name` seule : jamais de coordonnées).
 *
 * - fiche qui a relancé (`sent_by_licencie_id`) : son prénom ;
 * - sinon le compte (`sent_by_user_id`) : la fiche de son TITULAIRE (`club_memberships.licencie_id`
 *   du même club), sinon le premier mot de son nom d'affichage ;
 * - jamais une fiche liée par `account_licencie_links` : un parent a ses enfants liés.
 * Requêtes en nombre fixe, jamais une par relance.
 */
async function authorNames(db: DbClient, clubId: string, rows: readonly ReminderRow[]): Promise<{ byLicencie: Map<string, string>; byUser: Map<string, string> }> {
  const byLicencie = new Map<string, string>();
  const byUser = new Map<string, string>();
  const direct = new Set(rows.map((r) => r.sent_by_licencie_id).filter((id): id is string => Boolean(id)));
  const userIds = [...new Set(rows.filter((r) => !r.automatic && !r.sent_by_licencie_id).map((r) => r.sent_by_user_id).filter((id): id is string => Boolean(id)))];

  const holderOf = new Map<string, string>();
  if (userIds.length > 0) {
    const { data } = await db.from("club_memberships").select("user_id, licencie_id").eq("club_id", clubId).in("user_id", userIds);
    for (const m of (data ?? []) as { user_id: string; licencie_id: string | null }[]) if (m.licencie_id && !holderOf.has(m.user_id)) holderOf.set(m.user_id, m.licencie_id);
  }

  const ids = [...new Set([...direct, ...holderOf.values()])];
  if (ids.length > 0) {
    const { data } = await db.from("licencies").select("id, first_name").eq("club_id", clubId).in("id", ids);
    for (const l of (data ?? []) as { id: string; first_name: string }[]) byLicencie.set(l.id, l.first_name);
  }
  for (const [userId, licencieId] of holderOf) {
    const name = byLicencie.get(licencieId);
    if (name) byUser.set(userId, name);
  }

  const withoutHolder = userIds.filter((id) => !byUser.has(id));
  if (withoutHolder.length > 0) {
    const { data } = await db.from("profiles").select("user_id, display_name").in("user_id", withoutHolder);
    for (const p of (data ?? []) as { user_id: string; display_name: string | null }[]) {
      const word = firstWordOf(p.display_name);
      if (word) byUser.set(p.user_id, word);
    }
  }
  return { byLicencie, byUser };
}

function nextAllowed(rows: readonly ReminderRow[], now: Date): string | null {
  if (rows.length === 0 || rows.length >= REMINDER_MAX) return null;
  const at = Date.parse(rows[0]!.created_at) + REMINDER_MIN_GAP_MS;
  return at > now.getTime() ? new Date(at).toISOString() : null;
}

export async function reminderStatus(db: DbClient, subject: ReminderSubject, now: Date = new Date()): Promise<ReminderStatusDto> {
  const rows = await loadRows(db, subject);
  const names = await authorNames(db, subject.clubId, rows);
  const history: ReminderHistoryEntryDto[] = rows.map((r) => ({
    id: r.id,
    at: r.created_at,
    automatic: r.automatic,
    by: r.automatic ? null : r.sent_by_user_id || r.sent_by_licencie_id ? { kind: r.sent_by_user_id ? "user" : "licencie", firstName: (r.sent_by_licencie_id ? names.byLicencie.get(r.sent_by_licencie_id) : r.sent_by_user_id ? names.byUser.get(r.sent_by_user_id) : null) || null } : null,
    count: (r.licencie_ids ?? []).length,
    message: r.message,
  }));
  return { used: rows.length, max: REMINDER_MAX, nextAllowedAt: nextAllowed(rows, now), history };
}

/** Raison pour laquelle une relance ne peut pas partir maintenant (`null` = possible). Sert aux rappels automatiques, qui sautent au lieu d'échouer. */
export function reminderBlock(status: ReminderStatusDto, now: Date = new Date()): "limit" | "too_soon" | null {
  if (status.used >= status.max) return "limit";
  if (status.nextAllowedAt && Date.parse(status.nextAllowedAt) > now.getTime()) return "too_soon";
  return null;
}

export interface RecordReminderInput extends ReminderSubject {
  teamId?: string | null;
  automatic?: boolean;
  sentByUserId?: string | null;
  sentByLicencieId?: string | null;
  licencieIds: readonly string[];
  message?: string | null;
  now?: Date;
}

/** Vérifie les règles puis insère la ligne. 409 `REMIND_LIMIT_REACHED` ou `REMIND_TOO_SOON` (avec `nextAllowedAt`). */
export async function recordReminder(db: DbClient, input: RecordReminderInput): Promise<{ id: string; createdAt: string; message: string | null }> {
  const now = input.now ?? new Date();
  const status = await reminderStatus(db, input, now);
  const block = reminderBlock(status, now);
  if (block === "limit") throw conflict(`Ce sujet a déjà été relancé ${status.max} fois.`, "REMIND_LIMIT_REACHED");
  if (block === "too_soon") throw conflict("Une relance a déjà été envoyée il y a moins de 12 heures.", "REMIND_TOO_SOON", { nextAllowedAt: status.nextAllowedAt });

  const automatic = input.automatic === true;
  const message = automatic ? null : normalizeReminderMessage(input.message);
  const createdAt = now.toISOString();
  const { data, error } = await db
    .from("response_reminders")
    .insert({
      club_id: input.clubId,
      subject_type: input.subjectType,
      subject_id: input.subjectId,
      team_id: input.teamId ?? null,
      automatic,
      sent_by_user_id: automatic ? null : (input.sentByUserId ?? null),
      sent_by_licencie_id: automatic ? null : (input.sentByLicencieId ?? null),
      licencie_ids: [...new Set(input.licencieIds)],
      message,
      created_at: createdAt,
    })
    .select("id")
    .single();
  if (error || !data) throw new Error(`Relance non enregistrée : ${error?.message ?? "aucune ligne"}`);
  return { id: (data as { id: string }).id, createdAt, message };
}

/** Personnes relancées par ligne (id de ligne → `licencie_ids`), pour qui veut croiser avec les réponses (ex. `answeredSince`). */
export async function reminderRecipients(db: DbClient, subject: ReminderSubject): Promise<Map<string, string[]>> {
  return new Map((await loadRows(db, subject)).map((r) => [r.id, r.licencie_ids ?? []]));
}

/** Clé d'idempotence de la notification d'une relance manuelle. */
export const reminderDedupeKey = (reminderId: string): string => `reminder:${reminderId}`;
