import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow, type FakeMatchRow, type FakeTeamRow } from "../../test-support/fake-club-supabase.js";

let state: FakeClubSupabaseState;

// Écritures FBI réelles jamais exécutées en test : seuls les droits d'accès sont vérifiés ici.
const fbiWrites = vi.hoisted(() => ({
  create: vi.fn(async () => ({ outcome: "success" as const, message: null })),
  respond: vi.fn(async () => ({ outcome: "success" as const, message: null })),
}));
vi.mock("../derogations/create-derogation.js", () => ({ createDerogationForClub: fbiWrites.create }));
vi.mock("../derogations/respond-derogation.js", () => ({ respondToDerogationForClub: fbiWrites.respond }));

/** Comptes Auth (pour retrouver l'email des administrateurs du club). */
let authEmails: Record<string, string> = {};
const withAuth = () =>
  Object.assign(buildFakeClubSupabase(state), {
    auth: { admin: { getUserById: async (id: string) => ({ data: { user: authEmails[id] ? { id, email: authEmails[id] } : null }, error: null }) } },
  });

/** Routes admin (validation des demandes de lien) : session simulée, le rôle vient des appartenances du state. */
let currentUserId = "u-admin";
vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async () => ({ id: currentUserId, email: `${currentUserId}@example.test` })) };
});

vi.mock("../../db/client.js", () => ({
  createServiceSupabaseClient: () => withAuth(),
  createUserSupabaseClient: () => withAuth(),
  createAnonSupabaseClient: () => ({}),
}));

const { app } = await import("../../app.js");
const { resetEnvCacheForTests } = await import("../../config/env.js");
const { resetRateLimits } = await import("../../security/rate-limit.js");

/** Appels interceptés vers l'API Resend — jamais un vrai envoi en test. */
let sentEmails: { to: string[]; subject: string; html: string; text: string; from: string }[];
let resendStatus: number;

/**
 * Flux PUBLIC sans compte (retour du club, 2026-09-29) — AUCUN de ces
 * tests n'envoie de header Authorization : il n'y a pas de session
 * Supabase, l'identité vient exclusivement de `?token=`. Toutes les
 * lectures/écritures passent par `createServiceSupabaseClient` (RLS
 * bypass), c'est ce que ce fichier vérifie : que le code applicatif, et
 * lui seul, isole correctement club/identité.
 */

const CLUB_A = {
  id: "aaaaaaaa-0000-0000-0000-000000000000",
  slug: "club-a",
  name: "Club A Basket",
  short_name: null,
  logo_url: null,
  accent_color: null,
  timezone: "Europe/Paris",
  status: "active" as const,
  ffbb_club_id: "AAA0000001",
  ffbb_enabled: true,
  ffbb_next_sync_at: null,
};
const CLUB_B = { ...CLUB_A, id: "bbbbbbbb-0000-0000-0000-000000000000", slug: "club-b", ffbb_club_id: "BBB0000002" };

const TEAM_U13M: FakeTeamRow = { id: "team-u13m", club_id: CLUB_A.id, name: "U13 M", sexe: "M", active: true };
const TEAM_U13F: FakeTeamRow = { id: "team-u13f", club_id: CLUB_A.id, name: "U13 F", sexe: "F", active: true };

// 2026-10-03 est en heure d'été (CEST, UTC+2) : 15:00 Paris == 13:00 UTC.
const TARGET_MATCH: FakeMatchRow = {
  id: "match-target",
  club_id: CLUB_A.id,
  numero: "15",
  journee: null,
  match_datetime: "2026-10-03T13:00:00Z", // 15:00 Paris
  is_home: true,
  opponent_name: "MEZE LOUPIAN",
  venue_raw_label: "GYMNASE MAURICE CLAVEL",
  score_home: null,
  score_away: null,
  status: "scheduled",
  emarque_status: "not_applicable",
  team_id: TEAM_U13M.id,
};

const AWAY_MATCH: FakeMatchRow = { ...TARGET_MATCH, id: "match-away", numero: "16", match_datetime: "2026-10-03T14:00:00Z", is_home: false, team_id: TEAM_U13F.id };

const THOMAS: FakeLicencieRow = {
  id: "licencie-thomas",
  club_id: CLUB_A.id,
  first_name: "Thomas",
  last_name: "Martin",
  license_number: null,
  birth_date: null,
  email: null,
  phone: null,
  photo_url: null,
  team_id: null,
  active: true,
};
const LEA: FakeLicencieRow = { ...THOMAS, id: "licencie-lea", first_name: "Léa", last_name: "Fontaine" };

/**
 * Le back n'accepte plus le jeton en `?token=` (lot « retrait de ?token= »). Les tests écrivent encore
 * `…?token=X` pour dire « avec ce jeton » : cette aide le déplace dans l'en-tête `X-Personal-Link-Token`,
 * la SEULE voie acceptée. Le refus de `?token=` est testé à part (« ?token= n'est plus accepté »).
 */
function tokenAsHeader(path: string, init: RequestInit): { path: string; init: RequestInit } {
  const [pathname = "", query = ""] = path.split("?");
  const params = new URLSearchParams(query);
  const token = params.get("token");
  if (token === null) return { path, init };
  params.delete("token");
  const rest = params.toString();
  const headers = new Headers(init.headers);
  headers.set("x-personal-link-token", token);
  return { path: rest ? `${pathname}?${rest}` : pathname, init: { ...init, headers } };
}

function request(path: string, init: RequestInit = {}) {
  const converted = tokenAsHeader(path, init);
  return app.request(`/v1/public/clubs/club-a${converted.path}`, converted.init);
}

function requestLink(licencieId: string, body: { email?: string | null; returnTo?: string } = {}, slug = "club-a") {
  return app.request(`/v1/public/clubs/${slug}/licencies/${licencieId}/request-link`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3000" },
    body: JSON.stringify(body),
  });
}

/** Seule réponse de `request-link`, quel que soit le cas. */
const RECEIVED = { sent: false, maskedEmail: null, pendingApproval: true, message: "Si la demande est recevable, un e-mail sera envoyé ou le club la validera." };

