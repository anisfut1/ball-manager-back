import type { DbClient } from "../../db/client.js";
import { logError, logInfo } from "../../logger.js";
import { isPersonalLinkExpired } from "../public-tables/token.js";
import { apnsConfig, createApnsSender, type PushEnvironment, type PushResult, type PushSender } from "./apns.js";
import { defaultFcmSender } from "./fcm.js";

/**
 * Notifications push : jetons d'appareil, file d'envoi (`notification_outbox`)
 * et envoi. Voir ball-manager-web/docs/IOS_PUSH.md.
 *
 * Destinataires = des LICENCIÉS. Les appareils sont résolus au moment de
 * l'envoi : session d'appareil active, droit encore adossé à un lien
 * personnel valide, jeton push non révoqué. Déconnexion, lien réinitialisé
 * ou session expirée => plus de notification, sans autre nettoyage. Pour un
 * compte : la session Supabase qui a enregistré le jeton doit exister encore.
 */

export type NotificationKind =
  | "CONVOCATION_NEW"
  | "CONVOCATION_UPDATED"
  | "RESPONSE_REMINDER"
  | "AVAILABILITY_REQUEST"
  | "MATCH_CHANGED"
  | "MATCH_CANCELLED"
  | "MATCH_RESULT"
  | "TRAINING_CHANGED"
  | "TRAINING_CANCELLED"
  | "DEROGATION_UPDATED"
  | "DEROGATION_REQUEST"
  | "DEROGATION_MESSAGE"
  | "TABLE_ASSIGNED"
  | "TABLE_REMOVED"
  | "TABLE_WITHDRAWN"
  | "TABLE_REMINDER"
  | "TABLE_INCOMPLETE"
  | "LAUNDRY_ASSIGNED"
  | "COACH_TASK_NEW"
  | "CONVOCATION_DECLINED"
  | "ACCESS_REQUEST"
  | "MATCH_REMINDER"
  | "TRAINING_REMINDER"
  | "TRAINING_RESPONSE_REMINDER"
  | "POLL_NEW"
  | "POLL_REMINDER"
  | "POLL_REOPENED";

export const OUTBOX_MAX_ATTEMPTS = 5;
/** Une notification qui n'a pas pu partir en 24 h n'a plus d'intérêt (convocation déjà vue sur le site…). */
export const OUTBOX_EXPIRY_MS = 24 * 3_600_000;
const SENDING_LEASE_MS = 10 * 60_000;

// ─── Expéditeurs (remplaçables en test) ─────────────────────────────────────

let senderFactory: () => PushSender | null = () => {
  const config = apnsConfig();
  return config ? createApnsSender(config) : null;
};

/** Réservé aux tests : expéditeur simulé (ou `null` = push désactivé). */
export function setPushSenderFactoryForTests(factory: () => PushSender | null): void {
  senderFactory = factory;
}

let fcmSenderFactory: () => PushSender | null = defaultFcmSender;

/** Réservé aux tests : expéditeur Android simulé (ou `null` = FCM non configuré). */
export function setFcmSenderFactoryForTests(factory: () => PushSender | null): void {
  fcmSenderFactory = factory;
}

/** Un expéditeur par service ; chacun est absent quand son service n'est pas configuré. */
interface Senders {
  ios: PushSender | null;
  android: PushSender | null;
  close(): void;
}

/** `null` si aucun service n'est configuré : push désactivé. */
function openSenders(): Senders | null {
  const ios = senderFactory();
  const android = fcmSenderFactory();
  if (!ios && !android) return null;
  return {
    ios,
    android,
    close() {
      ios?.close();
      android?.close();
    },
  };
}

// ─── Jetons d'appareil ──────────────────────────────────────────────────────

export type PushPlatform = "ios" | "android";

interface PushTokenInput {
  token: string;
  platform?: PushPlatform;
  /** Environnement APNs : obligatoire pour iOS (contrat), sans objet pour Android. */
  environment?: PushEnvironment;
  appVersion?: string | null;
}

/** Un jeton APNs (hexadécimal) est rangé en minuscules ; un jeton FCM est sensible à la casse. */
const storedToken = (platform: PushPlatform, token: string) => (platform === "android" ? token : token.toLowerCase());

const registeredFields = ({ token, platform = "ios", environment = "production", appVersion }: PushTokenInput) => ({
  token: storedToken(platform, token),
  platform,
  environment: platform === "android" ? ("production" as const) : environment,
  app_version: appVersion?.slice(0, 32) ?? null,
});

