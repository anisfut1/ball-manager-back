import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { hashPublicToken } from "../public-tables/token.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import { resetEnvCacheForTests } from "../../config/env.js";

/**
 * Comptes de l'espace licencié (docs/ACCOUNTS.md) : rattachements, droits,
 * invitations, administration, suppression, notifications. Données fictives.
 */
let state: FakeClubSupabaseState;
/** Compte « connecté » : le JWT `jwt-<id>` désigne l'utilisateur `<id>`. */
const users: Record<string, { email: string; emailConfirmed: boolean }> = {};

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return {
    ...actual,
    verifyAccessToken: vi.fn(async (token: string) => {
      const id = token.replace(/^jwt-/, "");
      const user = users[id];
      if (!user) throw new Error("jeton invalide");
      return { id, email: user.email, emailConfirmed: user.emailConfirmed };
    }),
  };
});

vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");
const { licencieFromRequest } = await import("../public/credential.js");
const { pushTargets } = await import("../push/service.js");

const CLUB_A = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", name: "Club B", ffbb_club_id: "B1" };
const LINA = "44444444-4444-4444-8444-000000000001";
const HUGO = "44444444-4444-4444-8444-000000000002";
const OTHER_CLUB_KID = "44444444-4444-4444-8444-000000000009";
const M_ADMIN = "55555555-5555-4555-8555-00000000000a";

function lic(id: string, firstName: string, clubId = CLUB_A.id, email: string | null = null): FakeLicencieRow {
  return { id, club_id: clubId, first_name: firstName, last_name: "MARTIN", license_number: null, birth_date: "2012-01-01", email, phone: null, photo_url: null, active: true, team_id: null } as FakeLicencieRow;
}

const call = (path: string, init: { method?: string; body?: unknown; as?: string; headers?: Record<string, string> } = {}) =>
  app.request(path, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...(init.as ? { authorization: `Bearer jwt-${init.as}` } : {}), ...(init.headers ?? {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const account = (path: string, init: Parameters<typeof call>[1] = {}) => call(`/v1/public/clubs/club-a/account${path}`, init);
const json = async <T>(res: Response) => (await res.json()) as T;

function req(headers: Record<string, string>) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { header: (name: string) => lower[name.toLowerCase()], query: () => undefined };
}

beforeEach(() => {
  resetRateLimits();
  for (const key of Object.keys(users)) delete users[key];
  users.mere = { email: "mere@example.test", emailConfirmed: true };
  users.pere = { email: "pere@example.test", emailConfirmed: true };
  users.inconnu = { email: "inconnu@example.test", emailConfirmed: false };
  users.admin = { email: "admin@example.test", emailConfirmed: true };
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    licencies: [lic(LINA, "Lina", CLUB_A.id, "Mere@Example.test"), lic(HUGO, "Hugo"), lic(OTHER_CLUB_KID, "Zoé", CLUB_B.id)],
    memberships: [{ id: M_ADMIN, club_id: CLUB_A.id, user_id: "admin", status: "active" }],
    roles: [{ membership_id: M_ADMIN, role: "club_admin", scope_team_id: null }],
    authUsers: Object.entries(users).map(([id, u]) => ({ id, email: u.email })),
  });
});

describe("rattachement d'un licencié au compte", () => {
  it("adresse vérifiée déjà connue sur la fiche : actif tout de suite", async () => {
    const res = await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    expect(res.status).toBe(201);
    const body = await json<{ status: string; account: { people: { licencieId: string; status: string }[] } }>(res);
    expect(body.status).toBe("active");
    expect(body.account.people).toEqual([expect.objectContaining({ licencieId: LINA, firstName: "Lina", status: "active" })]);
  });

  it("adresse inconnue de la fiche : en attente de validation du club, aucun accès", async () => {
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA } });
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "pending", source: "request" }));
    await expect(licencieFromRequest(req({ authorization: "Bearer jwt-pere" }), buildFakeClubSupabase(state), CLUB_A.id)).rejects.toMatchObject({ status: 403 });
  });

  it("adresse connue mais PAS vérifiée : pas une preuve, en attente", async () => {
    users.inconnu = { email: "mere@example.test", emailConfirmed: false };
    const res = await account("/links", { method: "POST", as: "inconnu", body: { licencieId: LINA } });
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    expect(state.accountLinks[0]!.source).toBe("request");
  });

  it("lien personnel valide du même licencié : actif ; celui d'un autre : refusé", async () => {
    state.publicTokens.push({ id: "tok-hugo", club_id: CLUB_A.id, licencie_id: HUGO, token_hash: hashPublicToken("hugo-token-123456"), email: null, revoked_at: null } as never);
    const ok = await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO, personalLinkToken: "hugo-token-123456" } });
    expect((await json<{ status: string }>(ok)).status).toBe("active");
    const ko = await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA, personalLinkToken: "hugo-token-123456" } });
    expect(ko.status).toBe(403);
  });

  it("licencié d'un autre club : introuvable", async () => {
    const res = await account("/links", { method: "POST", as: "mere", body: { licencieId: OTHER_CLUB_KID } });
    expect(res.status).toBe(404);
  });

  it("sans compte : 401 ; jeton invalide : 401", async () => {
    expect((await account("/links", { method: "POST", body: { licencieId: LINA } })).status).toBe(401);
    expect((await account("", { as: "fantome" })).status).toBe(401);
  });

  it("une nouvelle demande ne fait jamais redescendre un lien actif", async () => {
    await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    users.mere.emailConfirmed = false;
    const again = await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    expect((await json<{ status: string }>(again)).status).toBe("active");
  });
});