/** Le jeton n'est JAMAIS dans la réponse : on le récupère, comme la vraie personne, depuis le lien de l'email. */
function tokenFromLastEmail(): string {
  const last = sentEmails.at(-1);
  const match = last ? /[?&]token=([^\s"&<]+)/.exec(last.text) : null;
  if (!match?.[1]) throw new Error("Aucun lien personnel dans le dernier email envoyé.");
  return decodeURIComponent(match[1]);
}

/** Lien personnel d'un licencié dont l'adresse est connue du club (sans adresse, c'est l'admin qui valide : voir plus bas). */
async function claim(licencieId: string, email = `${licencieId}@example.test`): Promise<string> {
  state.licencies = state.licencies.map((l) => (l.id === licencieId && !l.email ? { ...l, email } : l));
  const res = await requestLink(licencieId, {});
  expect(res.status).toBe(202);
  return tokenFromLastEmail();
}

beforeEach(() => {
  resetRateLimits();
  process.env.RESEND_API_KEY = "re_test_not_real";
  resetEnvCacheForTests();
  sentEmails = [];
  resendStatus = 200;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (url !== "https://api.resend.com/emails") throw new Error(`fetch inattendu : ${url}`);
      if (resendStatus !== 200) return new Response(JSON.stringify({ message: "refusé" }), { status: resendStatus });
      sentEmails.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: "email-1" }), { status: 200 });
    }),
  );
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB_A }, { ...CLUB_B }],
    teams: [TEAM_U13M, TEAM_U13F],
    matches: [TARGET_MATCH],
    licencies: [{ ...THOMAS }, { ...LEA }],
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.RESEND_API_KEY;
  resetEnvCacheForTests();
});

describe("GET /v1/public/clubs/:clubSlug — pas de compte requis", () => {
  it("renvoie les infos club minimales, sans header Authorization", async () => {
    const res = await request("");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slug: "club-a", name: "Club A Basket", logoUrl: null, accentColor: null, timezone: "Europe/Paris" });
  });

  it("404 pour un slug inconnu", async () => {
    const res = await app.request("/v1/public/clubs/club-inconnu");
    expect(res.status).toBe(404);
  });
});

describe("annuaire public fermé, recherche par prénom + nom (2026-10-08)", () => {
  const search = (q: unknown, ip = "1.1.1.1") =>
    request("/licencies/search", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify({ q }) });

  beforeEach(() => resetRateLimits());

  it("GET …/licencies ne renvoie plus la liste (410)", async () => {
    const res = await request("/licencies");
    expect(res.status).toBe(410);
    expect(JSON.stringify(await res.json())).not.toContain("Fontaine");
  });

  it("retrouve malgré l'ordre et les fautes, renvoie prénom + initiale seulement", async () => {
    const res = await search("fontiane lea");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ licencies: [{ id: LEA.id, firstName: "Léa", lastInitial: "F" }] });
  });

  it("prénom seul refusé (400), rien trouvé = liste vide", async () => {
    expect((await search("lea")).status).toBe(400);
    expect(await (await search("lea dupont")).json()).toEqual({ licencies: [] });
  });

  it("30 recherches par minute et par IP, puis 429", async () => {
    for (let i = 0; i < 30; i++) expect((await search("lea fontaine", "2.2.2.2")).status).toBe(200);
    expect((await search("lea fontaine", "2.2.2.2")).status).toBe(429);
    expect((await search("lea fontaine", "3.3.3.3")).status).toBe(200);
  });
});

describe("POST …/access-requests — « je ne trouve pas mon nom »", () => {
  const ask = (body: unknown, ip = "4.4.4.4") =>
    request("/access-requests", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, origin: "http://localhost:3000" }, body: JSON.stringify(body) });

  beforeEach(() => {
    resetRateLimits();
    state.memberships = [
      { id: "m-admin", club_id: CLUB_A.id, user_id: "u-admin", status: "active" },
      { id: "m-coach", club_id: CLUB_A.id, user_id: "u-coach", status: "active" },
    ] as never;
    state.roles = [
      { membership_id: "m-admin", role: "club_admin", scope_team_id: null },
      { membership_id: "m-coach", role: "coach", scope_team_id: null },
    ] as never;
    authEmails = { "u-admin": "admin@club-a.test", "u-coach": "coach@club-a.test" };
  });

  it("prévient les administrateurs du club (et eux seuls), Reply-To = la personne", async () => {
    const res = await ask({ fullName: "Anis Abed", email: "anis@example.test", message: "Je joue en U18" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ sent: true });
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toEqual(["admin@club-a.test"]);
    expect(sentEmails[0]!.subject).toBe("Anis Abed ne trouve pas son nom — Club A Basket");
    expect((sentEmails[0] as unknown as { reply_to: string }).reply_to).toBe("anis@example.test");
    expect(sentEmails[0]!.text).toContain("Je joue en U18");
    expect(sentEmails[0]!.text).toContain("/c/club-a/joueurs");
  });

  it("adresse invalide refusée ; 3 demandes par heure et par IP", async () => {
    expect((await ask({ fullName: "Anis Abed", email: "pas-un-email" })).status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await ask({ fullName: "Anis Abed", email: "anis@example.test" }, "5.5.5.5")).status).toBe(202);
    expect((await ask({ fullName: "Anis Abed", email: "anis@example.test" }, "5.5.5.5")).status).toBe(429);
  });
});

