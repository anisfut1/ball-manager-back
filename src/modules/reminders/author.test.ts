import { beforeEach, describe, expect, it } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeClubSupabaseState } from "../../test-support/fake-club-supabase.js";
import { recordReminder, reminderStatus } from "./service.js";

/** Auteur d'une relance : prénom de la fiche du TITULAIRE du compte, jamais d'une fiche simplement liée. Données fictives. */
const CLUB = "aaaaaaaa-0000-4000-8000-000000000000";
const SUBJECT = "bbbbbbbb-0000-4000-8000-000000000001";
const LINA = "44444444-4444-4444-8444-000000000001";
const HOLDER = "44444444-4444-4444-8444-000000000009";
const CHILD = "44444444-4444-4444-8444-000000000008";
const U_HOLDER = "99999999-9999-4999-8999-000000000001";
const U_PARENT = "99999999-9999-4999-8999-000000000002";
const U_PROFILE = "99999999-9999-4999-8999-000000000003";
const U_MAIL = "99999999-9999-4999-8999-000000000004";
const U_NOTHING = "99999999-9999-4999-8999-000000000005";
const T0 = new Date("2026-12-10T10:00:00.000Z");

let state: FakeClubSupabaseState;
const db = () => buildFakeClubSupabase(state);
const subject = { clubId: CLUB, subjectType: "club_poll" as const, subjectId: SUBJECT };
const lic = (id: string, firstName: string) => ({ id, club_id: CLUB, first_name: firstName, last_name: "Z", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: null }) as never;

/** Une relance par compte, à 13 h d'écart (la règle des 12 h joue sur le sujet). */
async function authorOf(userId: string): Promise<{ kind: string; firstName: string | null } | null> {
  state.responseReminders = [];
  await recordReminder(db(), { ...subject, licencieIds: [LINA], sentByUserId: userId, now: T0 });
  return (await reminderStatus(db(), subject, new Date(T0.getTime() + 3_600_000))).history[0]!.by;
}

beforeEach(() => {
  state = makeFakeClubSupabaseState({
    licencies: [lic(HOLDER, "Karim"), lic(CHILD, "Enfantsentinelle"), lic(LINA, "Lina")],
    memberships: [
      { id: "m1", club_id: CLUB, user_id: U_HOLDER, status: "active", licencie_id: HOLDER },
      { id: "m2", club_id: CLUB, user_id: U_PARENT, status: "active", licencie_id: null },
      { id: "m3", club_id: CLUB, user_id: U_PROFILE, status: "active", licencie_id: null },
      { id: "m4", club_id: CLUB, user_id: U_MAIL, status: "active", licencie_id: null },
      { id: "m5", club_id: CLUB, user_id: U_NOTHING, status: "active", licencie_id: null },
    ],
  });
  state.accountLinks.push({ id: "l1", club_id: CLUB, user_id: U_PARENT, licencie_id: CHILD, status: "active", source: "invite" } as never);
  state.profiles.push({ user_id: U_PROFILE, display_name: "Sonia Martin" }, { user_id: U_MAIL, display_name: "sonia@example.test" }, { user_id: U_PARENT, display_name: null });
});

describe("auteur d'une relance envoyée par un compte", () => {
  it("prénom de la fiche du titulaire (membership du même club)", async () => {
    expect(await authorOf(U_HOLDER)).toEqual({ kind: "user", firstName: "Karim" });
  });

  it("un parent dont l'enfant est lié : jamais le prénom de l'enfant", async () => {
    const by = await authorOf(U_PARENT);
    expect(by).toEqual({ kind: "user", firstName: null });
    expect(JSON.stringify(by)).not.toContain("Enfantsentinelle");
  });

  it("sans fiche de titulaire : premier mot du nom d'affichage", async () => {
    expect(await authorOf(U_PROFILE)).toEqual({ kind: "user", firstName: "Sonia" });
  });

  it("un nom d'affichage qui est une adresse e-mail n'est jamais un prénom", async () => {
    expect((await authorOf(U_MAIL))!.firstName).toBeNull();
  });

  it("rien de trouvé : null", async () => {
    expect(await authorOf(U_NOTHING)).toEqual({ kind: "user", firstName: null });
  });

  it("la fiche qui a relancé l'emporte sur le titulaire du compte", async () => {
    state.responseReminders = [];
    await recordReminder(db(), { ...subject, licencieIds: [LINA], sentByUserId: U_HOLDER, sentByLicencieId: LINA, now: T0 });
    expect((await reminderStatus(db(), subject, T0)).history[0]!.by).toEqual({ kind: "user", firstName: "Lina" });
  });
});