const STAFF_ADMIN = "44444444-4444-4444-8444-0000000000a1";
const STAFF_COACH = "44444444-4444-4444-8444-0000000000a2";
const STAFF_COORD = "44444444-4444-4444-8444-0000000000a3";
const STAFF_MEMBER = "44444444-4444-4444-8444-0000000000a4";
const STAFF_TABLES = "44444444-4444-4444-8444-0000000000a5";
const NOT_STAFF_PLAYER = "44444444-4444-4444-8444-0000000000a6";
const NOT_STAFF_INACTIVE = "44444444-4444-4444-8444-0000000000a7";

/** Fiches staff et non staff fictives : drapeaux `public_*` et adhésions liées à une fiche. */
function seedStaff() {
  state.licencies.push(
    { ...lic(STAFF_ADMIN, "Admin"), public_admin: true } as FakeLicencieRow,
    { ...lic(STAFF_COACH, "Coach"), public_coach: true } as FakeLicencieRow,
    { ...lic(STAFF_COORD, "Coord"), public_coordinator: true } as FakeLicencieRow,
    lic(STAFF_MEMBER, "Membre"),
    lic(STAFF_TABLES, "Tables"),
    lic(NOT_STAFF_PLAYER, "Joueur"),
    lic(NOT_STAFF_INACTIVE, "Inactif"),
  );
  const membership = (id: string, licencieId: string, role: string, status = "active") => {
    state.memberships.push({ id, club_id: CLUB_A.id, user_id: `u-${id}`, status, licencie_id: licencieId } as never);
    state.roles.push({ membership_id: id, role, scope_team_id: null } as never);
  };
  membership("m-staff-member", STAFF_MEMBER, "club_admin");
  membership("m-staff-tables", STAFF_TABLES, "responsable_tables");
  membership("m-player", NOT_STAFF_PLAYER, "joueur");
  membership("m-inactive", NOT_STAFF_INACTIVE, "coach", "inactive");
}

describe("rattachement sans preuve vers une fiche staff (hotfix)", () => {
  beforeEach(seedStaff);

  it.each([
    ["drapeau public_admin", STAFF_ADMIN],
    ["drapeau public_coach", STAFF_COACH],
    ["drapeau public_coordinator", STAFF_COORD],
    ["adhésion active club_admin", STAFF_MEMBER],
    ["adhésion active responsable_tables", STAFF_TABLES],
  ])("%s : en attente (plus de 403 à la création), source request", async (_label, licencieId) => {
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId } });
    expect(res.status).toBe(201);
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    expect(state.accountLinks).toEqual([expect.objectContaining({ licencie_id: licencieId, status: "pending", source: "request" })]);
  });

  it.each([
    ["fiche ordinaire", HUGO],
    ["adhésion joueur", NOT_STAFF_PLAYER],
    ["adhésion coach inactive", NOT_STAFF_INACTIVE],
  ])("%s : 201 en attente, comme toute fiche sans preuve", async (_label, licencieId) => {
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId } });
    expect(res.status).toBe(201);
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ licencie_id: licencieId, source: "request" }));
  });

  it("sentinelle : adresse vérifiée connue de la fiche staff → actif en email_match", async () => {
    state.licencies.find((l) => l.id === STAFF_ADMIN)!.email = "Mere@Example.test";
    const res = await account("/links", { method: "POST", as: "mere", body: { licencieId: STAFF_ADMIN } });
    expect(res.status).toBe(201);
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "active", source: "email_match" }));
  });

  it("sentinelle : lien personnel de la fiche staff → actif en personal_link", async () => {
    state.publicTokens.push({ id: "tok-admin", club_id: CLUB_A.id, licencie_id: STAFF_ADMIN, token_hash: hashPublicToken("admin-token-123456"), email: null, revoked_at: null } as never);
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN, personalLinkToken: "admin-token-123456" } });
    expect(res.status).toBe(201);
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "active", source: "personal_link" }));
  });

  it("un lien retiré par le club garde son code LINK_REMOVED_BY_CLUB", async () => {
    state.accountLinks.push({ id: "l-refused", club_id: CLUB_A.id, user_id: "pere", licencie_id: STAFF_ADMIN, status: "refused", source: "request" });
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("LINK_REMOVED_BY_CLUB");
  });

  it("une demande en attente ne peut pas devenir active sans preuve sur une fiche staff", async () => {
    state.accountLinks.push({ id: "l-pending", club_id: CLUB_A.id, user_id: "pere", licencie_id: STAFF_ADMIN, status: "pending", source: "request" });
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    expect(state.accountLinks[0]!.status).toBe("pending");
  });
});

