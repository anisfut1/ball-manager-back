import { createVerify, generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCacheForTests } from "../../config/env.js";
import type { PushMessage, PushResult } from "./apns.js";
import { createFcmAccessTokenProvider, createFcmSender, defaultFcmSender, fcmConfig, resetFcmForTests, type FcmConfig } from "./fcm.js";

/** Expéditeur FCM HTTP v1. `fetch` est simulé : aucun appel réseau. Clé générée à l'exécution, jetons factices. */

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const EMAIL = "push@projet-test.example.test";
const CONFIG: FcmConfig = { projectId: "projet-test", clientEmail: EMAIL, privateKey: PEM };
const DEVICE = "fcm-test-token";
const ACCESS = "access-test-token";
const OAUTH_URL = "https://oauth2.googleapis.com/token";
const SEND_URL = "https://fcm.googleapis.com/v1/projects/projet-test/messages:send";
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const MESSAGE: PushMessage = { title: "Nouvelle convocation", body: "Message fictif", path: "/public/club-a/matchs/m1", threadId: "CONVOCATION_NEW", collapseId: "convocation:c1:r1" };

interface Call {
  url: string;
  init: RequestInit;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const accessResponse = (token = ACCESS) => json(200, { access_token: token, token_type: "Bearer", expires_in: 3600 });
const sentResponse = () => json(200, { name: "projects/projet-test/messages/1" });

/** Formes exactes de https://firebase.google.com/docs/cloud-messaging/error-codes. */
const fcmError = (code: number, status: string, errorCode: string) => ({
  error: { code, message: "message fictif", status, details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }] },
});
const BAD_REQUEST = {
  error: {
    code: 400,
    message: "Invalid value at 'message.data[0].value' (TYPE_STRING), 12",
    status: "INVALID_ARGUMENT",
    details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "message.data[0].value", description: "Invalid value at 'message.data[0].value' (TYPE_STRING), 12" }] }],
  },
};

let calls: Call[];
let logged: string[];

function fakeFetch(send: () => Response | Promise<Response> = sentResponse, oauth: () => Response | Promise<Response> = () => accessResponse()) {
  return vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    return url === OAUTH_URL ? oauth() : send();
  }) as unknown as typeof fetch;
}

const oauthCalls = () => calls.filter((c) => c.url === OAUTH_URL);
const sendCalls = () => calls.filter((c) => c.url === SEND_URL);
const sentMessage = () => (JSON.parse(String(sendCalls()[0]?.init.body)) as { message: Record<string, unknown> }).message;

function sender(fetchImpl: typeof fetch, now: () => number = () => NOW) {
  return createFcmSender(CONFIG, { fetch: fetchImpl, tokens: createFcmAccessTokenProvider(CONFIG, { fetch: fetchImpl, now }) });
}

const send = (fetchImpl: typeof fetch, message: PushMessage = MESSAGE) => sender(fetchImpl).send(DEVICE, "production", message);