export async function registerPushToken(
  db: DbClient,
  session: { id: string; clubId: string },
  input: PushTokenInput,
  now: Date = new Date(),
): Promise<void> {
  const at = now.toISOString();
  await db.from("device_push_tokens").upsert(
    {
      session_id: session.id,
      club_id: session.clubId,
      ...registeredFields(input),
      last_seen_at: at,
      revoked_at: null,
      revoked_reason: null,
    },
    { onConflict: "session_id" },
  );
}

export async function removePushToken(db: DbClient, sessionId: string, reason = "user", now: Date = new Date()): Promise<void> {
  await db.from("device_push_tokens").update({ revoked_at: now.toISOString(), revoked_reason: reason }).eq("session_id", sessionId).is("revoked_at", null);
}

/** Jeton refusé définitivement par APNs ou FCM (app supprimée…) : retiré des sessions comme des comptes. */
async function revokeTokenEverywhere(db: DbClient, token: string, reason: string, now: Date): Promise<void> {
  const update = { revoked_at: now.toISOString(), revoked_reason: reason.slice(0, 64) };
  await db.from("device_push_tokens").update(update).eq("token", token).is("revoked_at", null);
  await db.from("account_push_tokens").update(update).eq("token", token).is("revoked_at", null);
}

// ─── Jetons de compte ───────────────────────────────────────────────────────

export async function registerAccountPushToken(
  db: DbClient,
  account: { userId: string; clubId: string; sessionId: string | null },
  input: PushTokenInput,
  now: Date = new Date(),
): Promise<void> {
  const at = now.toISOString();
  await db.from("account_push_tokens").upsert(
    {
      user_id: account.userId,
      club_id: account.clubId,
      // Toujours écrite : un ré-enregistrement rattache le jeton à la session courante.
      auth_session_id: account.sessionId,
      ...registeredFields(input),
      last_seen_at: at,
      revoked_at: null,
      revoked_reason: null,
    },
    { onConflict: "user_id,club_id,token" },
  );
}

/** Déconnexion d'un appareil : son jeton seulement (les autres appareils du compte continuent de recevoir). */
export async function removeAccountPushToken(db: DbClient, account: { userId: string; clubId: string }, token: string, platform: PushPlatform = "ios", now: Date = new Date()): Promise<void> {
  await db.from("account_push_tokens").update({ revoked_at: now.toISOString(), revoked_reason: "user" }).eq("user_id", account.userId).eq("club_id", account.clubId).eq("token", storedToken(platform, token)).is("revoked_at", null);
}

export interface PushTarget {
  token: string;
  environment: PushEnvironment;
  platform: PushPlatform;
}

/**
 * Les jetons Android ne doivent JAMAIS partir vers APNs, qui les refuserait
 * (`BadDeviceToken`) et les ferait révoquer : ils vont vers FCM, ou sont
 * écartés. On isole `android` (au lieu de n'accepter que `ios`) pour qu'une
 * plateforme non lue ne coupe pas les iPhone.
 */
const isAndroid = (target: PushTarget) => target.platform === "android";

/** Appareils joignables pour ces licenciés de CE club (un appareil = une fois, même avec deux enfants). */
export async function pushTargets(db: DbClient, clubId: string, licencieIds: readonly string[], now: Date = new Date()): Promise<PushTarget[]> {
  if (licencieIds.length === 0) return [];
  const byToken = new Map<string, PushTarget>();
  for (const t of await sessionPushTargets(db, clubId, licencieIds, now)) byToken.set(t.token, t);
  for (const t of await accountPushTargets(db, clubId, licencieIds)) byToken.set(t.token, t);
  return [...byToken.values()];
}

/**
 * Comptes (docs/ACCOUNTS.md) : tous les comptes qui suivent ces licenciés
 * (lien actif et validé) et leurs iPhone dont la session existe encore. Une seule
 * requête pour le lot. En cas d'échec, une erreur est levée : jamais de repli
 * sur une lecture sans filtre de session.
 */
async function accountPushTargets(db: DbClient, clubId: string, licencieIds: readonly string[]): Promise<PushTarget[]> {
  const { data: links } = await db.from("account_licencie_links").select("user_id").eq("club_id", clubId).eq("status", "active").neq("source", "request").in("licencie_id", [...licencieIds]);
  const userIds = [...new Set(((links ?? []) as { user_id: string }[]).map((l) => l.user_id))];
  if (userIds.length === 0) return [];
  const { data, error } = await db.rpc("account_push_targets", { p_club_id: clubId, p_user_ids: userIds });
  if (error) throw new Error(`Jetons push des comptes illisibles : ${error.message}`);
  return ((data ?? []) as PushTarget[]).map((t) => ({ token: t.token, environment: t.environment, platform: t.platform }));
}