describe("rattachement sans preuve : mis en attente de validation du club", () => {
  beforeEach(seedStaff);
  const asPere = () => licencieFromRequest(req({ authorization: "Bearer jwt-pere" }), buildFakeClubSupabase(state), CLUB_A.id);

  it.each([
    ["fiche non staff", HUGO],
    ["fiche staff (plus de 403)", STAFF_ADMIN],
  ])("%s : 201, lien pending en source request, aucun accès", async (_label, licencieId) => {
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId } });
    expect(res.status).toBe(201);
    const body = await json<{ status: string; account: { people: { licencieId: string; status: string }[] } }>(res);
    expect(body.status).toBe("pending");
    expect(body.account.people).toEqual([expect.objectContaining({ licencieId, status: "pending" })]);
    expect(state.accountLinks).toEqual([expect.objectContaining({ licencie_id: licencieId, status: "pending", source: "request", decided_at: null })]);
    await expect(asPere()).rejects.toMatchObject({ status: 403 });
    expect((await call("/v1/public/clubs/club-a/me", { as: "pere" })).status).toBe(403);
  });

  it("une demande répétée reste pending (une seule ligne)", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    const again = await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    expect((await json<{ status: string }>(again)).status).toBe("pending");
    expect(state.accountLinks).toHaveLength(1);
  });

  it.each([
    ["email_match", HUGO, "pere"],
    ["email_match", STAFF_ADMIN, "pere"],
  ])("sentinelle : adresse vérifiée connue de la fiche (%s) → actif immédiat", async (source, licencieId, as) => {
    state.licencies.find((l) => l.id === licencieId)!.email = "Pere@Example.test";
    const res = await account("/links", { method: "POST", as, body: { licencieId } });
    expect((await json<{ status: string }>(res)).status).toBe("active");
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "active", source }));
    expect((await asPere()).id).toBe(licencieId);
  });

  it("sentinelle : lien personnel → actif immédiat en personal_link", async () => {
    state.publicTokens.push({ id: "tok-hugo", club_id: CLUB_A.id, licencie_id: HUGO, token_hash: hashPublicToken("hugo-token-123456"), email: null, revoked_at: null } as never);
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO, personalLinkToken: "hugo-token-123456" } });
    expect((await json<{ status: string }>(res)).status).toBe("active");
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "active", source: "personal_link" }));
  });

  it("un lien request encore actif (d'avant la migration) n'ouvre plus aucun accès", async () => {
    state.accountLinks.push({ id: "l-prod", club_id: CLUB_A.id, user_id: "pere", licencie_id: HUGO, status: "active", source: "request" });
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    await expect(asPere()).rejects.toMatchObject({ code: "LINK_REQUIRES_CLUB_VALIDATION" });
  });

  it("une demande en attente qui reçoit une preuve forte devient active avec cette source", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    state.publicTokens.push({ id: "tok-hugo", club_id: CLUB_A.id, licencie_id: HUGO, token_hash: hashPublicToken("hugo-token-123456"), email: null, revoked_at: null } as never);
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO, personalLinkToken: "hugo-token-123456" } });
    expect(state.accountLinks).toHaveLength(1);
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "active", source: "personal_link" }));
  });
});

describe("montée de source : une preuve forte remplace le lien sans preuve (hotfix)", () => {
  beforeEach(seedStaff);
  const weakLink = (userId: string, licencieId: string) => state.accountLinks.push({ id: `l-${userId}-${licencieId}`, club_id: CLUB_A.id, user_id: userId, licencie_id: licencieId, status: "active", source: "request" });
  const me = async (as: string) => json<{ isClubAdmin: boolean; tables: { canManage: boolean } }>(await call("/v1/public/clubs/club-a/me", { as }));

  it("lien request vers une fiche staff, puis e-mail vérifié connu de la fiche : source email_match, droits rendus", async () => {
    weakLink("mere", STAFF_ADMIN);
    state.licencies.find((l) => l.id === STAFF_ADMIN)!.email = "Mere@Example.test";
    expect((await call("/v1/public/clubs/club-a/me", { as: "mere" })).status).toBe(403);
    const res = await account("/links", { method: "POST", as: "mere", body: { licencieId: STAFF_ADMIN } });
    expect(res.status).toBe(201);
    expect(state.accountLinks).toHaveLength(1);
    expect(state.accountLinks[0]).toEqual(expect.objectContaining({ status: "active", source: "email_match" }));
    expect(await me("mere")).toMatchObject({ isClubAdmin: true, tables: { canManage: true } });
  });

  it("lien request vers une fiche staff, puis lien personnel : source personal_link, droits rendus", async () => {
    weakLink("pere", STAFF_ADMIN);
    state.publicTokens.push({ id: "tok-admin", club_id: CLUB_A.id, licencie_id: STAFF_ADMIN, token_hash: hashPublicToken("admin-token-123456"), email: null, revoked_at: null } as never);
    await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN, personalLinkToken: "admin-token-123456" } });
    expect(state.accountLinks[0]!.source).toBe("personal_link");
    expect((await me("pere")).isClubAdmin).toBe(true);
  });

  it("sentinelle : un lien fort ne redescend jamais en request par une nouvelle demande", async () => {
    state.accountLinks.push({ id: "l-fort", club_id: CLUB_A.id, user_id: "pere", licencie_id: STAFF_ADMIN, status: "active", source: "personal_link" });
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect(res.status).toBe(201);
    expect(state.accountLinks[0]!.source).toBe("personal_link");
    expect((await me("pere")).isClubAdmin).toBe(true);
  });

  it("sentinelle : une nouvelle demande sans preuve laisse un lien request en request (pas de droits)", async () => {
    weakLink("pere", STAFF_ADMIN);
    await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect(state.accountLinks[0]!.source).toBe("request");
    expect((await call("/v1/public/clubs/club-a/me", { as: "pere" })).status).toBe(403);
  });

  it("sentinelle : un lien retiré (refused) garde son comportement : LINK_REMOVED_BY_CLUB", async () => {
    state.accountLinks.push({ id: "l-refused", club_id: CLUB_A.id, user_id: "pere", licencie_id: STAFF_ADMIN, status: "refused", source: "request" });
    const denied = await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect((await json<{ error: { code: string } }>(denied)).error.code).toBe("LINK_REMOVED_BY_CLUB");
    expect(state.accountLinks[0]!.status).toBe("refused");
  });
});