beforeEach(() => {
  calls = [];
  logged = [];
  for (const method of ["error", "warn", "info", "log"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  resetFcmForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetEnvCacheForTests();
  resetFcmForTests();
});

describe("configuration", () => {
  const stub = (values: Partial<Record<"FCM_PROJECT_ID" | "FCM_CLIENT_EMAIL" | "FCM_PRIVATE_KEY", string | undefined>>) => {
    const all = { FCM_PROJECT_ID: "projet-test", FCM_CLIENT_EMAIL: EMAIL, FCM_PRIVATE_KEY: PEM, ...values };
    for (const [name, value] of Object.entries(all)) vi.stubEnv(name, value);
    resetEnvCacheForTests();
  };

  it("les trois variables présentes : configuré, sans avertissement", () => {
    stub({});
    expect(fcmConfig()).toEqual(CONFIG);
    expect(logged).toEqual([]);
  });

  it("clé avec des « \\n » littéraux (format Vercel)", () => {
    stub({ FCM_PRIVATE_KEY: PEM.replace(/\n/g, "\\n") });
    expect(fcmConfig()?.privateKey).toBe(PEM);
  });

  it.each(["FCM_PROJECT_ID", "FCM_CLIENT_EMAIL", "FCM_PRIVATE_KEY"] as const)("%s absente : non configuré", (name) => {
    stub({ [name]: undefined });
    expect(fcmConfig()).toBeNull();
    expect(defaultFcmSender()).toBeNull();
  });

  it.each(["FCM_PROJECT_ID", "FCM_CLIENT_EMAIL", "FCM_PRIVATE_KEY"] as const)("%s vide : compte comme absente, sans planter", (name) => {
    stub({ [name]: "" });
    expect(fcmConfig()).toBeNull();
  });

  it("clé illisible : non configuré, sans exception", () => {
    stub({ FCM_PRIVATE_KEY: "pas-une-cle" });
    expect(fcmConfig()).toBeNull();
    expect(defaultFcmSender()).toBeNull();
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain("pas-une-cle");
  });

  it("clé d'un autre type que RSA : non configuré", () => {
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    stub({ FCM_PRIVATE_KEY: ec });
    expect(fcmConfig()).toBeNull();
  });

  it("un seul avertissement par instance, sans aucune valeur", () => {
    stub({ FCM_PROJECT_ID: undefined });
    fcmConfig();
    fcmConfig();
    defaultFcmSender();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('"level":"warn"');
    expect(logged[0]).not.toContain(EMAIL);
    expect(logged[0]).not.toContain("PRIVATE KEY-----");
  });

  it("l'expéditeur par défaut garde le jeton d'accès d'un envoi à l'autre", async () => {
    stub({});
    vi.stubGlobal("fetch", fakeFetch());
    await defaultFcmSender()?.send(DEVICE, "production", MESSAGE);
    await defaultFcmSender()?.send(DEVICE, "production", MESSAGE);
    expect(oauthCalls()).toHaveLength(1);
    expect(sendCalls()).toHaveLength(2);
  });
});

describe("jeton d'accès", () => {
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

  it("échange un JWT RS256 signé, vérifiable avec la clé publique", async () => {
    const fetchImpl = fakeFetch();
    expect(await createFcmAccessTokenProvider(CONFIG, { fetch: fetchImpl, now: () => NOW }).get()).toBe(ACCESS);

    const init = oauthCalls()[0]?.init;
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");

    const [header, claims, signature] = String(form.get("assertion")).split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
    const iat = NOW / 1000;
    expect(decode(claims)).toEqual({ iss: EMAIL, sub: EMAIL, aud: OAUTH_URL, scope: "https://www.googleapis.com/auth/firebase.messaging", iat, exp: iat + 3600 });
    expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, signature, "base64url")).toBe(true);
  });

  it("réutilisé jusqu'à 5 minutes avant l'expiration, puis renouvelé", async () => {
    let now = NOW;
    const tokens = createFcmAccessTokenProvider(CONFIG, { fetch: fakeFetch(), now: () => now });
    await tokens.get();
    now = NOW + 55 * 60_000 - 1;
    await tokens.get();
    expect(oauthCalls()).toHaveLength(1);
    now = NOW + 55 * 60_000;
    await tokens.get();
    expect(oauthCalls()).toHaveLength(2);
  });

  it("appels simultanés : un seul échange", async () => {
    const tokens = createFcmAccessTokenProvider(CONFIG, { fetch: fakeFetch(), now: () => NOW });
    expect(await Promise.all([tokens.get(), tokens.get(), tokens.get()])).toEqual([ACCESS, ACCESS, ACCESS]);
    expect(oauthCalls()).toHaveLength(1);
  });

  it("échec d'échange : rien n'est gardé, l'appel suivant recommence", async () => {
    let attempt = 0;
    const tokens = createFcmAccessTokenProvider(CONFIG, { fetch: fakeFetch(sentResponse, () => (attempt++ === 0 ? json(400, { error: "invalid_grant" }) : accessResponse())), now: () => NOW });
    await expect(tokens.get()).rejects.toThrow("FCM:OAUTH_400");
    expect(await tokens.get()).toBe(ACCESS);
  });

  it("401 à l'envoi : le jeton est invalidé, le suivant est neuf", async () => {
    let issued = 0;
    const fetchImpl = fakeFetch(() => json(401, fcmError(401, "UNAUTHENTICATED", "THIRD_PARTY_AUTH_ERROR")), () => accessResponse(`access-${++issued}`));
    const s = sender(fetchImpl);
    await s.send(DEVICE, "production", MESSAGE);
    await s.send(DEVICE, "production", MESSAGE);
    expect(sendCalls().map((c) => new Headers(c.init.headers).get("authorization"))).toEqual(["Bearer access-1", "Bearer access-2"]);
  });

  it("l'invalidation d'un ancien jeton ne jette pas le jeton courant", async () => {
    const tokens = createFcmAccessTokenProvider(CONFIG, { fetch: fakeFetch(), now: () => NOW });
    await tokens.get();
    tokens.invalidate("ancien-jeton");
    await tokens.get();
    expect(oauthCalls()).toHaveLength(1);
  });
});

