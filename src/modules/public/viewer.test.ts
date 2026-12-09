import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { createDeviceSession } from "../device-auth/service.js";
import type { RequestLike } from "./credential.js";

/** Prédicat « visiteur du club » : jamais d'exception, anonyme au moindre doute. Données fictives. */
let state: FakeClubSupabaseState;
const users: Record<string, string> = { famille: "f@example.test", faible: "w@example.test", admin: "a@example.test", autre: "o@example.test", sansrien: "n@example.test" };

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return {
    ...actual,
    verifyAccessToken: vi.fn(async (token: string) => {
      const id = token.replace(/^jwt-/, "");
      if (!users[id]) throw new Error("jeton invalide");
      return { id, email: users[id], emailConfirmed: true };
    }),
  };
});

const { isClubViewer } = await import("./viewer.js");

const CLUB = "aaaaaaaa-0000-0000-0000-000000000000";
const OTHER_CLUB = "bbbbbbbb-0000-0000-0000-000000000000";
const LIC = "44444444-4444-4444-8444-000000000001";
const TOKEN = "personal-token-0123456789";

const req = (headers: Record<string, string> = {}): RequestLike => ({ header: (n) => headers[n.toLowerCase()], query: () => undefined });
const db = () => buildFakeClubSupabase(state);
const link = (userId: string, clubId: string, source: string, status = "active") => state.accountLinks.push({ id: `l-${userId}-${clubId}-${source}`, club_id: clubId, user_id: userId, licencie_id: LIC, status, source });

beforeEach(() => {
  const lic = { id: LIC, club_id: CLUB, first_name: "Léa", last_name: "Martin", license_number: null, birth_date: "1985-01-01", email: null, phone: null, photo_url: null, active: true, team_id: null };
  state = makeFakeClubSupabaseState({ clubs: [], teams: [], licencies: [lic as never], memberships: [], roles: [], authUsers: [] });
  state.publicTokens.push({ id: "tok-1", club_id: CLUB, licencie_id: LIC, token_hash: hashPublicToken(TOKEN), email: null, revoked_at: null } as never);
  state.publicTokens.push({ id: "tok-b", club_id: OTHER_CLUB, licencie_id: LIC, token_hash: hashPublicToken("token-other-club-000"), email: null, revoked_at: null } as never);
});

describe("isClubViewer", () => {
  it("anonyme : faux", async () => {
    expect(await isClubViewer(req(), db(), CLUB)).toBe(false);
  });

  it("JWT invalide : faux, sans exception", async () => {
    expect(await isClubViewer(req({ authorization: "Bearer jwt-inconnu" }), db(), CLUB)).toBe(false);
  });

  it("JWT valide mais sans lien ni adhésion : faux", async () => {
    expect(await isClubViewer(req({ authorization: "Bearer jwt-sansrien" }), db(), CLUB)).toBe(false);
  });

  it("compte avec lien fort actif : vrai", async () => {
    link("famille", CLUB, "personal_link");
    expect(await isClubViewer(req({ authorization: "Bearer jwt-famille" }), db(), CLUB)).toBe(true);
  });

  it("compte avec lien sans preuve (request) : faux (non confirmé par le club)", async () => {
    link("faible", CLUB, "request");
    expect(await isClubViewer(req({ authorization: "Bearer jwt-faible" }), db(), CLUB)).toBe(false);
  });

  it("lien sans preuve en attente ou refusé : faux", async () => {
    link("faible", CLUB, "personal_link", "pending");
    expect(await isClubViewer(req({ authorization: "Bearer jwt-faible" }), db(), CLUB)).toBe(false);
  });

  it("lien fort d'un AUTRE club : faux", async () => {
    link("autre", OTHER_CLUB, "personal_link");
    expect(await isClubViewer(req({ authorization: "Bearer jwt-autre" }), db(), CLUB)).toBe(false);
  });

  it("admin : adhésion active du club, sans lien : vrai", async () => {
    state.memberships.push({ id: "m1", club_id: CLUB, user_id: "admin", status: "active" });
    expect(await isClubViewer(req({ authorization: "Bearer jwt-admin" }), db(), CLUB)).toBe(true);
  });

  it("adhésion suspendue ou d'un autre club : faux", async () => {
    state.memberships.push({ id: "m1", club_id: CLUB, user_id: "admin", status: "suspended" });
    state.memberships.push({ id: "m2", club_id: OTHER_CLUB, user_id: "autre", status: "active" });
    expect(await isClubViewer(req({ authorization: "Bearer jwt-admin" }), db(), CLUB)).toBe(false);
    expect(await isClubViewer(req({ authorization: "Bearer jwt-autre" }), db(), CLUB)).toBe(false);
  });

  it("session d'appareil valide : vrai", async () => {
    const { secret } = await createDeviceSession(db(), CLUB, [{ tokenId: "tok-1", licencieId: LIC }], { platform: "ios" });
    expect(secret.startsWith("bmd_")).toBe(true);
    expect(await isClubViewer(req({ authorization: `Bearer ${secret}` }), db(), CLUB)).toBe(true);
  });

  it("session d'appareil d'un autre club : faux", async () => {
    const { secret } = await createDeviceSession(db(), OTHER_CLUB, [{ tokenId: "tok-b", licencieId: LIC }], { platform: "ios" });
    expect(await isClubViewer(req({ authorization: `Bearer ${secret}` }), db(), CLUB)).toBe(false);
  });

  it("session d'appareil inconnue : faux, sans exception", async () => {
    expect(await isClubViewer(req({ authorization: "Bearer bmd_inconnu0123456789" }), db(), CLUB)).toBe(false);
  });

  it("lien personnel valide : vrai", async () => {
    expect(await isClubViewer(req({ "x-personal-link-token": TOKEN }), db(), CLUB)).toBe(true);
  });

  it("lien personnel inconnu, révoqué ou d'un autre club : faux", async () => {
    expect(await isClubViewer(req({ "x-personal-link-token": "test-unknown-token" }), db(), CLUB)).toBe(false);
    expect(await isClubViewer(req({ "x-personal-link-token": "token-other-club-000" }), db(), CLUB)).toBe(false);
    state.publicTokens[0]!.revoked_at = "2026-01-01T00:00:00Z" as never;
    expect(await isClubViewer(req({ "x-personal-link-token": TOKEN }), db(), CLUB)).toBe(false);
  });

  it("X-BM-As seul : faux (ne prouve rien)", async () => {
    expect(await isClubViewer(req({ "x-bm-as": LIC }), db(), CLUB)).toBe(false);
  });
});