describe("droits : le compte agit pour ses licenciés ACTIFS seulement", () => {
  it("aucun lien : NO_LINKED_LICENCIE ; en attente : pas encore de droits", async () => {
    await expect(licencieFromRequest(req({ authorization: "Bearer jwt-pere" }), buildFakeClubSupabase(state), CLUB_A.id)).rejects.toMatchObject({ code: "NO_LINKED_LICENCIE" });
    state.accountLinks.push({ id: "l-pending", club_id: CLUB_A.id, user_id: "pere", licencie_id: LINA, status: "pending", source: "request" });
    await expect(licencieFromRequest(req({ authorization: "Bearer jwt-pere" }), buildFakeClubSupabase(state), CLUB_A.id)).rejects.toMatchObject({ status: 403 });
  });

  it("X-BM-As choisit parmi ses licenciés, jamais un autre", async () => {
    await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    const db = buildFakeClubSupabase(state);
    expect((await licencieFromRequest(req({ authorization: "Bearer jwt-mere" }), db, CLUB_A.id)).id).toBe(LINA);
    expect((await licencieFromRequest(req({ authorization: "Bearer jwt-mere", "x-bm-as": LINA }), db, CLUB_A.id)).id).toBe(LINA);
    await expect(licencieFromRequest(req({ authorization: "Bearer jwt-mere", "x-bm-as": HUGO }), db, CLUB_A.id)).rejects.toMatchObject({ code: "NOT_LINKED" });
  });

  it("le lien d'un club ne donne aucun droit dans un autre", async () => {
    await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    await expect(licencieFromRequest(req({ authorization: "Bearer jwt-mere" }), buildFakeClubSupabase(state), CLUB_B.id)).rejects.toMatchObject({ code: "NO_LINKED_LICENCIE" });
  });
});

describe("invitation d'un proche", () => {
  it("la mère invite le père : actif, usage unique", async () => {
    await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    const created = await account("/invites", { method: "POST", as: "mere", body: { licencieId: LINA } });
    expect(created.status).toBe(201);
    const invite = await json<{ code: string; url: string }>(created);
    expect(invite.url).toContain(`/public/club-a/invitation#${invite.code}`);
    expect(state.accountInvites[0]!.code_hash).not.toBe(invite.code);

    const accepted = await account("/invites/accept", { method: "POST", as: "pere", body: { code: invite.code } });
    expect(accepted.status).toBe(200);
    expect((await json<{ people: { licencieId: string; status: string }[] }>(accepted)).people).toEqual([expect.objectContaining({ licencieId: LINA, status: "active" })]);

    users.oncle = { email: "oncle@example.test", emailConfirmed: true };
    const again = await account("/invites/accept", { method: "POST", as: "oncle", body: { code: invite.code } });
    expect(again.status).toBe(400);
  });

  it("seul un compte ACTIF sur le licencié peut inviter", async () => {
    state.accountLinks.push({ id: "l-pending", club_id: CLUB_A.id, user_id: "pere", licencie_id: LINA, status: "pending", source: "request" });
    const res = await account("/invites", { method: "POST", as: "pere", body: { licencieId: LINA } });
    expect(res.status).toBe(403);
  });
});

