import { beforeEach, describe, expect, it, vi } from "vitest";

/** `session_id` du JWT : lu seulement une fois le jeton validé par Supabase Auth. Jetons factices. */
const getUser = vi.fn();

vi.mock("../db/client.js", () => ({
  createAnonSupabaseClient: () => ({ auth: { getUser } }),
}));

const { verifyAccessToken } = await import("./jwt.js");

const SESSION = "dddddddd-0000-4000-8000-000000000001";
const jwtWith = (payload: unknown) => `fake-header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fake-signature`;

beforeEach(() => {
  getUser.mockReset();
  getUser.mockResolvedValue({ data: { user: { id: "u1", email: "fake@example.test", email_confirmed_at: "2026-01-01T00:00:00Z" } }, error: null });
});

describe("session_id du jeton d'accès", () => {
  it("présent : rendu avec le compte", async () => {
    expect((await verifyAccessToken(jwtWith({ session_id: SESSION }))).sessionId).toBe(SESSION);
  });

  it.each([
    ["absent", jwtWith({ sub: "u1" })],
    ["pas un uuid", jwtWith({ session_id: "fake-session" })],
    ["pas une chaîne", jwtWith({ session_id: 12 })],
    ["charge nulle", jwtWith(null)],
    ["charge illisible", "fake-header.pas-du-json.fake-signature"],
    ["jeton sans charge", "test-token"],
  ])("%s : null, sans erreur", async (_cas, token) => {
    const user = await verifyAccessToken(token);
    expect(user.id).toBe("u1");
    expect(user.sessionId).toBeNull();
  });

  it("jeton refusé par Supabase Auth : 401, quel que soit son contenu", async () => {
    getUser.mockResolvedValue({ data: { user: null }, error: new Error("refusé") });
    await expect(verifyAccessToken(jwtWith({ session_id: SESSION }))).rejects.toMatchObject({ status: 401 });
  });
});