describe("POST .../licencies/:licencieId/request-link — retour du club : \"il va chercher son nom, il va mettre son mail\"", () => {
  it("adresse connue : envoie le lien par email (bouton + lien texte), JAMAIS le jeton dans la réponse", async () => {
    state.licencies = [{ ...THOMAS, email: "thomas@example.test" }, { ...LEA }];
    const res = await requestLink(THOMAS.id, { returnTo: "derogations" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual(RECEIVED);
    expect(JSON.stringify(body)).not.toContain("token");

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toEqual(["thomas@example.test"]);
    expect(sentEmails[0]!.from).toBe("Club A Basket <onboarding@resend.dev>");
    expect(sentEmails[0]!.html).toContain("Ouvrir l'espace du club");
    expect(sentEmails[0]!.text).toContain("http://localhost:3000/public/club-a/derogations?token=");

    const token = tokenFromLastEmail();
    const meRes = await request(`/me?token=${token}`);
    expect(meRes.status).toBe(200);
    expect(await meRes.json()).toEqual({ licencie: { id: THOMAS.id, firstName: "Thomas", lastName: "Martin" }, isClubAdmin: false, derogationRequests: { canCreate: false, canManage: false }, tables: { canManage: false } });
  });

  it("sans adresse connue ni saisie : même réponse, rien n'est créé", async () => {
    const res = await requestLink(THOMAS.id, {});
    expect(res.status).toBe(202);
    expect(state.publicTokens).toHaveLength(0);
    expect(state.claimRequests).toHaveLength(0);
    expect(sentEmails).toHaveLength(0);
  });

  it("adresse déjà connue : sans adresse saisie (ou la même), l'email part à cette adresse (\"lien perdu ?\")", async () => {
    state.licencies = [{ ...THOMAS, email: "vrai.thomas@example.test" }, { ...LEA }];
    const res = await requestLink(THOMAS.id, { email: "Vrai.Thomas@example.test" });
    expect(res.status).toBe(202);
    expect(sentEmails[0]!.to).toEqual(["vrai.thomas@example.test"]);
  });

  it("fiche sans adresse : rien n'est envoyé ni écrit, la demande attend la validation du club", async () => {
    const res = await requestLink(THOMAS.id, { email: "Thomas@Example.test", returnTo: "derogations" });
    expect(res.status).toBe(202);
    expect(state.publicTokens).toHaveLength(0);
    expect(sentEmails.flatMap((m) => m.to)).not.toContain("thomas@example.test");
    expect(state.licencies.find((l) => l.id === THOMAS.id)?.email).toBeNull();
    expect(state.claimRequests).toEqual([expect.objectContaining({ licencie_id: THOMAS.id, requested_email: "thomas@example.test", status: "pending" })]);
  });

  it("une nouvelle demande remplace l'ancien lien (l'ancien jeton est révoqué)", async () => {
    const first = await claim(THOMAS.id, "thomas@example.test");
    state.publicTokens = state.publicTokens.map((t) => ({ ...t, created_at: new Date(Date.now() - 5 * 60_000).toISOString() }));

    const res = await requestLink(THOMAS.id, {});
    expect(res.status).toBe(202);
    const second = tokenFromLastEmail();
    expect(second).not.toBe(first);
    expect((await request(`/me?token=${first}`)).status).toBe(401);
    expect((await request(`/me?token=${second}`)).status).toBe(200);
  });

  it("un lien vient d'être envoyé : rien n'est renvoyé, le lien actif reste valide", async () => {
    const token = await claim(THOMAS.id, "thomas@example.test");
    sentEmails = [];
    expect((await requestLink(THOMAS.id, {})).status).toBe(202);
    expect(sentEmails).toHaveLength(0);
    expect((await request(`/me?token=${token}`)).status).toBe(200);
  });

  it("nom choisi sans adresse (ancien flux) : impossible de le détourner avec sa propre adresse", async () => {
    state.publicTokens = [{ id: "legacy", club_id: CLUB_A.id, licencie_id: THOMAS.id, token_hash: "legacy-hash", email: null, created_at: "2026-09-29T10:00:00Z", revoked_at: null, revoked_by: null }];
    const res = await requestLink(THOMAS.id, { email: "attaquant@example.test" });
    expect(res.status).toBe(202);
    expect(sentEmails).toHaveLength(0);
    expect(state.publicTokens).toHaveLength(1);
    expect(state.claimRequests).toHaveLength(0);
  });

  it("503 EMAIL_NOT_CONFIGURED sans clé Resend — aucun lien existant n'est révoqué", async () => {
    const token = await claim(THOMAS.id, "thomas@example.test");
    state.publicTokens = state.publicTokens.map((t) => ({ ...t, created_at: new Date(Date.now() - 5 * 60_000).toISOString() }));
    delete process.env.RESEND_API_KEY;
    resetEnvCacheForTests();

    const res = await requestLink(THOMAS.id, {});
    expect(res.status).toBe(503);
    expect((await request(`/me?token=${token}`)).status).toBe(200);
  });

  it("Resend refuse l'envoi — le nouveau jeton est révoqué, l'ancien lien est restauré, l'adresse n'est pas enregistrée", async () => {
    const token = await claim(THOMAS.id, "thomas@example.test");
    state.publicTokens = state.publicTokens.map((t) => ({ ...t, created_at: new Date(Date.now() - 5 * 60_000).toISOString() }));
    resendStatus = 403;

    const res = await requestLink(THOMAS.id, {});
    expect(res.status).toBe(202);
    expect((await request(`/me?token=${token}`)).status).toBe(200);
    expect(state.publicTokens.filter((t) => t.revoked_at === null)).toHaveLength(1);
  });

  it("n'utilise jamais une origine non autorisée dans le lien", async () => {
    state.licencies = [{ ...THOMAS, email: "thomas@example.test" }, { ...LEA }];
    await app.request(`/v1/public/clubs/club-a/licencies/${THOMAS.id}/request-link`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://site-piege.example" },
      body: JSON.stringify({ email: "thomas@example.test" }),
    });
    expect(sentEmails[0]!.text).not.toContain("site-piege");
    expect(sentEmails[0]!.text).toContain("http://localhost:3000/public/club-a/tables?token=");
  });

  it("licencié d'un autre club, même UUID connu : même réponse, aucun effet", async () => {
    expect((await requestLink(THOMAS.id, { email: "x@example.test" }, "club-b")).status).toBe(202);
    expect(state.publicTokens).toHaveLength(0);
    expect(state.claimRequests).toHaveLength(0);
    expect(sentEmails).toHaveLength(0);
  });

  it("l'ancienne route /claim (lien affiché à l'écran) n'existe plus", async () => {
    const res = await request(`/licencies/${THOMAS.id}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    expect(res.status).toBe(404);
  });
});

describe("request-link : une seule réponse, qui ne dit rien de la fiche", () => {
  const OTHER_CLUB_OR_UNKNOWN = "99999999-9999-4999-8999-999999999999";
  const headersOf = (res: Response) => {
    const out: string[] = [];
    res.headers.forEach((value, name) => out.push(`${name}: ${value}`));
    return out.sort();
  };
  const raw = async (res: Response) => JSON.stringify({ status: res.status, headers: headersOf(res), body: Buffer.from(await res.arrayBuffer()).toString("base64") });
  const token = (email: string | null, minutesAgo: number) => ({ id: "t", club_id: CLUB_A.id, licencie_id: THOMAS.id, token_hash: "h", email, created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), revoked_at: null, revoked_by: null });
  const typed = { email: "demandeur@example.test" };
  const cases: [string, () => void, string, { email?: string }][] = [
    ["adresse connue, rien de saisi", () => (state.licencies = [{ ...THOMAS, email: "connu@example.test" }]), THOMAS.id, {}],
    ["adresse connue, la même", () => (state.licencies = [{ ...THOMAS, email: "demandeur@example.test" }]), THOMAS.id, typed],
    ["adresse connue, une autre", () => (state.licencies = [{ ...THOMAS, email: "connu@example.test" }]), THOMAS.id, typed],
    ["fiche sans adresse", () => undefined, THOMAS.id, typed],
    ["fiche sans adresse, rien de saisi", () => undefined, THOMAS.id, {}],
    ["fiche staff sans adresse", () => (state.licencies = [{ ...THOMAS, public_admin: true }]), THOMAS.id, typed],
    ["lien actif sans adresse", () => (state.publicTokens = [token(null, 60)] as never), THOMAS.id, typed],
    ["lien envoyé à l'instant", () => (state.publicTokens = [token("connu@example.test", 0)] as never), THOMAS.id, {}],
    ["envoi refusé par Resend", () => ((state.licencies = [{ ...THOMAS, email: "connu@example.test" }]), (resendStatus = 403)), THOMAS.id, {}],
    ["fiche inactive", () => (state.licencies = [{ ...THOMAS, active: false }]), THOMAS.id, typed],
    ["fiche inconnue", () => undefined, OTHER_CLUB_OR_UNKNOWN, typed],
  ];

  it("réponses identiques octet pour octet", async () => {
    const seen = new Map<string, string>();
    const initial = state;
    for (const [label, arrange, id, body] of cases) {
      resetRateLimits();
      resendStatus = 200;
      state = { ...initial, licencies: [{ ...THOMAS }], publicTokens: [], claimRequests: [] };
      arrange();
      seen.set(label, await raw(await requestLink(id, body)));
    }
    const reference = seen.get("fiche sans adresse")!;
    expect(JSON.parse(reference).status).toBe(202);
    expect([...seen].filter(([, value]) => value !== reference).map(([label]) => label)).toEqual([]);
  });

  it("limite de débit : même refus que la fiche existe ou non, avec ou sans adresse", async () => {
    const refused: string[] = [];
    for (const id of [THOMAS.id, OTHER_CLUB_OR_UNKNOWN]) {
      resetRateLimits();
      for (let i = 0; i < 5; i++) expect((await requestLink(id, typed)).status).toBe(202);
      const res = await requestLink(id, typed);
      expect(res.status).toBe(429);
      refused.push(await res.text());
    }
    expect(refused[0]).toBe(refused[1]);
  });

  it("e-mail non configuré : 503 pour tous les cas", async () => {
    delete process.env.RESEND_API_KEY;
    resetEnvCacheForTests();
    expect((await requestLink(THOMAS.id, typed)).status).toBe(503);
    expect((await requestLink(OTHER_CLUB_OR_UNKNOWN, typed)).status).toBe(503);
  });
});

describe("issued_via : chaque chemin d'émission note l'origine du lien", () => {
  const admin = (path: string) => app.request(`/v1/clubs/${CLUB_A.id}/table-assignments/public-access${path}`, { method: "POST", headers: { authorization: "Bearer test-jwt", origin: "http://localhost:3000" } });
  const origins = () => state.publicTokens.map((t) => (t as { issued_via?: string }).issued_via);

  beforeEach(() => {
    currentUserId = "u-admin";
    state.memberships = [{ id: "m-admin", club_id: CLUB_A.id, user_id: "u-admin", status: "active" }] as never;
    state.roles = [{ membership_id: "m-admin", role: "club_admin", scope_team_id: null }] as never;
    authEmails = { "u-admin": "admin@club-a.test" };
  });

  it("renvoi à une adresse connue : resend_known_email", async () => {
    await claim(THOMAS.id);
    expect(origins()).toEqual(["resend_known_email"]);
  });

  it("demande validée par le club : admin_validation", async () => {
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    expect((await admin(`/claims/${state.claimRequests[0]!.id as string}/approve`)).status).toBe(200);
    expect(origins()).toEqual(["admin_validation"]);
  });

  it("lien créé à l'affichage par un admin : admin_display ; le réafficher ne change rien", async () => {
    expect((await admin(`/${THOMAS.id}/link`)).status).toBe(200);
    expect((await admin(`/${THOMAS.id}/link`)).status).toBe(200);
    expect(origins()).toEqual(["admin_display"]);
  });

  it("réafficher un lien existant garde son origine", async () => {
    await claim(THOMAS.id);
    expect((await admin(`/${THOMAS.id}/link`)).status).toBe(200);
    expect(origins()).toEqual(["resend_known_email"]);
  });
});

describe("GET .../derogations?token= — retour du club : dérogations publiques réservées aux admins du club", () => {
  const ADMIN_USER = "user-thomas";

  beforeEach(() => {
    state.fbiDerogationChecks = [];
  });

  it("401 sans jeton valide", async () => {
    const res = await request("/derogations?token=jeton-invalide");
    expect(res.status).toBe(401);
  });

  it("403 CLUB_ADMIN_REQUIRED avec un jeton valide d'un licencié non admin", async () => {
    const token = await claim(LEA.id);
    const res = await request(`/derogations?token=${token}`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("CLUB_ADMIN_REQUIRED");
  });

  it("403 si le compte rattaché n'est admin que d'un AUTRE club, ou si l'appartenance est suspendue", async () => {
    state.memberships = [
      { id: "m-b", club_id: CLUB_B.id, user_id: ADMIN_USER, status: "active", licencie_id: THOMAS.id },
      { id: "m-a", club_id: CLUB_A.id, user_id: ADMIN_USER, status: "suspended", licencie_id: THOMAS.id },
    ];
    state.roles = [
      { membership_id: "m-b", role: "club_admin" },
      { membership_id: "m-a", role: "club_admin" },
    ];
    const token = await claim(THOMAS.id);
    expect((await request(`/derogations?token=${token}`)).status).toBe(403);
    expect(((await (await request(`/me?token=${token}`)).json()) as { isClubAdmin: boolean }).isClubAdmin).toBe(false);
  });

  it("200 pour un licencié sans compte à qui un club_admin a donné le profil admin depuis /joueurs (licencies.public_admin)", async () => {
    state.licencies = state.licencies.map((l) => (l.id === LEA.id ? { ...l, public_admin: true } : l));
    const token = await claim(LEA.id);

    expect((await request(`/derogations?token=${token}`)).status).toBe(200);
    expect(((await (await request(`/me?token=${token}`)).json()) as { isClubAdmin: boolean }).isClubAdmin).toBe(true);
  });

  it("200 pour un licencié rattaché à un compte club_admin actif du club — et /me renvoie isClubAdmin", async () => {
    state.memberships = [{ id: "m-a", club_id: CLUB_A.id, user_id: ADMIN_USER, status: "active", licencie_id: THOMAS.id }];
    state.roles = [{ membership_id: "m-a", role: "club_admin" }];
    const token = await claim(THOMAS.id);

    const res = await request(`/derogations?token=${token}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ derogations: [] });

    expect(((await (await request(`/me?token=${token}`)).json()) as { isClubAdmin: boolean }).isClubAdmin).toBe(true);
  });
});