describe("invitation depuis un rattachement vers une fiche staff (hotfix)", () => {
  beforeEach(seedStaff);
  const link = (userId: string, licencieId: string, source: string) =>
    state.accountLinks.push({ id: `l-${userId}-${licencieId}`, club_id: CLUB_A.id, user_id: userId, licencie_id: licencieId, status: "active", source });

  it("lien sans preuve (déjà en base) vers une fiche staff : invitation refusée, aucune invitation créée", async () => {
    link("pere", STAFF_ADMIN, "request");
    const res = await account("/invites", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("LINK_REQUIRES_CLUB_VALIDATION");
    expect(state.accountInvites).toHaveLength(0);
  });

  it.each(["personal_link", "email_match", "device_session", "invite", "admin"])("sentinelle : lien %s vers une fiche staff : invitation possible", async (source) => {
    link("mere", STAFF_ADMIN, source);
    const res = await account("/invites", { method: "POST", as: "mere", body: { licencieId: STAFF_ADMIN } });
    expect(res.status).toBe(201);
    expect(state.accountInvites).toHaveLength(1);
  });

  it("lien request actif vers une fiche ordinaire : invitation refusée, aucune invitation créée", async () => {
    link("pere", HUGO, "request");
    const res = await account("/invites", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    expect(res.status).toBe(403);
    expect((await json<{ error: { code: string } }>(res)).error.code).toBe("LINK_REQUIRES_CLUB_VALIDATION");
    expect(state.accountInvites).toHaveLength(0);
  });

  it.each(["personal_link", "email_match", "device_session", "invite", "admin"])("sentinelle : lien %s vers une fiche ordinaire : invitation possible", async (source) => {
    link("mere", HUGO, source);
    expect((await account("/invites", { method: "POST", as: "mere", body: { licencieId: HUGO } })).status).toBe(201);
  });
});

describe("administration : comptes rattachés", () => {
  const admin = (path: string, init: Parameters<typeof call>[1] = {}) => call(`/v1/clubs/${CLUB_A.id}/account-links${path}`, { as: "admin", ...init });
  const linkId = async () => (await json<{ links: { id: string }[] }>(await admin(""))).links[0]!.id;

  it("l'admin voit les comptes rattachés", async () => {
    state.accountLinks.push({ id: "l-pere-lina", club_id: CLUB_A.id, user_id: "pere", licencie_id: LINA, status: "active", source: "request" });
    const list = await json<{ links: { email: string; firstName: string; status: string }[] }>(await admin("?status=active"));
    expect(list.links).toEqual([expect.objectContaining({ email: "pere@example.test", firstName: "Lina", status: "active" })]);
  });

  it("retirer un rattachement coupe l'accès et bloque une nouvelle demande", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA } });
    expect((await admin(`/${await linkId()}`, { method: "DELETE" })).status).toBe(204);
    expect(state.accountLinks[0]!.status).toBe("refused");
    await expect(licencieFromRequest(req({ authorization: "Bearer jwt-pere" }), buildFakeClubSupabase(state), CLUB_A.id)).rejects.toBeTruthy();
    const again = await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA } });
    expect(again.status).toBe(403);
    // Le refus reste définitif pour une demande sans preuve : accept répond 409.
    expect((await admin(`/${state.accountLinks[0]!.id}/accept`, { method: "POST" })).status).toBe(409);
    expect(state.accountLinks[0]!.status).toBe("refused");
  });

  it("retirer le compte : liens coupés, jetons effacés, compte supprimé s'il ne suit personne ailleurs", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA } });
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    await account("/push-token", { method: "PUT", as: "pere", body: { token: "c".repeat(64), environment: "production" } });
    const res = await admin(`/${await linkId()}/remove-account`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await json<{ accountDeleted: boolean }>(res)).toEqual({ accountDeleted: true });
    expect(state.deletedAuthUsers).toEqual(["pere"]);
  });

  it("retirer le compte : il reste s'il suit quelqu'un dans un autre club", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA } });
    state.accountLinks.push({ id: "66666666-6666-4666-8666-000000000002", club_id: CLUB_B.id, user_id: "pere", licencie_id: OTHER_CLUB_KID, status: "active", source: "request" });
    const res = await admin(`/${state.accountLinks[0]!.id}/remove-account`, { method: "POST" });
    expect(await json<{ accountDeleted: boolean }>(res)).toEqual({ accountDeleted: false });
    expect(state.deletedAuthUsers).toEqual([]);
    expect(state.accountLinks.map((l) => `${l.club_id === CLUB_A.id ? "A" : "B"}:${l.status}`)).toEqual(["A:refused", "B:active"]);
  });

  it("un compte membre du club (staff) n'est jamais supprimé par cette voie", async () => {
    state.accountLinks.push({ id: "66666666-6666-4666-8666-000000000003", club_id: CLUB_A.id, user_id: "admin", licencie_id: LINA, status: "active", source: "request" });
    users.coach = { email: "coach@example.test", emailConfirmed: true };
    state.memberships.push({ id: "55555555-5555-4555-8555-00000000000b", club_id: CLUB_A.id, user_id: "coach", status: "active" } as never);
    state.accountLinks.push({ id: "66666666-6666-4666-8666-000000000004", club_id: CLUB_A.id, user_id: "coach", licencie_id: HUGO, status: "active", source: "request" });
    expect((await admin("/66666666-6666-4666-8666-000000000003/remove-account", { method: "POST" })).status).toBe(400);
    const res = await admin("/66666666-6666-4666-8666-000000000004/remove-account", { method: "POST" });
    expect(await json<{ accountDeleted: boolean }>(res)).toEqual({ accountDeleted: false });
    expect(state.deletedAuthUsers).toEqual([]);
  });

  it("refus d'une ancienne demande en attente : le compte n'a pas de droits", async () => {
    state.accountLinks.push({ id: "66666666-6666-4666-8666-000000000005", club_id: CLUB_A.id, user_id: "pere", licencie_id: LINA, status: "pending", source: "request" });
    expect((await admin("/66666666-6666-4666-8666-000000000005/refuse", { method: "POST" })).status).toBe(204);
    expect(state.accountLinks[0]!.status).toBe("refused");
  });

  it("un compte sans rôle admin n'y a pas accès", async () => {
    const res = await call(`/v1/clubs/${CLUB_A.id}/account-links`, { as: "pere" });
    expect([403, 404]).toContain(res.status);
  });

  it("un lien d'un autre club est introuvable", async () => {
    state.accountLinks.push({ id: "66666666-6666-4666-8666-000000000001", club_id: CLUB_B.id, user_id: "pere", licencie_id: OTHER_CLUB_KID, status: "active", source: "request" });
    expect((await admin("/66666666-6666-4666-8666-000000000001/remove-account", { method: "POST" })).status).toBe(404);
    expect((await admin("/66666666-6666-4666-8666-000000000001", { method: "DELETE" })).status).toBe(404);
  });
});

