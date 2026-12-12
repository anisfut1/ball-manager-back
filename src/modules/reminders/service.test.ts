import { beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../../api-error.js";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { REMINDER_MAX, normalizeReminderMessage, recordReminder, reminderBlock, reminderDedupeKey, reminderStatus } from "./service.js";

const CLUB = "aaaaaaaa-0000-4000-8000-000000000000";
const SUBJECT = "bbbbbbbb-0000-4000-8000-000000000001";
const OTHER = "bbbbbbbb-0000-4000-8000-000000000002";
const LINA = "44444444-4444-4444-8444-000000000001";
const COACH = "44444444-4444-4444-8444-000000000009";
const USER = "99999999-9999-4999-8999-999999999999";
const H = 3_600_000;
const T0 = new Date("2026-12-10T10:00:00.000Z");
const at = (hours: number) => new Date(T0.getTime() + hours * H);

let state: FakeClubSupabaseState;
const db = () => buildFakeClubSupabase(state);
const subject = { clubId: CLUB, subjectType: "club_poll" as const, subjectId: SUBJECT };
const send = (now: Date, extra: Partial<Parameters<typeof recordReminder>[1]> = {}) => recordReminder(db(), { ...subject, licencieIds: [LINA], sentByUserId: USER, now, ...extra });
const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
};

beforeEach(() => {
  state = makeFakeClubSupabaseState({
    licencies: [
      { id: COACH, club_id: CLUB, first_name: "Karim", last_name: "Z", license_number: null, birth_date: null, email: "karim@example.test", phone: "0600000000", photo_url: null, active: true, team_id: null } as never,
    ],
  });
});

describe("reminderStatus", () => {
  it("sans relance : rien d'utilisé, aucune attente", async () => {
    expect(await reminderStatus(db(), subject, T0)).toEqual({ used: 0, max: 3, nextAllowedAt: null, history: [] });
  });

  it("historique : plus récente d'abord, auteur (prénom seul), effectif, message ; automatique sans auteur", async () => {
    await send(at(0), { sentByUserId: null, sentByLicencieId: COACH, message: "  Merci de répondre  " });
    await send(at(13), { licencieIds: [LINA, COACH], sentByUserId: USER, sentByLicencieId: COACH });
    await send(at(26), { automatic: true, sentByUserId: null, sentByLicencieId: null, message: "ignoré" });
    const status = await reminderStatus(db(), subject, at(27));
    expect(status.used).toBe(3);
    expect(status.history.map((h) => [h.at, h.automatic, h.count])).toEqual([[at(26).toISOString(), true, 1], [at(13).toISOString(), false, 2], [at(0).toISOString(), false, 1]]);
    expect(status.history[0]!.by).toBeNull();
    expect(status.history[0]!.message).toBeNull();
    expect(status.history[1]!.by).toEqual({ kind: "user", firstName: "Karim" });
    expect(status.history[2]).toMatchObject({ by: { kind: "licencie", firstName: "Karim" }, message: "Merci de répondre" });
    // Jamais d'e-mail ni de téléphone dans l'historique.
    expect(JSON.stringify(status)).not.toMatch(/karim@|0600000000/);
  });

  it("un sujet n'en voit pas un autre, ni un autre type", async () => {
    await send(at(0));
    await recordReminder(db(), { ...subject, subjectId: OTHER, licencieIds: [LINA], sentByUserId: USER, now: at(0) });
    await recordReminder(db(), { ...subject, subjectType: "training", licencieIds: [LINA], sentByUserId: USER, now: at(0) });
    expect((await reminderStatus(db(), subject, at(1))).used).toBe(1);
  });

  it("`since` ignore les relances antérieures (nouvel envoi de convocation)", async () => {
    await send(at(0));
    expect((await reminderStatus(db(), { ...subject, since: at(5).toISOString() }, at(6))).used).toBe(0);
    expect((await reminderStatus(db(), { ...subject, since: at(0).toISOString() }, at(6))).used).toBe(1);
    await send(at(6), { since: at(5).toISOString() });
  });

  it("nextAllowedAt : 12 h après la dernière, puis plus rien à attendre", async () => {
    await send(at(0));
    expect((await reminderStatus(db(), subject, at(5))).nextAllowedAt).toBe(at(12).toISOString());
    expect((await reminderStatus(db(), subject, at(12))).nextAllowedAt).toBeNull();
  });
});

describe("recordReminder", () => {
  it("insère la ligne (created_at = now), message vide → null", async () => {
    const row = await send(at(0), { message: "   ", teamId: "cccccccc-0000-4000-8000-000000000001" });
    expect(state.responseReminders).toHaveLength(1);
    expect(state.responseReminders[0]).toMatchObject({ id: row.id, club_id: CLUB, subject_type: "club_poll", subject_id: SUBJECT, team_id: "cccccccc-0000-4000-8000-000000000001", automatic: false, sent_by_user_id: USER, licencie_ids: [LINA], message: null, created_at: at(0).toISOString() });
    expect(row.message).toBeNull();
  });

  it("12 h minimum : 409 REMIND_TOO_SOON avec nextAllowedAt dans les détails", async () => {
    await send(at(0));
    const error = await failure(send(at(11.9)));
    expect(error).toMatchObject({ status: 409, code: "REMIND_TOO_SOON", details: { nextAllowedAt: at(12).toISOString() } });
    expect(state.responseReminders).toHaveLength(1);
    await send(at(12));
    expect(state.responseReminders).toHaveLength(2);
  });

  it("3 au plus, automatiques comprises : la 4e est refusée", async () => {
    await send(at(0));
    await send(at(12), { automatic: true, sentByUserId: null });
    await send(at(24));
    expect(await failure(send(at(40)))).toMatchObject({ status: 409, code: "REMIND_LIMIT_REACHED" });
    expect(state.responseReminders).toHaveLength(REMINDER_MAX);
  });

  it("automatique : ni auteur ni message conservés", async () => {
    await send(at(0), { automatic: true, sentByUserId: USER, message: "x" });
    expect(state.responseReminders[0]).toMatchObject({ automatic: true, sent_by_user_id: null, sent_by_licencie_id: null, message: null });
  });
});

describe("utilitaires", () => {
  it("normalizeReminderMessage : trim, vide → null", () => {
    expect(normalizeReminderMessage("  a  ")).toBe("a");
    expect(normalizeReminderMessage(" \n ")).toBeNull();
    expect(normalizeReminderMessage(undefined)).toBeNull();
    expect(normalizeReminderMessage(null)).toBeNull();
  });
  it("dedupeKey : reminder:<id de la ligne>", () => {
    expect(reminderDedupeKey("abc")).toBe("reminder:abc");
  });
  it("reminderBlock : quota avant délai", async () => {
    expect(reminderBlock({ used: 3, max: 3, nextAllowedAt: at(5).toISOString(), history: [] }, at(1))).toBe("limit");
    expect(reminderBlock({ used: 1, max: 3, nextAllowedAt: at(5).toISOString(), history: [] }, at(1))).toBe("too_soon");
    expect(reminderBlock({ used: 1, max: 3, nextAllowedAt: at(5).toISOString(), history: [] }, at(5))).toBeNull();
  });
});