describe("Le jeton n'authentifie que SON club — jamais un autre, même avec un slug connu", () => {
  it("un jeton du club A échoue sur les routes du club B", async () => {
    const token = await claim(THOMAS.id);
    const res = await app.request("/v1/public/clubs/club-b/me", { headers: { "x-personal-link-token": token } });
    expect(res.status).toBe(401);
  });
});

describe("PUT .../table-assignments/:role — auto-affectation, retour du club : \"la personne qui va se mettre sur un match\"", () => {
  it("licencieId vient TOUJOURS du jeton — crée l'affectation pour SOI, jamais pour quelqu'un d'autre", async () => {
    const token = await claim(THOMAS.id);
    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${token}`, { method: "PUT" });
    expect(res.status).toBe(200);
    expect(state.tableAssignments).toEqual([expect.objectContaining({ role: "SCORER", licencie_id: THOMAS.id, created_by: null })]);
  });

  it("409 ALREADY_TAKEN_BY_SOMEONE_ELSE si le poste est déjà occupé par quelqu'un d'autre — jamais un remplacement silencieux", async () => {
    const thomasToken = await claim(THOMAS.id);
    const leaToken = await claim(LEA.id);

    await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${thomasToken}`, { method: "PUT" });
    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${leaToken}`, { method: "PUT" });

    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ALREADY_TAKEN_BY_SOMEONE_ELSE");
    expect(state.tableAssignments).toHaveLength(1);
    expect(state.tableAssignments[0]?.licencie_id).toBe(THOMAS.id); // inchangé
  });

  it("409 AWAY_MATCH_NOT_SUPPORTED pour un match extérieur", async () => {
    state.matches = [TARGET_MATCH, AWAY_MATCH];
    const token = await claim(THOMAS.id);
    const res = await request(`/matches/${AWAY_MATCH.id}/table-assignments/SCORER?token=${token}`, { method: "PUT" });
    expect(res.status).toBe(409);
  });

  it("401 sans jeton (ou jeton révoqué/invalide)", async () => {
    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=jeton-invalide`, { method: "PUT" });
    expect(res.status).toBe(401);
  });
});