describe("validation et refus des rattachements par le club", () => {
  beforeEach(() => {
    seedStaff();
    for (const [id, email] of [["corr", "corr@example.test"], ["coach", "coach@example.test"], ["joueur", "joueur@example.test"], ["parent", "parent@example.test"], ["adminb", "adminb@example.test"]] as const) {
      users[id] = { email, emailConfirmed: true };
      state.authUsers.push({ id, email } as never);
    }
    const member = (clubId: string, userId: string, role: string) => {
      state.memberships.push({ id: `m-${userId}`, club_id: clubId, user_id: userId, status: "active" } as never);
      state.roles.push({ membership_id: `m-${userId}`, role, scope_team_id: null } as never);
    };
    member(CLUB_A.id, "corr", "correspondant_club");
    member(CLUB_A.id, "coach", "coach");
    member(CLUB_A.id, "joueur", "joueur");
    member(CLUB_A.id, "parent", "parent");
    member(CLUB_B.id, "adminb", "club_admin");
  });
  const admin = (path: string, init: Parameters<typeof call>[1] = {}) => call(`/v1/clubs/${CLUB_A.id}/account-links${path}`, { as: "admin", ...init });
  const pending = (id: string, licencieId: string, userId = "pere", source = "request", status = "pending") =>
    state.accountLinks.push({ id, club_id: CLUB_A.id, user_id: userId, licencie_id: licencieId, status, source, created_at: "2026-12-01T10:00:00Z" } as never);
  const row = (id: string) => state.accountLinks.find((l) => l.id === id)!;
  const code = async (res: Response) => (await json<{ error: { code: string } }>(res)).error.code;
  const access = (userId: string) => licencieFromRequest(req({ authorization: `Bearer jwt-${userId}` }), buildFakeClubSupabase(state), CLUB_A.id);

  it("club_admin valide une fiche non staff : active, source admin, le demandeur obtient l'accès", async () => {
    pending("lk1", HUGO);
    await expect(access("pere")).rejects.toBeTruthy();
    expect((await admin("/lk1/accept", { method: "POST" })).status).toBe(204);
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "active", source: "admin", decided_by: "admin" }));
    expect(row("lk1").decided_at).toBeTruthy();
    expect((await access("pere")).id).toBe(HUGO);
  });

  it("correspondant_club valide une fiche non staff", async () => {
    pending("lk1", HUGO);
    expect((await call(`/v1/clubs/${CLUB_A.id}/account-links/lk1/accept`, { method: "POST", as: "corr" })).status).toBe(204);
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "active", source: "admin", decided_by: "corr" }));
  });

  it("correspondant_club sur une fiche staff : 403 STAFF_LINK_REQUIRES_ADMIN, lien inchangé (accept et refuse)", async () => {
    pending("lk1", STAFF_ADMIN);
    for (const action of ["accept", "refuse"]) {
      const res = await call(`/v1/clubs/${CLUB_A.id}/account-links/lk1/${action}`, { method: "POST", as: "corr" });
      expect(res.status).toBe(403);
      expect(await code(res)).toBe("STAFF_LINK_REQUIRES_ADMIN");
    }
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "pending", source: "request" }));
  });

  it("club_admin valide une fiche staff : les droits staff sont accordés (source forte)", async () => {
    pending("lk1", STAFF_ADMIN);
    const me = async () => json<{ isClubAdmin: boolean }>(await call("/v1/public/clubs/club-a/me", { as: "pere" }));
    expect((await admin("/lk1/accept", { method: "POST" })).status).toBe(204);
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "active", source: "admin" }));
    expect((await me()).isClubAdmin).toBe(true);
  });

  it("refus : refused, aucun accès ; une nouvelle demande sans preuve reste refusée (LINK_REMOVED_BY_CLUB)", async () => {
    pending("lk1", HUGO);
    expect((await admin("/lk1/refuse", { method: "POST" })).status).toBe(204);
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "refused", decided_by: "admin" }));
    await expect(access("pere")).rejects.toBeTruthy();
    const again = await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    expect(again.status).toBe(403);
    expect(await code(again)).toBe("LINK_REMOVED_BY_CLUB");
  });

  it.each(["accept", "refuse"])("%s sur un lien refused : 409 LINK_NOT_PENDING, il reste refusé", async (action) => {
    pending("lk1", HUGO, "pere", "request", "refused");
    const res = await admin(`/lk1/${action}`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("LINK_NOT_PENDING");
    expect(row("lk1").status).toBe("refused");
  });

  it("lien actif à preuve forte : accept et refuse refusés en 409, lien inchangé", async () => {
    pending("lk1", HUGO, "pere", "personal_link", "active");
    expect((await admin("/lk1/accept", { method: "POST" })).status).toBe(409);
    expect((await admin("/lk1/refuse", { method: "POST" })).status).toBe(409);
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "active", source: "personal_link" }));
  });

  it("accept sur un lien actif de source request « à vérifier » : confirmé, source admin", async () => {
    pending("lk1", HUGO, "pere", "request", "active");
    expect((await admin("/lk1/accept", { method: "POST" })).status).toBe(204);
    expect(row("lk1")).toEqual(expect.objectContaining({ status: "active", source: "admin" }));
  });

  // L'admin d'un autre club n'est pas membre de CLUB_A : le middleware existant répond 404 (il ne révèle pas le club), jamais un accès.
  it.each([["coach", [403]], ["joueur", [403]], ["parent", [403]], ["adminb", [403, 404]]] as const)("%s ne peut ni valider ni refuser, ni lire la file", async (as, allowed) => {
    pending("lk1", HUGO);
    for (const action of ["accept", "refuse"]) {
      expect(allowed).toContain((await call(`/v1/clubs/${CLUB_A.id}/account-links/lk1/${action}`, { method: "POST", as })).status);
    }
    expect(allowed).toContain((await call(`/v1/clubs/${CLUB_A.id}/account-links/queue`, { as })).status);
    expect(row("lk1").status).toBe("pending");
  });

  it.each(["admin", "corr"])("%s ne valide pas sa propre demande : 403 SELF_DECISION", async (as) => {
    pending("lk1", HUGO, as);
    const res = await call(`/v1/clubs/${CLUB_A.id}/account-links/lk1/accept`, { method: "POST", as });
    expect(res.status).toBe(403);
    expect(await code(res)).toBe("SELF_DECISION");
    expect(row("lk1").status).toBe("pending");
  });

  it("un lien d'un autre club est introuvable", async () => {
    state.accountLinks.push({ id: "lkb", club_id: CLUB_B.id, user_id: "pere", licencie_id: OTHER_CLUB_KID, status: "pending", source: "request" } as never);
    expect((await admin("/lkb/accept", { method: "POST" })).status).toBe(404);
    expect((await admin("/lkb/refuse", { method: "POST" })).status).toBe(404);
  });

  describe("file « à valider »", () => {
    const SENTINEL_PHONE = "0611223344";
    beforeEach(() => {
      Object.assign(state.licencies.find((l) => l.id === HUGO)!, { phone: SENTINEL_PHONE, email: "fiche-hugo@example.test", birth_date: "2011-03-17" });
      pending("lk-pending", HUGO);
      pending("lk-staff", STAFF_ADMIN, "mere");
      pending("lk-toreview", LINA, "pere", "request", "active");
      pending("lk-strong", NOT_STAFF_PLAYER, "mere", "personal_link", "active");
      pending("lk-refused", STAFF_COACH, "pere", "request", "refused");
      state.accountLinks.push({ id: "lk-other", club_id: CLUB_B.id, user_id: "pere", licencie_id: OTHER_CLUB_KID, status: "pending", source: "request" } as never);
    });
    type Item = { id: string; firstName: string; lastName: string; requesterEmail: string | null; status: string; source: string; isStaff: boolean; canDecide: boolean };
    const queue = async (as = "admin") => json<{ items: Item[] }>(await call(`/v1/clubs/${CLUB_A.id}/account-links/queue`, { as }));

    it("club_admin : demandes pending et liens request actifs à vérifier, fiches staff comprises", async () => {
      const { items } = await queue();
      expect(items.map((i) => i.id).sort()).toEqual(["lk-pending", "lk-staff", "lk-toreview"]);
      expect(items.find((i) => i.id === "lk-pending")).toEqual(expect.objectContaining({ firstName: "Hugo", lastName: "MARTIN", requesterEmail: "pere@example.test", status: "pending", source: "request", isStaff: false, canDecide: true }));
      expect(items.find((i) => i.id === "lk-staff")).toEqual(expect.objectContaining({ isStaff: true, canDecide: true, requesterEmail: "mere@example.test" }));
      expect(items.find((i) => i.id === "lk-toreview")!.status).toBe("active");
    });

    it("correspondant_club : seulement les fiches non staff", async () => {
      const { items } = await queue("corr");
      expect(items.map((i) => i.id).sort()).toEqual(["lk-pending", "lk-toreview"]);
      expect(items.every((i) => !i.isStaff && i.canDecide)).toBe(true);
    });

    it("sentinelles : ni date de naissance, ni téléphone, ni e-mail de la fiche", async () => {
      const raw = JSON.stringify(await queue());
      for (const secret of [SENTINEL_PHONE, "2011-03-17", "fiche-hugo@example.test", "2012-01-01"]) expect(raw).not.toContain(secret);
      expect(raw).not.toMatch(/birth|phone|ficheEmail/i);
    });
  });
});

