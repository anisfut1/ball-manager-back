import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { resetRateLimits } from "../../security/rate-limit.js";
import type { PollPublicDetailDto } from "../../contracts/polls.js";

/** `resultsVisibility` dans le détail public d'un sondage et dans la réponse de /respond. Données fictives. */
let state: FakeClubSupabaseState;

vi.mock("../../auth/jwt.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/jwt.js")>();
  return { ...actual, verifyAccessToken: vi.fn(async (token: string) => ({ id: token.replace(/^jwt-/, ""), email: "parent@example.test", emailConfirmed: true })) };
});
vi.mock("../../db/client.js", () => ({
  createUserSupabaseClient: () => buildFakeClubSupabase(state),
  createServiceSupabaseClient: () => buildFakeClubSupabase(state),
  createAnonSupabaseClient: () => ({}),
}));
vi.mock("../push/service.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../push/service.js")>()), notify: vi.fn(async () => undefined) }));

const { app } = await import("../../app.js");

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const K1 = "66666666-6666-4666-8666-000000000001";
const OPTION = "88888888-8888-4888-8888-000000000001";
const NOW = new Date("2026-10-05T08:00:00.000Z");
const poll = (n: number) => `99999999-9999-4999-8999-00000000000${n}`;

const send = (path: string, body: unknown) =>
  app.request(`/v1/public/clubs/club-a${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer jwt-parent" }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetRateLimits();
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB }],
    licencies: [{ id: K1, club_id: CLUB.id, first_name: "Kid1", last_name: "Martin", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: null } as FakeLicencieRow],
    accountLinks: [{ id: "l1", club_id: CLUB.id, user_id: "parent", licencie_id: K1, status: "active", source: "personal_link", created_at: "2026-01-01T00:00:00Z" }],
  } as Partial<FakeClubSupabaseState>);
  for (const [n, visibility] of [[1, "staff"], [2, "respondents"]] as const) {
    state.clubPolls.push({ id: poll(n), club_id: CLUB.id, scope: "club", question: "Quel jour ?", details: null, answer_type: "single", audience_type: "all", audience_categories: [], audience_no_category: false, audience_team_ids: [], status: "sent", results_visibility: visibility, auto_remind: true, closes_at: "2026-10-15T08:00:00.000Z", sent_at: "2026-10-04T08:00:00.000Z", closed_at: null, created_at: "2026-10-03T08:00:00.000Z", updated_at: "2026-10-03T08:00:00.000Z" });
    state.clubPollOptions.push({ id: `${OPTION.slice(0, -1)}${n}`, poll_id: poll(n), club_id: CLUB.id, position: 0, label: "Vendredi" });
    state.clubPollRecipients.push({ poll_id: poll(n), club_id: CLUB.id, licencie_id: K1, category: null, team_id: null, reachable: true });
  }
});
afterEach(() => vi.useRealTimers());

describe("resultsVisibility du détail public", () => {
  it.each([[1, "staff"], [2, "respondents"]] as const)("détail : resultsVisibility = %s (sondage n°%i)", async (n, expected) => {
    const res = await send(`/polls/${poll(n)}`, { tokens: [`as:${K1}`] });
    expect(res.status).toBe(200);
    const body = (await res.json()) as PollPublicDetailDto;
    expect(body.resultsVisibility).toBe(expected);
    expect(body.results).toBeNull();
  });

  it("la réponse de /respond le porte aussi, et results suit toujours la règle d'avant", async () => {
    for (const [n, expected] of [[1, "staff"], [2, "respondents"]] as const) {
      const res = await send(`/polls/${poll(n)}/respond`, { tokens: [`as:${K1}`], licencieId: K1, optionIds: [`${OPTION.slice(0, -1)}${n}`] });
      expect(res.status).toBe(200);
      const body = (await res.json()) as PollPublicDetailDto;
      expect(body.resultsVisibility).toBe(expected);
      expect(body.results === null).toBe(expected === "staff");
    }
  });
});