describe("DELETE .../table-assignments/:role — retour du club : \"peuvent se supprimer eux-mêmes si le token est tjr actif\"", () => {
  it("retire SA PROPRE affectation", async () => {
    const token = await claim(THOMAS.id);
    await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${token}`, { method: "PUT" });

    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${token}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(state.tableAssignments).toHaveLength(0);
  });

  it('403 en tentant de retirer l\'affectation de QUELQU\'UN D\'AUTRE — "ne peut pas être supprimé par quelqu\'un d\'autre sauf un admin"', async () => {
    const thomasToken = await claim(THOMAS.id);
    const leaToken = await claim(LEA.id);
    await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${thomasToken}`, { method: "PUT" });

    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${leaToken}`, { method: "DELETE" });
    expect(res.status).toBe(403);
    expect(state.tableAssignments).toHaveLength(1); // toujours affecté à Thomas
  });
});

describe("Adresse différente de celle de la fiche — retour du club, 2026-10-08 : « si ce n'est pas son mail, c'est l'admin qui décide » (R-018)", () => {
  const admin = (path: string, init: RequestInit = {}) =>
    app.request(`/v1/clubs/${CLUB_A.id}/table-assignments/public-access/claims${path}`, { ...init, headers: { authorization: "Bearer test-jwt", "content-type": "application/json", origin: "http://localhost:3000" } });
  const pendingIds = async () => ((await (await admin("")).json()) as { requests: { id: string }[] }).requests.map((r) => r.id);

  beforeEach(() => {
    resetRateLimits();
    currentUserId = "u-admin";
    state.memberships = [
      { id: "m-admin", club_id: CLUB_A.id, user_id: "u-admin", status: "active" },
      { id: "m-coach", club_id: CLUB_A.id, user_id: "u-coach", status: "active" },
    ] as never;
    state.roles = [
      { membership_id: "m-admin", role: "club_admin", scope_team_id: null },
      { membership_id: "m-coach", role: "coach", scope_team_id: null },
    ] as never;
    authEmails = { "u-admin": "admin@club-a.test", "u-coach": "coach@club-a.test" };
    state.licencies = [{ ...THOMAS, email: "ancien.thomas@example.test" }, { ...LEA, email: "ancienne.lea@example.test" }];
  });

  it("aucun lien envoyé à l'adresse saisie : 202 en attente, les administrateurs (eux seuls) sont prévenus", async () => {
    const res = await requestLink(THOMAS.id, { email: "Thomas@Example.test", returnTo: "derogations" });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual(RECEIVED);
    expect(state.publicTokens).toHaveLength(0);
    expect(state.licencies.find((l) => l.id === THOMAS.id)?.email).toBe("ancien.thomas@example.test");
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toEqual(["admin@club-a.test"]);
    expect(sentEmails[0]!.subject).toBe("Lien demandé pour Thomas Martin — à valider");
    expect(sentEmails[0]!.text).toContain("thomas@example.test");
    expect(sentEmails[0]!.text).toContain("http://localhost:3000/c/club-a/joueurs");
  });

  it.each([
    ["ordinaire", {}],
    ["staff", { public_admin: true }],
  ])("fiche %s sans adresse : validation par le club, puis lien envoyé et adresse enregistrée", async (_label, flags) => {
    state.licencies = [{ ...THOMAS, ...flags, email: null }, { ...LEA }];
    expect((await requestLink(THOMAS.id, { email: "thomas@example.test" })).status).toBe(202);
    expect(state.publicTokens).toHaveLength(0);
    expect(sentEmails.map((m) => m.to)).toEqual([["admin@club-a.test"]]);
    expect(sentEmails[0]!.text).toContain("Sa fiche n'a pas d'adresse");
    expect(sentEmails[0]!.text).not.toContain("une autre adresse");
    const [id] = await pendingIds();
    sentEmails = [];

    expect((await admin(`/${id}/approve`, { method: "POST" })).status).toBe(200);
    expect(sentEmails.map((m) => m.to)).toEqual([["thomas@example.test"]]);
    expect(state.licencies.find((l) => l.id === THOMAS.id)?.email).toBe("thomas@example.test");
  });

  it("l'envoi d'un lien n'écrit jamais l'adresse sur la fiche : seule la validation le fait", async () => {
    state.licencies = [{ ...THOMAS, email: null }, { ...LEA }];
    state.publicTokens = [{ id: "old", club_id: CLUB_A.id, licencie_id: THOMAS.id, token_hash: "old-hash", email: "porteur@example.test", created_at: "2026-09-29T10:00:00Z", revoked_at: null, revoked_by: null }];
    await requestLink(THOMAS.id, {});
    expect(sentEmails.map((m) => m.to)).toEqual([["porteur@example.test"]]);
    expect(state.licencies.find((l) => l.id === THOMAS.id)?.email).toBeNull();
  });

  it("une demande en attente par adresse : un tiers n'étouffe pas la demande du vrai licencié ; toutes sont dans la file", async () => {
    await requestLink(THOMAS.id, { email: "tiers@example.test" });
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    await requestLink(THOMAS.id, { email: "Thomas@Example.test" });
    expect(await pendingIds()).toHaveLength(2);
    expect(state.claimRequests.map((r) => r.requested_email).sort()).toEqual(["thomas@example.test", "tiers@example.test"]);
    expect(sentEmails).toHaveLength(2);
  });

  it("anti-troll : 5 demandes par heure et par IP", async () => {
    for (let i = 0; i < 5; i++) expect((await requestLink(LEA.id, { email: `c${i}@example.test` })).status).toBe(202);
    expect((await requestLink(LEA.id, { email: "c5@example.test" })).status).toBe(429);
  });

  it("valider une demande refuse les autres demandes en attente de la même fiche, pas celles des autres", async () => {
    await requestLink(THOMAS.id, { email: "tiers@example.test" });
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    await requestLink(LEA.id, { email: "lea@example.test" });
    const mine = state.claimRequests.find((r) => r.requested_email === "thomas@example.test")!.id as string;
    sentEmails = [];

    expect((await admin(`/${mine}/approve`, { method: "POST" })).status).toBe(200);
    expect(sentEmails.map((m) => m.to)).toEqual([["thomas@example.test"]]);
    expect(state.claimRequests.filter((r) => r.licencie_id === THOMAS.id).map((r) => [r.status, r.requested_email, r.decided_by])).toEqual([
      ["rejected", null, "u-admin"],
      ["approved", null, "u-admin"],
    ]);
    expect(await pendingIds()).toEqual([state.claimRequests.find((r) => r.licencie_id === LEA.id)!.id]);
  });

  it("l'admin approuve : le lien part à l'adresse demandée, qui remplace l'ancienne sur la fiche ; la demande disparaît", async () => {
    await requestLink(THOMAS.id, { email: "thomas@example.test", returnTo: "derogations" });
    const [id] = await pendingIds();
    sentEmails = [];

    const res = await admin(`/${id}/approve`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.to).toEqual(["thomas@example.test"]);
    expect(sentEmails[0]!.text).toContain("http://localhost:3000/public/club-a/derogations?token=");
    expect((await request(`/me?token=${tokenFromLastEmail()}`)).status).toBe(200);
    expect(state.licencies.find((l) => l.id === THOMAS.id)?.email).toBe("thomas@example.test");
    expect(state.claimRequests[0]).toMatchObject({ status: "approved", decided_by: "u-admin", requested_email: null });
    expect(await pendingIds()).toEqual([]);

    const again = await admin(`/${id}/approve`, { method: "POST" });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe("ALREADY_DECIDED");
  });

  it("l'admin refuse : rien n'est envoyé, l'adresse saisie est effacée", async () => {
    await requestLink(THOMAS.id, { email: "troll@example.test" });
    const [id] = await pendingIds();
    sentEmails = [];
    expect((await admin(`/${id}/reject`, { method: "POST" })).status).toBe(200);
    expect(sentEmails).toHaveLength(0);
    expect(state.publicTokens).toHaveLength(0);
    expect(state.claimRequests[0]).toMatchObject({ status: "rejected", requested_email: null });
  });

  it("409 EXPIRED après 14 jours ; 403 pour un non-admin", async () => {
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    const [id] = await pendingIds();
    currentUserId = "u-coach";
    expect((await admin("")).status).toBe(403);
    expect((await admin(`/${id}/approve`, { method: "POST" })).status).toBe(403);
    currentUserId = "u-admin";
    state.claimRequests = state.claimRequests.map((r) => ({ ...r, expires_at: new Date(Date.now() - 1000).toISOString() }));
    expect(await pendingIds()).toEqual([]);
    const res = await admin(`/${id}/approve`, { method: "POST" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("EXPIRED");
  });

  /** File vue par l'admin : corps brut (pour chercher une fuite) et demandes. */
  const queue = async () => {
    const res = await admin("");
    expect(res.status).toBe(200);
    const body = await res.text();
    return { body, requests: (JSON.parse(body) as { requests: Record<string, unknown>[] }).requests };
  };

  it("licencieHasEmail vaut true si la fiche a une adresse, sans jamais la renvoyer", async () => {
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    const { body, requests } = await queue();
    expect(requests).toEqual([expect.objectContaining({ licencieHasEmail: true, requestedEmail: "thomas@example.test" })]);
    expect(body).not.toContain("ancien.thomas@example.test");
    expect(Object.keys(requests[0]!.licencie as object).sort()).toEqual(["firstName", "id", "lastName"]);
  });

  it.each([
    ["null", null],
    ["chaîne vide", ""],
    ["espaces seuls", "   "],
  ])("licencieHasEmail vaut false si l'adresse de la fiche est absente (%s)", async (_label, email) => {
    state.licencies = [{ ...THOMAS, email }, { ...LEA }];
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    expect((await queue()).requests).toEqual([expect.objectContaining({ licencieHasEmail: false })]);
  });

  it("licencieHasEmail est calculé à la lecture, pas figé à la création de la demande", async () => {
    state.licencies = [{ ...THOMAS, email: null }, { ...LEA }];
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    state.licencies = [{ ...THOMAS, email: "ajoutee.apres@example.test" }, { ...LEA }];
    const { body, requests } = await queue();
    expect(requests).toEqual([expect.objectContaining({ licencieHasEmail: true })]);
    expect(body).not.toContain("ajoutee.apres@example.test");
  });

  it("droits de la file inchangés : 401 sans session, 403 pour un coach, rien sur la fiche", async () => {
    await requestLink(THOMAS.id, { email: "thomas@example.test" });
    const anonymous = await app.request(`/v1/clubs/${CLUB_A.id}/table-assignments/public-access/claims`);
    expect(anonymous.status).toBe(401);
    currentUserId = "u-coach";
    const coach = await admin("");
    expect(coach.status).toBe(403);
    for (const res of [anonymous, coach]) expect(await res.text()).not.toContain("licencieHasEmail");
  });
});

describe("Réinitialisation admin — retour du club : \"sinon faut faire une demande admin\"", () => {
  it("après révocation, le token perd son accès ET le nom redevient choisissable", async () => {
    const token = await claim(THOMAS.id);

    // Révocation directe en base (équivalent du POST admin .../public-access/:licencieId/reset, testé côté modules/tables/routes.test.ts).
    state.publicTokens = state.publicTokens.map((t) => (t.licencie_id === THOMAS.id ? { ...t, revoked_at: new Date().toISOString() } : t));

    const meRes = await request(`/me?token=${token}`);
    expect(meRes.status).toBe(401);

    // Adresse enregistrée lors de la première demande : le nouveau lien repart à cette adresse.
    const reclaimRes = await requestLink(THOMAS.id, {});
    expect(reclaimRes.status).toBe(202);
    expect(sentEmails.at(-1)!.to).toEqual([`${THOMAS.id}@example.test`]);
  });
});

describe("Coach / admin du club depuis l'espace public — retour du club, 2026-10-02 : « désigner qui il veut et retirer, comme un admin général »", () => {
  const asCoach = () => {
    state.licencies = state.licencies.map((l) => (l.id === THOMAS.id ? { ...l, public_coach: true } : l));
  };
  const put = (token: string, role: string, body?: unknown) =>
    request(`/matches/${TARGET_MATCH.id}/table-assignments/${role}?token=${token}`, {
      method: "PUT",
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });

  it("/me expose tables.canManage : vrai pour un coach ou un admin, faux sinon", async () => {
    const leaToken = await claim(LEA.id);
    expect(((await (await request(`/me?token=${leaToken}`)).json()) as { tables: { canManage: boolean } }).tables.canManage).toBe(false);

    asCoach();
    const thomasToken = await claim(THOMAS.id);
    expect(((await (await request(`/me?token=${thomasToken}`)).json()) as { tables: { canManage: boolean } }).tables.canManage).toBe(true);

    state.licencies = state.licencies.map((l) => (l.id === LEA.id ? { ...l, public_admin: true } : l));
    expect(((await (await request(`/me?token=${leaToken}`)).json()) as { tables: { canManage: boolean } }).tables.canManage).toBe(true);
  });

  it("un coach désigne quelqu'un d'autre — et peut remplacer le titulaire (jamais le cas pour un licencié sans rôle)", async () => {
    asCoach();
    const coachToken = await claim(THOMAS.id);
    const leaToken = await claim(LEA.id);

    await put(leaToken, "SCORER");
    expect(state.tableAssignments[0]?.licencie_id).toBe(LEA.id);

    const res = await put(coachToken, "SCORER", { licencieId: THOMAS.id });
    expect(res.status).toBe(200);
    expect(state.tableAssignments).toEqual([expect.objectContaining({ role: "SCORER", licencie_id: THOMAS.id })]);

    const designate = await put(coachToken, "TIMEKEEPER", { licencieId: LEA.id });
    expect(designate.status).toBe(200);
    expect(state.tableAssignments.find((a) => a.role === "TIMEKEEPER")?.licencie_id).toBe(LEA.id);
  });

  it("403 TABLES_MANAGER_REQUIRED : un licencié sans rôle ne désigne jamais quelqu'un d'autre", async () => {
    const leaToken = await claim(LEA.id);
    const res = await put(leaToken, "SCORER", { licencieId: THOMAS.id });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("TABLES_MANAGER_REQUIRED");
    expect(state.tableAssignments).toHaveLength(0);
  });

  it("404 pour un licencié d'un autre club, même désigné par un coach", async () => {
    asCoach();
    state.licencies.push({ ...LEA, id: "licencie-autre-club", club_id: CLUB_B.id });
    const coachToken = await claim(THOMAS.id);
    const res = await put(coachToken, "SCORER", { licencieId: "licencie-autre-club" });
    expect(res.status).toBe(404);
    expect(state.tableAssignments).toHaveLength(0);
  });

  it("un coach retire l'affectation de quelqu'un d'autre", async () => {
    asCoach();
    const coachToken = await claim(THOMAS.id);
    const leaToken = await claim(LEA.id);
    await put(leaToken, "SCORER");

    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${coachToken}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(state.tableAssignments).toHaveLength(0);
  });

  it("suggestions : 200 pour un coach (mêmes sections que l'admin), 403 sans rôle", async () => {
    const leaToken = await claim(LEA.id);
    expect((await request(`/matches/${TARGET_MATCH.id}/table-suggestions?token=${leaToken}&role=SCORER`)).status).toBe(403);

    asCoach();
    const coachToken = await claim(THOMAS.id);
    const res = await request(`/matches/${TARGET_MATCH.id}/table-suggestions?token=${coachToken}&role=SCORER`);
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object).sort()).toEqual(["available", "recommended", "unavailable"]);
  });

  it("« pas besoin d'arbitre » : coach uniquement", async () => {
    const leaToken = await claim(LEA.id);
    const body = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ noRefereeNeeded: true }) };
    expect((await request(`/matches/${TARGET_MATCH.id}/referee-status?token=${leaToken}`, body)).status).toBe(403);
    expect(state.refereeOverrides).toHaveLength(0);

    asCoach();
    const coachToken = await claim(THOMAS.id);
    const res = await request(`/matches/${TARGET_MATCH.id}/referee-status?token=${coachToken}`, body);
    expect(res.status).toBe(200);
    expect(state.refereeOverrides).toEqual([expect.objectContaining({ match_id: TARGET_MATCH.id, no_referee_needed: true, created_by: null })]);
  });
});

describe("Coordinateur — retour du club, 2026-10-02 : mêmes droits qu'un admin sur les Tables et les dérogations officielles", () => {
  const asCoordinator = () => {
    state.licencies = state.licencies.map((l) => (l.id === THOMAS.id ? { ...l, public_coordinator: true } : l));
  };
  const createBody = { motif: "Gymnase indisponible", modifierDate: false, dateDerogation: null, modifierHoraire: true, horaire: "18:00", inverserRencontre: false, inverserEquipe: false };
  const post = (path: string, body: unknown) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("tables.canManage et désignation d'un autre licencié", async () => {
    asCoordinator();
    const token = await claim(THOMAS.id);
    expect(((await (await request(`/me?token=${token}`)).json()) as { tables: { canManage: boolean } }).tables.canManage).toBe(true);
    const res = await request(`/matches/${TARGET_MATCH.id}/table-assignments/SCORER?token=${token}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ licencieId: LEA.id }),
    });
    expect(res.status).toBe(200);
    expect(state.tableAssignments[0]?.licencie_id).toBe(LEA.id);
  });

  it("liste des dérogations FBI, création et réponse : 200 pour le coordinateur", async () => {
    asCoordinator();
    const token = await claim(THOMAS.id);
    expect((await request(`/derogations?token=${token}`)).status).toBe(200);

    const created = await post(`/matches/${TARGET_MATCH.id}/derogation/create?token=${token}`, createBody);
    expect(created.status).toBe(200);
    expect(fbiWrites.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ clubId: CLUB_A.id, matchId: TARGET_MATCH.id, horaire: "18:00", submittedBy: null }));

    const responded = await post(`/derogations/derog-1/respond?token=${token}`, { decision: "accepted" });
    expect(responded.status).toBe(200);
    expect(fbiWrites.respond).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ clubId: CLUB_A.id, derogationCheckId: "derog-1", decision: "accepted" }));
  });

  it("403 pour un licencié sans rôle (et pour un simple coach) — aucune écriture FBI", async () => {
    fbiWrites.create.mockClear();
    fbiWrites.respond.mockClear();
    state.licencies = state.licencies.map((l) => (l.id === LEA.id ? { ...l, public_coach: true } : l));
    for (const id of [THOMAS.id, LEA.id]) {
      const token = await claim(id);
      expect((await post(`/matches/${TARGET_MATCH.id}/derogation/create?token=${token}`, createBody)).status).toBe(403);
      expect((await post(`/derogations/derog-1/respond?token=${token}`, { decision: "accepted" })).status).toBe(403);
    }
    expect(fbiWrites.create).not.toHaveBeenCalled();
    expect(fbiWrites.respond).not.toHaveBeenCalled();
  });
});