describe("alerte e-mail au club à chaque nouvelle demande en attente", () => {
  const PHONE = "0699887766";
  let sent: { to: string[]; subject: string; text: string; html: string }[];
  let fetchStatus: number;

  beforeEach(() => {
    seedStaff();
    process.env.RESEND_API_KEY = "re_test_not_real";
    process.env.PUBLIC_APP_URL = "https://web.example.test";
    resetEnvCacheForTests();
    sent = [];
    fetchStatus = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: "e" }), { status: fetchStatus });
      }),
    );
    for (const [id, status, role] of [["admin2", "active", "club_admin"], ["corr", "active", "correspondant_club"], ["corr-off", "inactive", "correspondant_club"], ["coach", "active", "coach"]] as const) {
      users[id] = { email: `${id}@example.test`, emailConfirmed: true };
      state.authUsers.push({ id, email: `${id}@example.test` } as never);
      state.memberships.push({ id: `m-${id}`, club_id: CLUB_A.id, user_id: id, status } as never);
      state.roles.push({ membership_id: `m-${id}`, role, scope_team_id: null } as never);
    }
    Object.assign(state.licencies.find((l) => l.id === HUGO)!, { phone: PHONE, email: "fiche-hugo@example.test", birth_date: "2011-03-17" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.RESEND_API_KEY;
    delete process.env.PUBLIC_APP_URL;
    resetEnvCacheForTests();
  });
  const recipients = () => sent.flatMap((m) => m.to).sort();

  it("fiche non staff : un envoi par club_admin et correspondant_club actif (ni inactif, ni coach)", async () => {
    expect((await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } })).status).toBe(201);
    expect(recipients()).toEqual(["admin2@example.test", "admin@example.test", "corr@example.test"]);
  });

  it("fiche staff : aux club_admin seulement", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: STAFF_ADMIN } });
    expect(recipients()).toEqual(["admin2@example.test", "admin@example.test"]);
  });

  it("contenu : prénom, initiale et lien de validation ; ni e-mail du demandeur, ni naissance, ni téléphone, ni nom complet", async () => {
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    const message = sent[0]!;
    for (const part of [message.subject, message.text, message.html]) {
      expect(part).not.toContain("pere@example.test");
      for (const secret of [PHONE, "2011-03-17", "fiche-hugo@example.test", "MARTIN"]) expect(part).not.toContain(secret);
    }
    expect(message.text).toContain("Hugo M.");
    expect(message.text).toContain("https://web.example.test/c/club-a/joueurs");
  });

  it("preuve forte, lien déjà actif ou demande répétée : aucun e-mail (un seul par demande)", async () => {
    users.pere.emailConfirmed = true;
    state.licencies.find((l) => l.id === LINA)!.email = "pere@example.test";
    await account("/links", { method: "POST", as: "pere", body: { licencieId: LINA } });
    state.accountLinks.push({ id: "l-prod", club_id: CLUB_A.id, user_id: "mere", licencie_id: HUGO, status: "active", source: "request" } as never);
    await account("/links", { method: "POST", as: "mere", body: { licencieId: HUGO } });
    expect(sent).toHaveLength(0);
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    const first = sent.length;
    expect(first).toBeGreaterThan(0);
    await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    expect(sent).toHaveLength(first);
  });

  it("une erreur d'envoi ne fait pas échouer la création et ne journalise aucune adresse", async () => {
    fetchStatus = 500;
    const logged: string[] = [];
    for (const method of ["error", "warn", "info", "log"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    const res = await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } });
    expect(res.status).toBe(201);
    expect((await json<{ status: string }>(res)).status).toBe("pending");
    expect(state.accountLinks[0]!.status).toBe("pending");
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join("\n")).not.toMatch(/@example\.test/);
  });

  it("sans clé d'envoi (local) : création normale, journal de comptage sans adresse", async () => {
    delete process.env.RESEND_API_KEY;
    resetEnvCacheForTests();
    const logged: string[] = [];
    for (const method of ["error", "warn", "info", "log"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(JSON.stringify(args)));
    expect((await account("/links", { method: "POST", as: "pere", body: { licencieId: HUGO } })).status).toBe(201);
    expect(sent).toHaveLength(0);
    expect(logged.join("\n")).toMatch(/alerte club/);
    expect(logged.join("\n")).not.toMatch(/@example\.test/);
  });
});