/** Sessions d'appareil (avant les comptes) : droit adossé à un lien personnel encore valide. */
async function sessionPushTargets(db: DbClient, clubId: string, licencieIds: readonly string[], now: Date): Promise<PushTarget[]> {
  const { data: grantRows } = await db.from("device_session_grants").select("session_id, token_id").eq("club_id", clubId).in("licencie_id", [...licencieIds]);
  const grants = (grantRows ?? []) as { session_id: string; token_id: string }[];
  if (grants.length === 0) return [];

  const { data: liveTokens } = await db.from("licencie_public_tokens").select("id, expires_at").eq("club_id", clubId).in("id", [...new Set(grants.map((g) => g.token_id))]).is("revoked_at", null);
  const live = new Set(((liveTokens ?? []) as { id: string; expires_at: string | null }[]).filter((t) => !isPersonalLinkExpired(t.expires_at, now)).map((t) => t.id));
  const sessionIds = [...new Set(grants.filter((g) => live.has(g.token_id)).map((g) => g.session_id))];
  if (sessionIds.length === 0) return [];

  const { data: sessionRows } = await db.from("device_sessions").select("id, expires_at, revoked_at").eq("club_id", clubId).in("id", sessionIds).is("revoked_at", null);
  const active = ((sessionRows ?? []) as { id: string; expires_at: string }[]).filter((s) => new Date(s.expires_at).getTime() > now.getTime()).map((s) => s.id);
  if (active.length === 0) return [];

  const { data: tokenRows } = await db.from("device_push_tokens").select("token, environment, platform").eq("club_id", clubId).in("session_id", active).is("revoked_at", null);
  const byToken = new Map<string, PushTarget>();
  for (const t of (tokenRows ?? []) as PushTarget[]) byToken.set(t.token, { token: t.token, environment: t.environment, platform: t.platform });
  return [...byToken.values()];
}

// ─── Test depuis l'app ──────────────────────────────────────────────────────

export type PushTestStatus = "sent" | "not_configured" | "no_token" | "failed";

/**
 * « Envoyer une notification de test » (Profil de l'app) : UNIQUEMENT vers le
 * jeton de CETTE session — jamais l'équipe, jamais un autre appareil. Dit
 * aussi si le service de ce téléphone est configuré (`not_configured`). Rien n'est mis en
 * file : un test raté ne se renvoie pas tout seul.
 */
export async function sendTestPush(db: DbClient, session: { id: string; clubId: string }, now: Date = new Date()): Promise<{ status: PushTestStatus; reason: string | null }> {
  const { data: row } = await db.from("device_push_tokens").select("token, environment, platform").eq("session_id", session.id).is("revoked_at", null).maybeSingle();
  return sendTestPushTo(db, session.clubId, row as PushTarget | null, now);
}

/** Même test pour un compte : uniquement vers le jeton de CE téléphone, s'il appartient bien au compte. */
export async function sendAccountTestPush(db: DbClient, account: { userId: string; clubId: string }, token: string, platform: PushPlatform = "ios", now: Date = new Date()): Promise<{ status: PushTestStatus; reason: string | null }> {
  const { data: row } = await db.from("account_push_tokens").select("token, environment, platform").eq("user_id", account.userId).eq("club_id", account.clubId).eq("token", storedToken(platform, token)).is("revoked_at", null).maybeSingle();
  return sendTestPushTo(db, account.clubId, row as PushTarget | null, now, platform);
}

