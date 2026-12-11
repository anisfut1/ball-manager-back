import { Hono, type Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { generateSessionSecret, sha256Hex } from "../device-auth/secrets.js";
import { licenciePhotoPath, resetSignedPhotoCache, storedPhotoPath } from "../../storage/licencie-photos.js";

/** Accès aux photos des licenciés : qui reçoit une URL signée. Données fictives. */
let state: FakeClubSupabaseState;
const logs: string[] = [];

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async (token: string) => ({ id: token.replace(/^jwt-/, ""), email: "x@example.test" })) };
});

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { photoSigner, signedPhotosNoStore } = await import("./photos.js");

const CLUB = "aaaaaaaa-0000-0000-0000-000000000000";
const OTHER_CLUB = "bbbbbbbb-0000-0000-0000-000000000000";
const TEAM_A = "team-a";
const TEAM_B = "team-b";
const TZ = "Europe/Paris";

const publicUrl = (id: string, club = CLUB) => `https://x.supabase.co/storage/v1/object/public/licencie-photos/${club}/${id}/p.webp`;

function lic(id: string, extra: Partial<FakeLicencieRow> = {}): FakeLicencieRow {
  return { id, club_id: CLUB, first_name: id, last_name: "NOM", license_number: null, birth_date: "2014-01-01", email: null, phone: null, photo_url: publicUrl(id), active: true, team_id: TEAM_A, ...extra };
}

const link = (userId: string, licencieId: string, source = "personal_link", status = "active") =>
  state.accountLinks.push({ id: `l-${userId}-${licencieId}`, club_id: CLUB, user_id: userId, licencie_id: licencieId, status, source });

const member = (userId: string, role?: string, scope: string | null = null, licencieId: string | null = null) => {
  state.memberships.push({ id: `m-${userId}`, club_id: CLUB, user_id: userId, status: "active", licencie_id: licencieId });
  if (role) state.roles.push({ membership_id: `m-${userId}`, role, scope_team_id: scope });
};

const TOKEN = "jeton-test-a";
const DEVICE_SECRET = generateSessionSecret();

const app = new Hono();
app.use("*", signedPhotosNoStore);
app.get("/sign", async (c: Context) => c.json(Object.fromEntries(await photoSigner(c, CLUB, TZ)((c.req.query("ids") ?? "").split(",")))));
app.get("/none", (c) => c.json({ ok: true }));

async function sign(ids: string[], headers: Record<string, string> = {}) {
  const res = await app.request(`/sign?ids=${ids.join(",")}`, { headers });
  expect(res.status).toBe(200);
  return { res, urls: (await res.json()) as Record<string, string> };
}
const seenBy = async (headers: Record<string, string>, ids: string[]) => Object.keys((await sign(ids, headers)).urls).sort();
const as = (user: string) => ({ authorization: `Bearer jwt-${user}` });

const ALL = ["adult", "minor-a", "minor-b", "unknown-age", "minor-solo"];