describe("suppression du compte et notifications", () => {
  it("supprime le compte, ses liens et ses jetons ; les autres comptes restent", async () => {
    await account("/links", { method: "POST", as: "mere", body: { licencieId: LINA } });
    state.accountLinks.push({ id: "l2", club_id: CLUB_A.id, user_id: "pere", licencie_id: LINA, status: "active", source: "admin" });
    const token = "a".repeat(64);
    expect((await account("/push-token", { method: "PUT", as: "mere", body: { token, environment: "production" } })).status).toBe(204);
    expect(await pushTargets(buildFakeClubSupabase(state), CLUB_A.id, [LINA])).toEqual([{ token, environment: "production", platform: "ios" }]);

    expect((await account("", { method: "DELETE", as: "mere" })).status).toBe(204);
    expect(state.deletedAuthUsers).toEqual(["mere"]);
    expect(state.accountLinks.map((l) => l.user_id)).toEqual(["pere"]);
    expect(await pushTargets(buildFakeClubSupabase(state), CLUB_A.id, [LINA])).toEqual([]);
  });

  it("un compte administrateur du club ne se supprime pas depuis l'espace licencié", async () => {
    const res = await account("", { method: "DELETE", as: "admin" });
    expect(res.status).toBe(403);
    expect(state.deletedAuthUsers).toEqual([]);
  });

  describe("administrateur dans un autre club", () => {
    const ADMIN_MESSAGE = "Tu es administrateur d'un club : demande à un autre administrateur de te retirer ce rôle, ou écris à contact@ball-manager.fr.";

    beforeEach(() => {
      for (const id of ["admin-b", "coach-b", "corr-b", "joueur-b"]) users[id] = { email: `${id}@example.test`, emailConfirmed: true };
      state.memberships.push(
        { id: "m-admin-b", club_id: CLUB_B.id, user_id: "admin-b", status: "active" },
        { id: "m-coach-b", club_id: CLUB_B.id, user_id: "coach-b", status: "active" },
        { id: "m-corr-b", club_id: CLUB_B.id, user_id: "corr-b", status: "active" },
        { id: "m-joueur-b", club_id: CLUB_B.id, user_id: "joueur-b", status: "active" },
        // Même compte membre du club A sans rôle admin : le refus vient de l'autre club.
        { id: "m-admin-b-a", club_id: CLUB_A.id, user_id: "admin-b", status: "active" },
      );
      state.roles.push(
        { membership_id: "m-admin-b", role: "club_admin", scope_team_id: null },
        { membership_id: "m-coach-b", role: "coach", scope_team_id: null },
        { membership_id: "m-corr-b", role: "correspondant_club", scope_team_id: null },
      );
    });

    it("admin du club B qui supprime depuis le club A : 403 ADMIN_ACCOUNT, message actionnable, rien n'est supprimé", async () => {
      const res = await account("", { method: "DELETE", as: "admin-b" });
      expect(res.status).toBe(403);
      const body = await json<{ error: { code: string; message: string } }>(res);
      expect(body.error.code).toBe("ADMIN_ACCOUNT");
      expect(body.error.message).toBe(ADMIN_MESSAGE);
      expect(state.deletedAuthUsers).toEqual([]);
      expect(state.memberships.some((m) => m.id === "m-admin-b" && m.club_id === CLUB_B.id)).toBe(true);
    });

    it("admin du club courant : toujours 403 ADMIN_ACCOUNT, avec le même message", async () => {
      const res = await account("", { method: "DELETE", as: "admin" });
      expect(res.status).toBe(403);
      const body = await json<{ error: { code: string; message: string } }>(res);
      expect(body.error).toMatchObject({ code: "ADMIN_ACCOUNT", message: ADMIN_MESSAGE });
      expect(state.deletedAuthUsers).toEqual([]);
    });

    it("un rôle admin dans un club où l'adhésion n'est plus active ne bloque pas", async () => {
      state.memberships = state.memberships.map((m) => (m.id === "m-admin-b" ? { ...m, status: "suspended" } : m));
      expect((await account("", { method: "DELETE", as: "admin-b" })).status).toBe(204);
      expect(state.deletedAuthUsers).toEqual(["admin-b"]);
    });

    it.each(["coach-b", "corr-b", "joueur-b"])("%s (multi-clubs, sans rôle admin) : 204", async (id) => {
      state.memberships.push({ id: `m-${id}-a`, club_id: CLUB_A.id, user_id: id, status: "active" });
      expect((await account("", { method: "DELETE", as: id })).status).toBe(204);
      expect(state.deletedAuthUsers).toEqual([id]);
    });

    it("auteur de dérogation sans rôle admin : 204 (la clé étrangère `set null` est vérifiée en SQL : supabase/tests/derogation_author_delete.sql)", async () => {
      state.derogationRequests.push({ id: "der-1", club_id: CLUB_A.id, created_by_user_id: "coach-b", requester_display_name: "Coach Fake" });
      expect((await account("", { method: "DELETE", as: "coach-b" })).status).toBe(204);
      expect(state.deletedAuthUsers).toEqual(["coach-b"]);
    });
  });

  it("un jeton push d'un lien EN ATTENTE ne reçoit rien", async () => {
    state.accountLinks.push({ id: "l-pending", club_id: CLUB_A.id, user_id: "pere", licencie_id: LINA, status: "pending", source: "request" });
    await account("/push-token", { method: "PUT", as: "pere", body: { token: "b".repeat(64), environment: "production" } });
    expect(await pushTargets(buildFakeClubSupabase(state), CLUB_A.id, [LINA])).toEqual([]);
  });
});