async function sendTestPushTo(db: DbClient, clubId: string, target: PushTarget | null, now: Date, platform: PushPlatform = "ios"): Promise<{ status: PushTestStatus; reason: string | null }> {
  const senders = openSenders();
  if (!senders) return { status: "not_configured", reason: null };
  try {
    // Sans jeton, la réponse reste celle d'iOS, sauf pour un Android avec FCM.
    if (!target) return { status: senders.ios || (platform === "android" && senders.android) ? "no_token" : "not_configured", reason: null };
    const android = isAndroid(target);
    const sender = android ? senders.android : senders.ios;
    if (!sender) return { status: "not_configured", reason: null };
    const { data: club } = await db.from("clubs").select("slug").eq("id", clubId).maybeSingle();
    const slug = (club as { slug: string } | null)?.slug ?? "";
    const result = await sender.send(target.token, target.environment, {
      title: "Ball Manager",
      body: `Les notifications fonctionnent sur ${android ? "ce téléphone" : "cet iPhone"}.`,
      path: `/public/${encodeURIComponent(slug)}/accueil`,
      threadId: "TEST",
    });
    if (result.ok) return { status: "sent", reason: null };
    if (result.permanent) await revokeTokenEverywhere(db, target.token, result.reason, now);
    return { status: "failed", reason: result.reason.slice(0, 200) };
  } finally {
    senders.close();
  }
}

// ─── File d'envoi ───────────────────────────────────────────────────────────

export interface NotificationInput {
  clubId: string;
  kind: NotificationKind;
  /** Idempotence : la même clé n'est mise en file qu'une fois (ex. `convocation:<id>:r3`). */
  dedupeKey: string;
  licencieIds: readonly string[];
  title: string;
  body: string;
  /** Chemin relatif, construit avec `paths.*` (src/links/links.ts) à partir du slug du club. */
  path: (clubSlug: string) => string;
}

interface OutboxRow {
  id: string;
  club_id: string;
  kind: NotificationKind;
  dedupe_key: string;
  licencie_ids: string[];
  title: string;
  body: string;
  path: string;
  status: string;
  attempts: number;
  created_at: string;
}

const OUTBOX_COLUMNS = "id, club_id, kind, dedupe_key, licencie_ids, title, body, path, status, attempts, created_at";

/**
 * Mise en file sans envoi (2026-10-19) : le worker local du club (synchro
 * FFBB) n'a pas les clés APNs, qui restent sur Vercel. Avec
 * `PUSH_QUEUE_ONLY=1`, la notification est écrite dans la file et c'est le
 * cron Vercel `/internal/cron/push` qui l'envoie.
 */
function queueOnly(): boolean {
  return process.env.PUSH_QUEUE_ONLY === "1";
}

/**
 * Met une notification en file puis tente l'envoi tout de suite (le cron
 * `/internal/cron/push` reprend ce qui a échoué). Ne fait JAMAIS échouer
 * l'action qui l'appelle (convocation, annulation…) : erreurs journalisées.
 * Push non configuré (ni clé APNs ni FCM) : rien n'est écrit, sauf en mode
 * « file seulement » (worker local), où l'envoi est laissé à Vercel.
 */
export async function notify(db: DbClient, input: NotificationInput): Promise<void> {
  try {
    const ids = [...new Set(input.licencieIds)];
    if (ids.length === 0) return;
    const senders = queueOnly() ? null : openSenders();
    if (!senders && !queueOnly()) return;
    try {
      const { data: club } = await db.from("clubs").select("id, slug").eq("id", input.clubId).maybeSingle();
      if (!club) return;
      const { data } = await db
        .from("notification_outbox")
        .upsert(
          { club_id: input.clubId, kind: input.kind, dedupe_key: input.dedupeKey.slice(0, 200), licencie_ids: ids, title: input.title, body: input.body, path: input.path(club.slug as string), status: "pending", attempts: 0 },
          { onConflict: "dedupe_key", ignoreDuplicates: true },
        )
        .select(OUTBOX_COLUMNS);
      if (!senders) return;
      for (const row of (data ?? []) as OutboxRow[]) {
        if (row.status === "pending" && row.attempts === 0) await deliver(db, senders, row);
      }
    } finally {
      senders?.close();
    }
  } catch (error) {
    logError("Notification push non mise en file", error);
  }
}

async function claim(db: DbClient, row: OutboxRow, now: Date): Promise<boolean> {
  const { data } = await db
    .from("notification_outbox")
    .update({ status: "sending", next_attempt_at: new Date(now.getTime() + SENDING_LEASE_MS).toISOString() })
    .eq("id", row.id)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  return Boolean(data);
}

/** Envois Android simultanés : un appel FCM peut prendre 10 s. */
const ANDROID_BATCH = 10;

/**
 * Envoie UNE notification (après l'avoir réservée : jamais deux envois
 * concurrents). Au moins un appareil atteint => envoyée (pas de renvoi, qui
 * doublerait chez les autres). Aucun atteint pour une raison passagère =>
 * nouvel essai plus tard (1, 2, 4, 8 min), jusqu'à 5 essais.
 */
