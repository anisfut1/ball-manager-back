import { createPrivateKey, sign } from "node:crypto";
import { getEnv } from "../../config/env.js";
import { logError, logWarn } from "../../logger.js";
import type { PushMessage, PushResult, PushSender } from "./apns.js";

/**
 * Envoi FCM HTTP v1 direct (jeton d'accès OAuth obtenu avec un JWT RS256 du
 * compte de service), sans SDK. Voir docs/PUSH.md.
 *
 * Les raisons d'échec sont des codes (`FCM:…`) : jamais le message de Google ni
 * celui d'une exception, qui pourraient recopier un jeton.
 */

export interface FcmConfig {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

interface FcmDeps {
  fetch?: typeof fetch;
  now?: () => number;
}

const OAUTH_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TIMEOUT_MS = 10_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const ANDROID_CHANNEL = "vie-du-club";
const FCM_ERROR_TYPE = "type.googleapis.com/google.firebase.fcm.v1.FcmError";

let warned = false;

/** Un seul avertissement par instance, sans aucune valeur. */
function notConfigured(cause: string): null {
  if (!warned) logWarn(`FCM non configuré (${cause}) : les appareils Android ne reçoivent pas les notifications`);
  warned = true;
  return null;
}

function isRsaKey(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
}

/** Tout ou rien. Une clé illisible vaut « non configuré » : elle ne doit jamais couper l'envoi iOS. */
export function fcmConfig(): FcmConfig | null {
  const env = getEnv();
  if (!env.FCM_PROJECT_ID || !env.FCM_CLIENT_EMAIL || !env.FCM_PRIVATE_KEY) return notConfigured("variables FCM_* incomplètes");
  const privateKey = env.FCM_PRIVATE_KEY.replace(/\\n/g, "\n");
  if (!isRsaKey(privateKey)) return notConfigured("FCM_PRIVATE_KEY illisible");
  return { projectId: env.FCM_PROJECT_ID, clientEmail: env.FCM_CLIENT_EMAIL, privateKey };
}

// ─── Jeton d'accès ──────────────────────────────────────────────────────────

class FcmAuthError extends Error {
  constructor(
    readonly reason: string,
    readonly status: number,
  ) {
    super(reason);
  }
}

const failureCode = (error: unknown) => (error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "NETWORK");

const b64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function assertion(config: FcmConfig, nowSeconds: number): string {
  const claims = { iss: config.clientEmail, sub: config.clientEmail, aud: OAUTH_URL, scope: SCOPE, iat: nowSeconds, exp: nowSeconds + 3600 };
  const input = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url(claims)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), config.privateKey).toString("base64url")}`;
}

export interface FcmAccessTokens {
  get(): Promise<string>;
  /** Jeton refusé par FCM : oublié, sauf s'il a déjà été remplacé. */
  invalidate(token: string): void;
}

/** Jeton d'accès gardé en mémoire uniquement ; un seul échange à la fois. */
export function createFcmAccessTokenProvider(config: FcmConfig, deps: FcmDeps = {}): FcmAccessTokens {
  const now = deps.now ?? Date.now;
  let cached: { value: string; renewAt: number } | null = null;
  let pending: Promise<string> | null = null;

  const exchange = async (): Promise<string> => {
    const issuedAt = now();
    let response: Response;
    try {
      response = await (deps.fetch ?? fetch)(OAUTH_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: assertion(config, Math.floor(issuedAt / 1000)) }).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new FcmAuthError(`FCM:OAUTH_${failureCode(error)}`, 0);
    }
    const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (!response.ok || typeof body?.access_token !== "string") throw new FcmAuthError(`FCM:OAUTH_${response.status}`, response.status);
    const lifetimeMs = (typeof body.expires_in === "number" ? body.expires_in : 3600) * 1000;
    cached = { value: body.access_token, renewAt: issuedAt + lifetimeMs - REFRESH_MARGIN_MS };
    return body.access_token;
  };

  return {
    get() {
      if (cached && now() < cached.renewAt) return Promise.resolve(cached.value);
      pending ??= exchange().finally(() => {
        pending = null;
      });
      return pending;
    },
    invalidate(token) {
      if (cached?.value === token) cached = null;
    },
  };
}

// ─── Classement des erreurs ─────────────────────────────────────────────────

interface FcmErrorBody {
  error?: { status?: unknown; details?: unknown };
}

const code = (value: unknown) => (typeof value === "string" && /^[A-Z_]{1,40}$/.test(value) ? value : null);

function fcmErrorCode(details: unknown): string | null {
  if (!Array.isArray(details)) return null;
  const detail = (details as ({ "@type"?: unknown; errorCode?: unknown } | null)[]).find((d) => d?.["@type"] === FCM_ERROR_TYPE);
  return code(detail?.errorCode);
}

/**
 * `errorCode` (FcmError) d'abord, statut HTTP seulement s'il est absent.
 * Révocation sur `UNREGISTERED` uniquement : un 404 nu (projet mal saisi…) ne
 * doit pas révoquer tous les appareils. Réponse illisible : réessai.
 */
function classify(status: number, body: FcmErrorBody | null): PushResult {
  const error = body?.error;
  const errorCode = fcmErrorCode(error?.details);
  const reason = `FCM:${errorCode ?? code(error?.status) ?? `HTTP_${status}`}`;
  const failure = { ok: false as const, status, reason };
  if (errorCode === "UNREGISTERED") return { ...failure, permanent: true };
  const rejected = errorCode ? errorCode === "INVALID_ARGUMENT" || errorCode === "SENDER_ID_MISMATCH" : Boolean(error) && status === 400;
  return rejected ? { ...failure, permanent: false, retry: false } : { ...failure, permanent: false };
}

// ─── Expéditeur ─────────────────────────────────────────────────────────────

function fcmBody(token: string, message: PushMessage): string {
  return JSON.stringify({
    message: {
      token,
      notification: { title: message.title, body: message.body },
      // Seul `path` : title, body et message seraient interprétés par expo-notifications.
      ...(message.path ? { data: { path: message.path } } : {}),
      android: {
        priority: "HIGH",
        ttl: "86400s",
        notification: { channel_id: ANDROID_CHANNEL, ...(message.collapseId ? { tag: message.collapseId } : {}) },
      },
    },
  });
}

/** `send` ne lève jamais : une exception laisserait la notification réservée, puis tout renvoyée (iOS compris). */
export function createFcmSender(config: FcmConfig, deps: FcmDeps & { tokens: FcmAccessTokens }): PushSender {
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`;
  return {
    async send(token, _environment, message) {
      let accessToken: string;
      try {
        accessToken = await deps.tokens.get();
      } catch (error) {
        const { reason, status } = error instanceof FcmAuthError ? error : { reason: "FCM:OAUTH_ERROR", status: 0 };
        return { ok: false, status, reason, permanent: false };
      }
      let response: Response;
      try {
        response = await (deps.fetch ?? fetch)(url, {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
          body: fcmBody(token, message),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
      } catch (error) {
        return { ok: false, status: 0, reason: `FCM:${failureCode(error)}`, permanent: false };
      }
      if (response.ok) return { ok: true };
      if (response.status === 401 || response.status === 403) deps.tokens.invalidate(accessToken);
      const result = classify(response.status, (await response.json().catch(() => null)) as FcmErrorBody | null);
      if (!result.ok && result.retry === false) logError("Envoi FCM refusé, sans nouvel essai (message ou configuration à vérifier)", undefined, { reason: result.reason, status: response.status });
      return result;
    },
    close() {},
  };
}

let shared: { key: string; tokens: FcmAccessTokens } | null = null;

/** Expéditeur de production. Le jeton d'accès vit au niveau du module : réutilisé d'un envoi à l'autre. */
export function defaultFcmSender(): PushSender | null {
  const config = fcmConfig();
  if (!config) return null;
  const key = `${config.projectId}\n${config.clientEmail}\n${config.privateKey}`;
  if (shared?.key !== key) shared = { key, tokens: createFcmAccessTokenProvider(config) };
  return createFcmSender(config, { tokens: shared.tokens });
}

/** Réservé aux tests : oublie le jeton d'accès et l'avertissement déjà émis. */
export function resetFcmForTests(): void {
  warned = false;
  shared = null;
}
