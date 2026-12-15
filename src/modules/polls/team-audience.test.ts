import { describe, expect, it } from "vitest";
import { buildFakeClubSupabase, makeFakeClubSupabaseState, type FakeLicencieRow } from "../../test-support/fake-club-supabase.js";
import { trainingRosters } from "../reminders/training.js";
import type { Person } from "./service.js";
import { teamPollAudience } from "./team-service.js";

/** Destinataires d'un sondage d'équipe (lot 8a). Données fictives. */
const A = "11111111-1111-4111-8111-00000000000a";
const B = "11111111-1111-4111-8111-00000000000b";
const C = "11111111-1111-4111-8111-00000000000c";

const person = (id: string, teamId: string | null, coachedTeamIds: string[] = []): Person => ({ id, firstName: id, lastName: "X", teamId, category: null, staff: coachedTeamIds.length > 0, isStaff: false, isCoach: coachedTeamIds.length > 0, coachedTeamIds });
const ids = (people: readonly Person[]) => people.map((p) => p.id);

describe("teamPollAudience", () => {
  it("un joueur de l'équipe visée", () => {
    expect(ids(teamPollAudience([person("joueur", A), person("autre", B)], [A]))).toEqual(["joueur"]);
  });

  it("un coach dont l'équipe principale est l'équipe visée", () => {
    expect(ids(teamPollAudience([person("coach-joueur", A, [A])], [A]))).toEqual(["coach-joueur"]);
  });

  it("un coach rattaché à une autre équipe (ou à aucune) mais qui coache l'équipe visée", () => {
    const people = [person("coach-b", B, [A]), person("coach-sans-equipe", null, [A]), person("coach-c", C, [C])];
    expect(ids(teamPollAudience(people, [A]))).toEqual(["coach-b", "coach-sans-equipe"]);
  });

  it("le même licencié trouvé par les deux voies n'est compté qu'une fois", () => {
    expect(ids(teamPollAudience([person("les-deux", A, [A, B])], [A, B]))).toEqual(["les-deux"]);
  });

  it("deux équipes visées : union des deux", () => {
    const people = [person("a", A), person("b", B), person("c", C), person("coach-c-de-a", C, [A])];
    expect(ids(teamPollAudience(people, [A, B]))).toEqual(["a", "b", "coach-c-de-a"]);
  });

  it("personne sans équipe ni coaching : exclu ; la fiche de chacun reste la sienne", () => {
    const people = [person("sans", null), person("coach-b", B, [A])];
    const out = teamPollAudience(people, [A]);
    expect(out).toEqual([people[1]]);
    expect(out[0]!.teamId).toBe(B);
  });
});

describe("loadPeople : seuls les licenciés actifs, coach = lien personnel", () => {
  it("un licencié inactif est exclu ; coached_team_ids est ignoré sans public_coach", async () => {
    const { loadPeople } = await import("./service.js");
    const club = "aaaaaaaa-0000-0000-0000-000000000000";
    const row = (id: string, extra: Record<string, unknown>) => ({ id, club_id: club, first_name: id, last_name: "X", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: null, ...extra }) as FakeLicencieRow;
    const state = makeFakeClubSupabaseState({
      licencies: [row("actif", { team_id: A }), row("inactif", { team_id: A, active: false }), row("coach", { public_coach: true, coached_team_ids: [A] }), row("pas-coach", { public_coach: false, coached_team_ids: [A] })],
    });
    const people = await loadPeople(buildFakeClubSupabase(state), club, new Map());
    expect(ids(teamPollAudience(people, [A]))).toEqual(["actif", "coach"]);
  });
});

describe("trainingRosters : non-régression (les entraînements excluent toujours les coachs)", () => {
  it("un coach-joueur de l'équipe est exclu de l'effectif d'entraînement ; un coach d'une autre équipe aussi", async () => {
    const club = "aaaaaaaa-0000-0000-0000-000000000000";
    const row = (id: string, extra: Record<string, unknown>) => ({ id, club_id: club, first_name: id, last_name: "X", license_number: null, birth_date: null, email: null, phone: null, photo_url: null, active: true, team_id: null, ...extra }) as FakeLicencieRow;
    const state = makeFakeClubSupabaseState({
      licencies: [row("joueur", { team_id: A }), row("coach-joueur", { team_id: A, public_coach: true, coached_team_ids: [A] }), row("coach-b", { team_id: B, public_coach: true, coached_team_ids: [A] })],
    });
    const rosters = await trainingRosters(buildFakeClubSupabase(state), club, [A]);
    expect((rosters.get(A) ?? []).map((p) => p.id)).toEqual(["joueur"]);
  });
});