describe("GET /v1/public/clubs/:clubSlug/table-leaderboard — visible de tous", () => {
  it("pour un membre du club : uniquement ce club, avec la photo (l'anonyme a la version réduite, voir public/exposure.test.ts)", async () => {
    const past = { ...TARGET_MATCH, id: "match-past", match_datetime: new Date(Date.now() - 86_400_000).toISOString() };
    state.matches = [past, { ...past, id: "match-b", club_id: CLUB_B.id }];
    // Majeur : un membre du club voit sa photo même hors de son équipe.
    state.licencies = [{ ...THOMAS, birth_date: "1990-01-01", photo_url: `https://x.supabase.co/storage/v1/object/public/licencie-photos/${CLUB_A.id}/${THOMAS.id}/p.webp` }, { ...LEA }];
    state.tableAssignments = [
      { id: "t1", club_id: CLUB_A.id, match_id: past.id, licencie_id: THOMAS.id, role: "SCORER", created_by: null },
      { id: "t2", club_id: CLUB_B.id, match_id: "match-b", licencie_id: LEA.id, role: "SCORER", created_by: null },
    ];

    const member = await claim(LEA.id, "lea@example.test");
    const res = await request("/table-leaderboard", { headers: { "x-personal-link-token": member } });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.totalDone).toBe(1);
    expect(body.entries).toEqual([
      { rank: 1, licencie: { id: THOMAS.id, firstName: "Thomas", lastName: "Martin", photoUrl: expect.stringContaining(`/object/sign/licencie-photos/${CLUB_A.id}/${THOMAS.id}/p.webp?token=`) }, done: 1, upcoming: 0, byRole: [{ role: "SCORER", count: 1 }] },
    ]);
  });
});

