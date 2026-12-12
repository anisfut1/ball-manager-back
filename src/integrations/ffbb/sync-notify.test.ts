import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedMatch, FfbbClubSnapshot } from "./types.js";

const notifyMatchChange = vi.fn(async (..._args: unknown[]) => {});
const notifyMatchResult = vi.fn(async (..._args: unknown[]) => {});
vi.mock("../../modules/push/hooks.js", () => ({
  notifyMatchChange: (...args: unknown[]) => notifyMatchChange(...args),
  notifyMatchResult: (...args: unknown[]) => notifyMatchResult(...args),
}));

const { syncFfbb } = await import("./sync.js");

/**
 * Orchestration `syncFfbb` avec un Supabase simulé minimal : on ne vérifie que
 * l'appel aux notifications de changement de match (données fictives).
 */
const CLUB = { id: "aaaaaaaa-0000-0000-0000-000000000000", ffbbClubId: "A1" };
const TEAM_ID = "team-1";
const MATCH_ID = "match-1";

interface Tables {
  existingMatch: Record<string, unknown> | null;
}

function fakeSupabase(tables: Tables) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = {
    from(table: string) {
      let op = "select";
      const result = () => {
        if (table === "sync_runs" && op === "insert") return { data: { id: "run-1" }, error: null };
        if (table === "competitions") return { data: { id: "comp-1", ffbb_competition_id: "c1" }, error: null };
        if (table === "teams") return { data: { id: TEAM_ID }, error: null };
        if (table === "matches" && op === "select") return { data: tables.existingMatch, error: null };
        if (table === "matches" && op === "upsert") return { data: { id: MATCH_ID }, error: null };
        return { data: null, error: null };
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: any = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === "then") return (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve);
            if (prop === "single" || prop === "maybeSingle") return () => Promise.resolve(result());
            return (..._a: unknown[]) => {
              if (prop === "select" && op !== "select") return chain;
              if (["select", "upsert", "insert", "update", "delete"].includes(prop)) op = prop;
              return chain;
            };
          },
        },
      );
      return chain;
    },
  };
  return supabase;
}

const baseMatch: NormalizedMatch = {
  ffbbId: "900",
  uniqueKey: null,
  gsId: null,
  numero: "12",
  numeroJournee: "3",
  competitionFfbbId: "c1",
  poolFfbbId: null,
  ourEngagementFfbbId: "e1",
  isHome: true,
  opponentName: "ADVERSAIRE",
  opponentOrganismeFfbbId: null,
  opponentLogoUrl: null,
  matchDateTime: "2099-01-17T12:00:00.000Z",
  scoreHome: null,
  scoreAway: null,
  status: "scheduled",
  venue: null,
  raw: null,
};

function provider(match: NormalizedMatch) {
  const snapshot: FfbbClubSnapshot = {
    organisme: { ffbbId: "o1", name: "CLUB", logoUrl: null } as FfbbClubSnapshot["organisme"],
    engagements: [{ ffbbId: "e1", name: "EQUIPE", numeroEquipe: "1", competitionFfbbId: "c1", poolFfbbId: null, organismeFfbbId: "o1", raw: null }],
    competitions: [
      { ffbbId: "c1", name: "U15 F", code: null, sexe: "F", typeCompetition: null, categoryCode: "U15", categoryLabel: "U15", phaseCode: null, liveStat: false, emarqueV2: false, publicationInternet: true, season: "2026-2027", parentCompetitionFfbbId: null, raw: null },
    ],
    pools: [],
    matches: [match],
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { fetchClubSnapshot: async () => snapshot } as any;
}

const existing = (overrides: Record<string, unknown> = {}) => ({
  id: MATCH_ID,
  club_id: CLUB.id,
  ffbb_match_id: "900",
  team_id: TEAM_ID,
  match_datetime: "2099-01-17T09:00:00.000Z",
  venue_raw_label: null,
  opponent_name: "ADVERSAIRE",
  score_home: null,
  score_away: null,
  status: "scheduled",
  emarque_status: "not_applicable",
  ...overrides,
});

describe("syncFfbb → notifyMatchChange", () => {
  beforeEach(() => {
    notifyMatchChange.mockClear();
    notifyMatchResult.mockClear();
  });

  it("un match futur « scheduled » dont la date change déclenche notifyMatchChange avec la différence de date", async () => {
    const result = await syncFfbb(fakeSupabase({ existingMatch: existing() }), provider(baseMatch), CLUB);
    expect(result.status).toBe("success");
    expect(result.stats.matchesUpdated).toBe(1);
    expect(notifyMatchChange).toHaveBeenCalledTimes(1);
    const [, input] = notifyMatchChange.mock.calls[0] as [unknown, { clubId: string; matchId: string; teamId: string; status: string; matchDatetime: string; syncRunId: string; diffs: { field: string; newValue: string }[] }];
    expect(input).toMatchObject({ clubId: CLUB.id, matchId: MATCH_ID, teamId: TEAM_ID, status: "scheduled", matchDatetime: "2099-01-17T12:00:00.000Z", syncRunId: "run-1" });
    expect(input.diffs).toEqual([expect.objectContaining({ field: "match_datetime", newValue: "2099-01-17T12:00:00.000Z" })]);
  });

  it("transmet l'ancienne valeur, l'adversaire et la salle pour le texte de la notification", async () => {
    await syncFfbb(fakeSupabase({ existingMatch: existing() }), provider({ ...baseMatch, venue: { ffbbId: null, name: "GYMNASE A", address: null, raw: null } }), CLUB);
    const [, input] = notifyMatchChange.mock.calls[0] as [unknown, { opponentName: string | null; venueLabel: string | null; diffs: { field: string; oldValue: string | null }[] }];
    expect(input.opponentName).toBe("ADVERSAIRE");
    expect(input.venueLabel).toContain("GYMNASE A");
    expect(input.diffs.find((d) => d.field === "match_datetime")?.oldValue).toBe("2099-01-17T09:00:00.000Z");
  });

  it("aucun changement : pas de notification", async () => {
    await syncFfbb(fakeSupabase({ existingMatch: existing({ match_datetime: "2099-01-17T12:00:00.000Z" }) }), provider(baseMatch), CLUB);
    expect(notifyMatchChange).not.toHaveBeenCalled();
  });

  it("match nouvellement créé : pas de notification", async () => {
    const result = await syncFfbb(fakeSupabase({ existingMatch: null }), provider(baseMatch), CLUB);
    expect(result.stats.matchesCreated).toBe(1);
    expect(notifyMatchChange).not.toHaveBeenCalled();
  });
});