describe("message", () => {
  it("URL du projet, en-tête Bearer et forme exacte", async () => {
    expect(await send(fakeFetch())).toEqual({ ok: true });
    const call = sendCalls()[0];
    expect(call?.init.method).toBe("POST");
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(call?.init.headers).get("authorization")).toBe(`Bearer ${ACCESS}`);
    expect(new Headers(call?.init.headers).get("content-type")).toBe("application/json");
    expect(sentMessage()).toEqual({
      token: DEVICE,
      notification: { title: "Nouvelle convocation", body: "Message fictif" },
      data: { path: "/public/club-a/matchs/m1" },
      android: { priority: "HIGH", ttl: "86400s", notification: { channel_id: "vie-du-club", tag: "convocation:c1:r1" } },
    });
  });

  it("data : des chaînes, aucune clé interdite", async () => {
    await send(fakeFetch());
    const data = sentMessage().data as Record<string, unknown>;
    for (const [key, value] of Object.entries(data)) {
      expect(typeof value).toBe("string");
      expect(key).not.toMatch(/^(title|body|message|from|notification|message_type)$|^(google|gcm)/);
    }
  });

  it("sans path : pas de data ; sans clé d'idempotence : pas de tag", async () => {
    await send(fakeFetch(), { title: "t", body: "b", path: "", threadId: "TEST" });
    expect(sentMessage()).not.toHaveProperty("data");
    expect(sentMessage().android).toEqual({ priority: "HIGH", ttl: "86400s", notification: { channel_id: "vie-du-club" } });
  });
});