describe("App iOS : lien personnel et session d'appareil (docs/MOBILE_AUTH.md)", () => {
  async function appSession(token: string): Promise<string> {
    const res = await request("/auth/device-sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tokens: [token], platform: "ios" }) });
    expect(res.status).toBe(201);
    return ((await res.json()) as { sessionSecret: string }).sessionSecret;
  }

  it("« lien perdu ? » vers la même adresse : l'ancien lien est révoqué, mais l'app reste connectée", async () => {
    const first = await claim(THOMAS.id, "thomas@example.test");
    const secret = await appSession(first);
    state.publicTokens = state.publicTokens.map((t) => ({ ...t, created_at: new Date(Date.now() - 5 * 60_000).toISOString() }));

    expect((await requestLink(THOMAS.id, {})).status).toBe(202);
    expect((await request(`/me?token=${first}`)).status).toBe(401);
    expect((await request("/me", { headers: { authorization: `Bearer ${secret}` } })).status).toBe(200);
  });

  it("AUTH_LINK_CODES=1 : l'email porte un code à usage unique, jamais le jeton permanent", async () => {
    process.env.AUTH_LINK_CODES = "1";
    resetEnvCacheForTests();
    try {
      state.licencies = state.licencies.map((l) => (l.id === LEA.id ? { ...l, email: "lea@example.test" } : l));
      expect((await requestLink(LEA.id, {})).status).toBe(202);
      const text = sentEmails.at(-1)!.text;
      expect(text).not.toMatch(/[?&]token=/);
      const code = /\/public\/club-a\/connexion\/code\/([A-Za-z0-9_-]+)/.exec(text)?.[1];
      expect(code).toBeTruthy();
      // Le web échange le code (POST) contre le lien personnel de sa session ; une seule fois.
      const exchange = await request("/auth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, platform: "web" }) });
      const body = (await exchange.json()) as { tokens: string[]; redirectPath: string };
      expect(body.redirectPath).toBe("/public/club-a/tables");
      expect((await request(`/me?token=${body.tokens[0]}`)).status).toBe(200);
      const again = await request("/auth/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, platform: "web" }) });
      expect(again.status).toBe(400);
    } finally {
      delete process.env.AUTH_LINK_CODES;
      resetEnvCacheForTests();
    }
  });
});
