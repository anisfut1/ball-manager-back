import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimits } from "../../security/rate-limit.js";
import { resetEnvCacheForTests } from "../../config/env.js";

/**
 * POST /v1/account/sign-out (docs/ACCOUNTS.md). Le vrai client Supabase tourne :
 * seules les réponses HTTP de GoTrue et de PostgREST sont simulées.
 * Données fictives.
 */
const { app } = await import("../../app.js");

const TOKEN = "test-refresh-token";
type Reply = () => Response;
const json = (status: number, body: unknown): Reply => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const gotrueError = (status: number, code: string) => json(status, { code: status, error_code: code, msg: `Erreur simulée (${code})` });
const SESSION = { access_token: "test-access-token", refresh_token: "test-next-refresh-token", expires_in: 3600, expires_at: 4_000_000_000, token_type: "bearer", user: { id: "u1", email: "lea@example.test" } };

let replies: { token: Reply; logout: Reply; rpc: Reply };
let calls: { path: string; body: string; authorization: string | null }[];
let logs: string[];

beforeEach(() => {
  resetRateLimits();
  vi.stubEnv("SUPABASE_URL", "http://supabase.test");
  vi.stubEnv("SUPABASE_ANON_KEY", "test-anon-key");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-key");
  resetEnvCacheForTests();
  replies = { token: json(200, SESSION), logout: () => new Response(null, { status: 204 }), rpc: json(200, true) };
  calls = [];
  logs = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => void logs.push(args.join(" ")));
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    calls.push({ path, body: String(init.body ?? ""), authorization: new Headers(init.headers).get("authorization") });
    if (path === "/auth/v1/token?grant_type=refresh_token") return replies.token();
    if (path === "/auth/v1/logout?scope=local") return replies.logout();
    if (path === "/rest/v1/rpc/revoke_session_by_refresh_token") return replies.rpc();
    throw new Error(`Appel inattendu : ${path}`);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetEnvCacheForTests();
});

const signOut = (body: unknown = { refreshToken: TOKEN }) =>
  app.request("/v1/account/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const rpcCalls = () => calls.filter((c) => c.path.startsWith("/rest/v1/rpc/"));

describe("POST /v1/account/sign-out", () => {
  it("jeton valide : rafraîchit, ferme CETTE session seulement, 204", async () => {
    const res = await signOut();
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(calls.map((c) => c.path)).toEqual(["/auth/v1/token?grant_type=refresh_token", "/auth/v1/logout?scope=local"]);
    expect(calls[1]!.authorization).toBe("Bearer test-access-token");
  });

  it.each([
    ["session_not_found", 400],
    ["session_not_found", 403],
    ["refresh_token_not_found", 400],
  ])("%s (%i) : plus rien à fermer, 204 sans appeler la fonction", async (code, status) => {
    replies.token = gotrueError(status, code);
    expect((await signOut()).status).toBe(204);
    expect(rpcCalls()).toEqual([]);
  });

  describe.each(["refresh_token_already_used", "session_expired"])("%s", (code) => {
    beforeEach(() => void (replies.token = gotrueError(400, code)));

    it.each([true, false])("ferme la session par la fonction, 204 quand elle répond %s", async (found) => {
      replies.rpc = json(200, found);
      expect((await signOut()).status).toBe(204);
      expect(rpcCalls()).toEqual([expect.objectContaining({ body: JSON.stringify({ p_token: TOKEN }), authorization: "Bearer test-service-key" })]);
    });

    it("fonction en échec : 503, jamais 204", async () => {
      replies.rpc = json(500, { code: "XX000", message: `échec simulé avec ${TOKEN}`, details: TOKEN, hint: null });
      const res = await signOut();
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(JSON.parse(text).error.code).toBe("SIGN_OUT_UNAVAILABLE");
      expect(text + logs.join("\n")).not.toContain(TOKEN);
      expect(logs.join("\n")).toContain("XX000");
    });
  });

  it.each<[string, () => void]>([
    ["GoTrue en 500", () => (replies.token = json(500, { msg: "panne" }))],
    ["GoTrue injoignable", () => (replies.token = () => { throw new TypeError("fetch failed"); })],
    ["code inattendu", () => (replies.token = gotrueError(400, "unexpected_failure"))],
    ["fermeture refusée après rafraîchissement", () => (replies.logout = json(500, { msg: "panne" }))],
  ])("%s : 503, rien n'est présumé fermé", async (_name, arrange) => {
    arrange();
    // supabase-js réessaie le rafraîchissement pendant ~30 s sur une panne réseau ou un 5xx.
    vi.useFakeTimers();
    const pending = signOut();
    await vi.advanceTimersByTimeAsync(40_000);
    const res = await pending;
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("SIGN_OUT_UNAVAILABLE");
    expect(rpcCalls()).toEqual([]);
    expect(logs.join("\n")).not.toContain(TOKEN);
  });

  it("jeton mal formé (jamais émis par GoTrue) : 400, inutile de réessayer", async () => {
    replies.token = gotrueError(400, "validation_failed");
    const res = await signOut();
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("INVALID_REFRESH_TOKEN");
    expect(rpcCalls()).toEqual([]);
  });

  it("limite de débit de GoTrue : 429", async () => {
    replies.token = gotrueError(429, "over_request_rate_limit");
    const res = await signOut();
    expect(res.status).toBe(429);
    expect((await res.json()).error.code).toBe("RATE_LIMITED");
  });

  it("plus de 60 appels par minute et par IP : 429 avec Retry-After", async () => {
    for (let i = 0; i < 60; i += 1) await signOut();
    const res = await signOut();
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it.each([{}, { refreshToken: "" }, { refreshToken: TOKEN, autre: 1 }, `{"refreshToken": "${TOKEN}"`])("corps invalide : 400 sans appel à Supabase, jeton absent de la réponse (%#)", async (body) => {
    const res = await signOut(body);
    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
    expect((await res.text()) + logs.join("\n")).not.toContain(TOKEN);
  });
});
