import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import type { PushSender } from "./apns.js";
import { runReminders } from "./reminders.js";
import { setPushSenderFactoryForTests } from "./service.js";

/** Rappel automatique d'un sondage : voix du coach pour un sondage d'équipe, texte du club sinon. Données fictives. */
let state: FakeClubSupabaseState;
const db = () => buildFakeClubSupabase(state);

const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", slug: "club-a", name: "Club A", short_name: null, logo_url: null, accent_color: null, timezone: "Europe/Paris", status: "active" as const, ffbb_club_id: "A1", ffbb_enabled: true, ffbb_next_sync_at: null };
const U15 = "11111111-1111-4111-8111-000000000015";
const HUGO = "44444444-4444-4444-8444-000000000002";
const CREATOR = "44444444-4444-4444-8444-0000000000c1";
const POLL = "99999999-9999-4999-8999-000000000001";
const NOW = new Date("2026-12-04T11:00:00.000Z");
const outbox = () => state.notificationOutbox as { kind: string; dedupe_key: string; licencie_ids: string[]; title: string; body: string }[];

/** Le créateur du sondage est aussi destinataire joignable et n'a pas répondu. */
function seedWithCreator(scope: "club" | "team") {
  seed(scope);
  state.clubPolls[0]!.created_by_licencie_id = CREATOR;
  state.clubPollRecipients.push({ poll_id: POLL, club_id: CLUB.id, licencie_id: CREATOR, category: null, team_id: null, reachable: true });
}

function seed(scope: "club" | "team") {
  state.clubPolls.push({
    id: POLL, club_id: CLUB.id, scope, question: "QUESTION-SENTINELLE ?", details: "DETAIL-SENTINELLE", answer_type: "single", audience_type: scope === "team" ? "teams" : "all", audience_categories: [], audience_no_category: false, audience_team_ids: scope === "team" ? [U15] : [],
    status: "sent", results_visibility: "staff", auto_remind: true, closes_at: new Date(NOW.getTime() + 24 * 3_600_000).toISOString(), sent_at: new Date(NOW.getTime() - 24 * 3_600_000).toISOString(), closed_at: null, created_at: NOW.toISOString(), updated_at: NOW.toISOString(), targeted_count: 1, reachable_count: 1,
  });
  state.clubPollRecipients.push({ poll_id: POLL, club_id: CLUB.id, licencie_id: HUGO, category: null, team_id: scope === "team" ? U15 : null, reachable: true });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state = makeFakeClubSupabaseState({
    clubs: [{ ...CLUB }],
    teams: [{ id: U15, club_id: CLUB.id, name: "U15", sexe: "F", active: true }],
    licencies: [{ id: HUGO, club_id: CLUB.id, first_name: "Hugo", last_name: "MARTIN", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: U15 } as FakeLicencieRow],
  });
  const sender: PushSender = { send: async () => ({ ok: true }), close: () => {} };
  setPushSenderFactoryForTests(() => sender);
});
afterEach(() => vi.useRealTimers());

describe("rappel automatique d'un sondage", () => {
  it("sondage d'équipe : « Ton coach attend ta réponse à un sondage. », jamais la question", async () => {
    seed("team");
    await runReminders(db());
    const [n] = outbox().filter((o) => o.dedupe_key === `poll-auto:${POLL}`);
    expect(n).toMatchObject({ kind: "POLL_REMINDER", title: "Réponse attendue", body: "Ton coach attend ta réponse à un sondage.", licencie_ids: [HUGO] });
    expect(JSON.stringify(outbox())).not.toMatch(/SENTINELLE/);
  });

  it("sondage du club : texte inchangé, jamais la question", async () => {
    seed("club");
    await runReminders(db());
    const [n] = outbox().filter((o) => o.dedupe_key === `poll-auto:${POLL}`);
    expect(n).toMatchObject({ kind: "POLL_REMINDER", title: "Réponse attendue", body: "Le club attend ta réponse à un sondage." });
    expect(JSON.stringify(outbox())).not.toMatch(/SENTINELLE/);
  });

  it("sondage d'équipe : le créateur, destinataire sans réponse, n'est jamais relancé", async () => {
    seedWithCreator("team");
    await runReminders(db());
    const [n] = outbox().filter((o) => o.dedupe_key === `poll-auto:${POLL}`);
    expect(n!.licencie_ids).toEqual([HUGO]);
    expect(state.responseReminders[0]).toMatchObject({ automatic: true, licencie_ids: [HUGO] });
  });

  it("sondage d'équipe dont le créateur est seul sans réponse : aucune relance", async () => {
    seedWithCreator("team");
    state.clubPollResponses.push({ poll_id: POLL, club_id: CLUB.id, licencie_id: HUGO, option_ids: [], text_answer: null, answered_at: NOW.toISOString() });
    await runReminders(db());
    expect(outbox().filter((o) => o.dedupe_key === `poll-auto:${POLL}`)).toEqual([]);
  });

  it("sondage du club : le créateur, destinataire sans réponse, est relancé comme les autres", async () => {
    seedWithCreator("club");
    await runReminders(db());
    const [n] = outbox().filter((o) => o.dedupe_key === `poll-auto:${POLL}`);
    expect([...n!.licencie_ids].sort()).toEqual([HUGO, CREATOR].sort());
  });
});