describe("classement des erreurs", () => {
  it("le type interdit retry: false avec permanent: true (vérifié par tsc)", () => {
    // @ts-expect-error — un jeton à révoquer ne porte jamais retry.
    const invalid: PushResult = { ok: false, status: 404, reason: "x", permanent: true, retry: false };
    expect(invalid.ok).toBe(false);
  });

  const revoke = (reason: string, status: number): PushResult => ({ ok: false, status, reason, permanent: true });
  const drop = (reason: string, status: number): PushResult => ({ ok: false, status, reason, permanent: false, retry: false });
  const retry = (reason: string, status: number): PushResult => ({ ok: false, status, reason, permanent: false });

  it.each([
    ["UNREGISTERED", 404, fcmError(404, "NOT_FOUND", "UNREGISTERED"), revoke("FCM:UNREGISTERED", 404)],
    ["INVALID_ARGUMENT", 400, fcmError(400, "INVALID_ARGUMENT", "INVALID_ARGUMENT"), drop("FCM:INVALID_ARGUMENT", 400)],
    ["400 sans errorCode (BadRequest)", 400, BAD_REQUEST, drop("FCM:INVALID_ARGUMENT", 400)],
    ["SENDER_ID_MISMATCH", 403, fcmError(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH"), drop("FCM:SENDER_ID_MISMATCH", 403)],
    ["401 sans errorCode", 401, { error: { code: 401, status: "UNAUTHENTICATED" } }, retry("FCM:UNAUTHENTICATED", 401)],
    ["THIRD_PARTY_AUTH_ERROR", 401, fcmError(401, "UNAUTHENTICATED", "THIRD_PARTY_AUTH_ERROR"), retry("FCM:THIRD_PARTY_AUTH_ERROR", 401)],
    ["PERMISSION_DENIED", 403, { error: { code: 403, status: "PERMISSION_DENIED" } }, retry("FCM:PERMISSION_DENIED", 403)],
    ["THIRD_PARTY_PERMISSION_DENIED", 403, fcmError(403, "PERMISSION_DENIED", "THIRD_PARTY_PERMISSION_DENIED"), retry("FCM:THIRD_PARTY_PERMISSION_DENIED", 403)],
    ["QUOTA_EXCEEDED", 429, fcmError(429, "RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED"), retry("FCM:QUOTA_EXCEEDED", 429)],
    ["INTERNAL", 500, fcmError(500, "INTERNAL", "INTERNAL"), retry("FCM:INTERNAL", 500)],
    ["UNAVAILABLE", 503, fcmError(503, "UNAVAILABLE", "UNAVAILABLE"), retry("FCM:UNAVAILABLE", 503)],
    ["code inconnu", 418, fcmError(418, "UNKNOWN", "UNSPECIFIED_ERROR"), retry("FCM:UNSPECIFIED_ERROR", 418)],
    ["404 sans errorCode : jamais de révocation", 404, { error: { code: 404, status: "NOT_FOUND" } }, retry("FCM:NOT_FOUND", 404)],
  ])("%s", async (_name, status, body, expected) => {
    expect(await send(fakeFetch(() => json(status, body)))).toEqual(expected);
  });

  it("errorCode prime sur le statut HTTP", async () => {
    expect(await send(fakeFetch(() => json(500, fcmError(500, "INTERNAL", "UNREGISTERED"))))).toEqual(revoke("FCM:UNREGISTERED", 500));
  });

  it.each([400, 404, 502])("réponse non lisible (HTTP %i) : réessai sans révocation", async (status) => {
    expect(await send(fakeFetch(() => new Response("<html>erreur</html>", { status })))).toEqual(retry(`FCM:HTTP_${status}`, status));
  });

  it("délai dépassé : réessai", async () => {
    const result = await send(
      fakeFetch(() => {
        throw new DOMException("délai", "TimeoutError");
      }),
    );
    expect(result).toEqual(retry("FCM:TIMEOUT", 0));
  });

  it("erreur réseau : réessai, sans recopier le message d'origine", async () => {
    const result = await send(
      fakeFetch(() => {
        throw new TypeError(`échec vers ${DEVICE}`);
      }),
    );
    expect(result).toEqual(retry("FCM:NETWORK", 0));
  });

  it.each([
    ["refus", () => json(400, { error: "invalid_grant" }), retry("FCM:OAUTH_400", 400)],
    ["réponse sans jeton", () => json(200, {}), retry("FCM:OAUTH_200", 200)],
    ["réponse non lisible", () => new Response("x", { status: 500 }), retry("FCM:OAUTH_500", 500)],
  ])("échange OAuth en échec (%s) : réessai, aucun envoi", async (_name, oauth, expected) => {
    expect(await send(fakeFetch(sentResponse, oauth))).toEqual(expected);
    expect(sendCalls()).toEqual([]);
  });

  it("échange OAuth hors délai ou réseau : réessai, sans exception", async () => {
    const result = await send(
      fakeFetch(sentResponse, () => {
        throw new DOMException("délai", "TimeoutError");
      }),
    );
    expect(result).toEqual(retry("FCM:OAUTH_TIMEOUT", 0));
  });
});

describe("journaux", () => {
  it("aucun jeton, clé ni e-mail du compte de service, quel que soit l'échec", async () => {
    const echo = { error: { code: 400, status: "INVALID_ARGUMENT", message: `${DEVICE} ${ACCESS} ${EMAIL}` } };
    const answers = [
      json(400, echo),
      json(403, fcmError(403, "PERMISSION_DENIED", "SENDER_ID_MISMATCH")),
      json(401, echo),
      new Response(DEVICE, { status: 500 }),
    ];
    const results: PushResult[] = [];
    for (const answer of answers) results.push(await send(fakeFetch(() => answer)));
    results.push(
      await send(
        fakeFetch(() => {
          throw new TypeError(`${DEVICE} ${ACCESS}`);
        }),
      ),
    );
    const output = `${logged.join("\n")}\n${JSON.stringify(results)}`;
    for (const secret of [DEVICE, ACCESS, EMAIL, "PRIVATE KEY", String(PEM.split("\n")[1])]) expect(output).not.toContain(secret);
    expect(logged.join("\n")).toContain("FCM:SENDER_ID_MISMATCH");
    expect(logged.join("\n")).toContain("FCM:INVALID_ARGUMENT");
  });
});