async function deliver(db: DbClient, senders: Senders, row: OutboxRow, now: Date = new Date()): Promise<"sent" | "retry" | "failed" | "skipped"> {
  if (!(await claim(db, row, now))) return "skipped";
  let targets: PushTarget[] = [];
  let delivered = 0;
  let transient: string | null = null;
  try {
    targets = await pushTargets(db, row.club_id, row.licencie_ids, now);
  } catch (error) {
    // Personne n'est notifié sans filtre : la notification repart plus tard.
    logError("Destinataires push illisibles", error);
    transient = "Destinataires illisibles";
  }
  const ios = targets.filter((t) => !isAndroid(t));
  const android = targets.filter(isAndroid);
  if (!senders.ios && ios.length > 0) logInfo("Cibles iOS ignorées : APNs non configuré", { notification: row.id, devices: ios.length });
  if (!senders.android && android.length > 0) logInfo("Cibles Android ignorées : FCM non configuré", { notification: row.id, devices: android.length });

  const message = { title: row.title, body: row.body, path: row.path, threadId: row.kind, collapseId: row.dedupe_key };
  /** Refus sans nouvel essai : seulement gardé pour le diagnostic. */
  let rejected: string | null = null;
  const settle = async (target: PushTarget, result: PushResult) => {
    if (result.ok) delivered += 1;
    else if (result.permanent) await revokeTokenEverywhere(db, target.token, result.reason, now);
    else if (result.retry === false) rejected = result.reason.slice(0, 200);
    else transient = result.reason.slice(0, 200);
  };
  // iOS d'abord, un par un ; Android ensuite : une lenteur FCM ne retarde aucun iPhone.
  if (senders.ios) {
    for (const target of ios) await settle(target, await senders.ios.send(target.token, target.environment, message));
  }
  const fcm = senders.android;
  if (fcm) {
    for (let from = 0; from < android.length; from += ANDROID_BATCH) {
      const batch = android.slice(from, from + ANDROID_BATCH);
      const results = await Promise.all(batch.map(async (target) => ({ target, result: await fcm.send(target.token, target.environment, message) })));
      for (const { target, result } of results) await settle(target, result);
    }
  }
  const attempts = row.attempts + 1;
  if (delivered > 0 || !transient) {
    await db.from("notification_outbox").update({ status: "sent", attempts, devices_sent: delivered, sent_at: now.toISOString(), last_error: transient ?? rejected }).eq("id", row.id);
    return "sent";
  }
  if (attempts >= OUTBOX_MAX_ATTEMPTS) {
    await db.from("notification_outbox").update({ status: "failed", attempts, last_error: transient }).eq("id", row.id);
    return "failed";
  }
  await db
    .from("notification_outbox")
    .update({ status: "pending", attempts, last_error: transient, next_attempt_at: new Date(now.getTime() + 2 ** (attempts - 1) * 60_000).toISOString() })
    .eq("id", row.id);
  return "retry";
}

/** `/internal/cron/push` : reprend les envois dus, libère les réservations abandonnées, expire les trop anciens. */
export async function processOutbox(db: DbClient, options: { now?: Date; limit?: number } = {}) {
  const now = options.now ?? new Date();
  const senders = openSenders();
  if (!senders) return { enabled: false, sent: 0, retried: 0, failed: 0, expired: 0 };
  const counts = { enabled: true, sent: 0, retried: 0, failed: 0, expired: 0 };
  try {
    // Réservation abandonnée (fonction interrompue) : remise en file.
    await db.from("notification_outbox").update({ status: "pending" }).eq("status", "sending").lt("next_attempt_at", now.toISOString());

    const { data } = await db.from("notification_outbox").select(OUTBOX_COLUMNS).eq("status", "pending").lte("next_attempt_at", now.toISOString()).order("next_attempt_at", { ascending: true }).limit(options.limit ?? 50);
    for (const row of (data ?? []) as OutboxRow[]) {
      if (now.getTime() - new Date(row.created_at).getTime() > OUTBOX_EXPIRY_MS) {
        await db.from("notification_outbox").update({ status: "expired" }).eq("id", row.id).eq("status", "pending");
        counts.expired += 1;
        continue;
      }
      const outcome = await deliver(db, senders, row, now);
      if (outcome === "sent") counts.sent += 1;
      else if (outcome === "retry") counts.retried += 1;
      else if (outcome === "failed") counts.failed += 1;
    }
  } finally {
    senders.close();
  }
  return counts;
}