beforeEach(() => {
  resetSignedPhotoCache();
  logs.length = 0;
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" ")));
  state = makeFakeClubSupabaseState({
    licencies: [
      lic("adult", { birth_date: "1990-01-01", team_id: TEAM_B }),
      lic("minor-a"),
      lic("minor-b", { team_id: TEAM_B }),
      lic("unknown-age", { birth_date: null }),
      lic("minor-solo", { team_id: null }),
      lic("parent-sheet", { birth_date: "1980-01-01", team_id: null, photo_url: null }),
    ],
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("qui reçoit une photo", () => {
  it("anonyme : rien, et aucune signature demandée", async () => {
    expect(await seenBy({}, ALL)).toEqual([]);
    expect(state.storageSignCalls).toEqual([]);
  });

  it("compte avec un seul lien `request` (actif hérité ou en attente) : rien", async () => {
    link("faible", "minor-a", "request");
    link("attente", "minor-a", "request", "pending");
    expect(await seenBy(as("faible"), ALL)).toEqual([]);
    expect(await seenBy(as("attente"), ALL)).toEqual([]);
  });

  it("membre du club sans équipe : les majeurs seulement", async () => {
    member("membre");
    expect(await seenBy(as("membre"), ALL)).toEqual(["adult"]);
  });

  it("compte lié (preuve forte) : majeurs et son équipe, âge inconnu compris", async () => {
    link("parent", "minor-a");
    expect(await seenBy(as("parent"), ALL)).toEqual(["adult", "minor-a", "unknown-age"]);
  });

  it("parent de deux enfants dans deux équipes : les deux équipes", async () => {
    link("parent", "minor-a");
    link("parent", "minor-b");
    expect(await seenBy(as("parent"), ALL)).toEqual(["adult", "minor-a", "minor-b", "unknown-age"]);
  });

  it("compte lié à un mineur sans équipe : sa fiche, et aucun autre mineur", async () => {
    link("parent", "minor-solo");
    expect(await seenBy(as("parent"), ALL)).toEqual(["adult", "minor-solo"]);
  });

  it("fiche liée inactive : elle reste visible, son équipe ne compte plus", async () => {
    state.licencies = state.licencies.map((l) => (l.id === "minor-a" ? { ...l, active: false } : l));
    link("parent", "minor-a");
    expect(await seenBy(as("parent"), ALL)).toEqual(["adult", "minor-a"]);
  });

  it("coach d'adhésion avec équipe : cette équipe ; sans équipe précisée : toutes les équipes", async () => {
    member("coach-b", "coach", TEAM_B);
    member("coach-all", "coach");
    expect(await seenBy(as("coach-b"), ALL)).toEqual(["adult", "minor-b"]);
    // Un mineur sans équipe n'est dans l'équipe d'aucun coach.
    expect(await seenBy(as("coach-all"), ALL)).toEqual(["adult", "minor-a", "minor-b", "unknown-age"]);
  });

  it("fiche `public_coach` : ses équipes cochées seulement", async () => {
    state.licencies = state.licencies.map((l) => (l.id === "parent-sheet" ? { ...l, public_coach: true, coached_team_ids: [TEAM_B] } : l));
    link("coach", "parent-sheet");
    expect(await seenBy(as("coach"), ALL)).toEqual(["adult", "minor-b"]);
  });

  it("admin (adhésion, fiche `public_admin`, ou fiche rattachée à un compte admin) : tout", async () => {
    member("admin", "club_admin");
    expect(await seenBy(as("admin"), ALL)).toEqual([...ALL].sort());
    state.licencies = state.licencies.map((l) => (l.id === "parent-sheet" ? { ...l, public_admin: true } : l));
    link("drapeau", "parent-sheet");
    expect(await seenBy(as("drapeau"), ALL)).toEqual([...ALL].sort());
  });

  it("fiche rattachée à un compte club_admin : tout, aussi par lien personnel", async () => {
    member("titulaire", "club_admin", null, "parent-sheet");
    state.publicTokens.push({ id: "t1", club_id: CLUB, licencie_id: "parent-sheet", token_hash: hashPublicToken(TOKEN), revoked_at: null } as never);
    expect(await seenBy({ "x-personal-link-token": TOKEN }, ALL)).toEqual([...ALL].sort());
  });

  it.each(["correspondant_club", "responsable_tables", "parent", "joueur"])("rôle %s sans fiche : majeurs seulement", async (role) => {
    member("u", role);
    expect(await seenBy(as("u"), ALL)).toEqual(["adult"]);
  });

  it("lien personnel : son équipe ; jeton inconnu : rien", async () => {
    state.publicTokens.push({ id: "t1", club_id: CLUB, licencie_id: "minor-a", token_hash: hashPublicToken(TOKEN), revoked_at: null } as never);
    expect(await seenBy({ "x-personal-link-token": TOKEN }, ALL)).toEqual(["adult", "minor-a", "unknown-age"]);
    expect(await seenBy({ "x-personal-link-token": "inconnu" }, ALL)).toEqual([]);
  });

  it("session d'appareil : les équipes de toutes les personnes de la session", async () => {
    state.publicTokens.push({ id: "t-dev", club_id: CLUB, licencie_id: "minor-b", token_hash: hashPublicToken("jeton-appareil"), revoked_at: null } as never);
    state.deviceSessions.push({ id: "s1", club_id: CLUB, secret_hash: sha256Hex(DEVICE_SECRET), platform: "ios", revoked_at: null, last_used_at: new Date().toISOString(), expires_at: "2099-01-01T00:00:00.000Z" });
    state.deviceSessionGrants.push({ id: "g1", session_id: "s1", club_id: CLUB, licencie_id: "minor-b", token_id: "t-dev" });
    expect(await seenBy({ authorization: `Bearer ${DEVICE_SECRET}` }, ALL)).toEqual(["adult", "minor-b"]);
  });

  it("majorité calculée au jour du fuseau du club", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 31 mai 22 h 30 UTC = 1er juin à Paris : les 18 ans sont atteints.
    vi.setSystemTime(new Date("2026-05-31T22:30:00.000Z"));
    state.licencies.push(lic("birthday", { birth_date: "2008-06-01", team_id: null }));
    member("membre");
    expect(await seenBy(as("membre"), ["birthday"])).toEqual(["birthday"]);
  });
});

describe("chemin signé", () => {
  beforeEach(() => void member("admin", "club_admin"));

  it("accepte l'URL publique et le chemin seul", async () => {
    state.licencies = [lic("a"), lic("b", { photo_url: `${CLUB}/b/p.webp` })];
    const { urls } = await sign(["a", "b"], as("admin"));
    expect(urls.a).toContain(`/object/sign/licencie-photos/${CLUB}/a/p.webp?token=`);
    expect(urls.b).toContain(`/object/sign/licencie-photos/${CLUB}/b/p.webp?token=`);
  });

  it.each([
    ["une autre fiche", `${CLUB}/autre/p.webp`],
    ["un autre club", `${OTHER_CLUB}/a/p.webp`],
    ["une URL publique d'une autre fiche", publicUrl("autre")],
    ["une URL externe", "https://example.test/photo.webp"],
    ["un chemin avec ..", `${CLUB}/a/../autre/p.webp`],
    ["un chemin avec .. encodé", `${CLUB}/a/%2e%2e/p.webp`],
    ["un dossier sans fichier", `${CLUB}/a/`],
    ["un encodage invalide", `${CLUB}/a/%E0%A4%A.webp`],
  ])("%s : rien", async (_label, stored) => {
    state.licencies = [lic("a", { photo_url: stored })];
    expect((await sign(["a"], as("admin"))).urls).toEqual({});
    expect(state.storageSignCalls).toEqual([]);
  });

  it("fiche d'un autre club : rien", async () => {
    state.licencies = [lic("a", { club_id: OTHER_CLUB, photo_url: publicUrl("a", OTHER_CLUB) })];
    expect((await sign(["a"], as("admin"))).urls).toEqual({});
  });

  it("storedPhotoPath (suppression) gère les deux formes, jamais un autre club", () => {
    expect(storedPhotoPath(`${CLUB}/a/p.webp`, CLUB)).toBe(`${CLUB}/a/p.webp`);
    expect(storedPhotoPath(publicUrl("a"), CLUB)).toBe(`${CLUB}/a/p.webp`);
    expect(storedPhotoPath(`${OTHER_CLUB}/a/p.webp`, CLUB)).toBeNull();
    expect(licenciePhotoPath(publicUrl("a"), CLUB, "a")).toBe(`${CLUB}/a/p.webp`);
  });
});

describe("signature", () => {
  beforeEach(() => void member("admin", "club_admin"));

  it("un seul lot, valable une heure", async () => {
    await sign(["adult", "minor-a", "minor-b"], as("admin"));
    expect(state.storageSignCalls).toEqual([{ bucket: "licencie-photos", expiresIn: 3600, paths: ["adult", "minor-a", "minor-b"].map((id) => `${CLUB}/${id}/p.webp`) }]);
  });

  it("réutilise l'URL tant qu'il reste plus de 30 min, puis re-signe", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T08:00:00.000Z"));
    const first = (await sign(["minor-a"], as("admin"))).urls["minor-a"];
    vi.setSystemTime(new Date("2026-12-11T08:29:59.000Z"));
    expect((await sign(["minor-a"], as("admin"))).urls["minor-a"]).toBe(first);
    expect(state.storageSignCalls).toHaveLength(1);
    vi.setSystemTime(new Date("2026-12-11T08:30:00.000Z"));
    expect((await sign(["minor-a"], as("admin"))).urls["minor-a"]).not.toBe(first);
    expect(state.storageSignCalls).toHaveLength(2);
  });

  it("la mémoire ne contourne jamais les droits", async () => {
    await sign(["minor-a"], as("admin"));
    expect((await sign(["minor-a"])).urls).toEqual({});
  });

  it("échec global : 200 sans photo, jamais l'URL publique", async () => {
    state.storageSignError = "indisponible";
    const { res, urls } = await sign(["minor-a"], as("admin"));
    expect(urls).toEqual({});
    expect(res.headers.get("cache-control")).toBeNull();
  });

  it("échec d'un seul chemin : les autres passent", async () => {
    state.storageSignFailedPaths = [`${CLUB}/minor-a/p.webp`];
    expect(Object.keys((await sign(["minor-a", "minor-b"], as("admin"))).urls)).toEqual(["minor-b"]);
  });

  it("aucune URL signée, aucun jeton ni chemin dans les journaux, même en échec", async () => {
    await sign(["minor-a"], as("admin"));
    state.storageSignError = `refus ${CLUB}/minor-b/p.webp token=sig-secret`;
    await sign(["minor-b"], as("admin"));
    const raw = logs.join("\n");
    expect(raw).toContain("Signature de photos");
    for (const leak of ["object/sign", "token=", "sig-", "p.webp"]) expect(raw).not.toContain(leak);
  });
});

describe("en-tête de cache", () => {
  beforeEach(() => void member("admin", "club_admin"));

  it("posé dès qu'une URL signée sort", async () => {
    expect((await sign(["minor-a"], as("admin"))).res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("absent d'une réponse sans photo", async () => {
    expect((await sign(["parent-sheet"], as("admin"))).res.headers.get("cache-control")).toBeNull();
    expect((await app.request("/none", { headers: as("admin") })).headers.get("cache-control")).toBeNull();
  });
});
