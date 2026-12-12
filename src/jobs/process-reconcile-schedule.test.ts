import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FbiJobRow } from "../db/types.js";
import type { ScheduleDiscrepancyInput } from "../integrations/fbi/schedule-reconciliation.js";

vi.mock("../integrations/fbi/browser-client.js", () => ({ BrowserFbiClient: class {} }));
vi.mock("../integrations/fbi/browser-launcher.js", () => ({ launchServerlessBrowser: vi.fn() }));
vi.mock("../integrations/fbi/credentials-store.js", () => ({ getFbiCredentials: vi.fn() }));

const { reconcile } = vi.hoisted(() => ({ reconcile: vi.fn() }));
vi.mock("../integrations/fbi/schedule-reconciliation.js", () => ({ reconcileFbiSchedule: reconcile }));

const { notify } = vi.hoisted(() => ({ notify: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("../modules/push/service.js", () => ({ notify }));

const { processReconcileScheduleJob } = await import("./process-reconcile-schedule.js");

/**
 * Rapprochement FBI : ce qu'il écrit en base ne change pas, et chaque match
 * corrigé produit UNE notification (la vraie `notifyMatchChange` tourne, seul
 * l'envoi `notify` est espionné). Supabase simulé, données fictives.
 */
const CLUB_ID = "aaaaaaaa-0000-0000-0000-000000000000";
const TEAM_ID = "11111111-1111-4111-8111-000000000015";

interface FakeMatch {
  id: string;
  numero: string;
  match_datetime: string | null;
  venue_raw_label: string | null;
  status: string;
  competition_id: string | null;
  team_id: string | null;
  opponent_name: string | null;
}

const futureMatch = (overrides: Partial<FakeMatch> = {}): FakeMatch => ({
  id: "m1",
  numero: "12",
  match_datetime: "2099-03-28T09:00:00.000Z",
  venue_raw_label: "GYMNASE A",
  status: "scheduled",
  competition_id: null,
  team_id: TEAM_ID,
  opponent_name: "BASKET XYZ",
  ...overrides,
});

function fakeSupabase(matches: FakeMatch[], options: { failClubsRead?: boolean } = {}) {
  const matchUpdates: { id: unknown; patch: Record<string, unknown> }[] = [];
  const jobUpdates: Record<string, unknown>[] = [];
  const discrepancyWrites: { op: string; row: unknown }[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supabase: any = {
    from(table: string) {
      let op = "select";
      let payload: unknown = null;
      const filters: Record<string, unknown> = {};
      const result = () => {
        if (table === "matches" && op === "select") return { data: matches, error: null };
        if (table === "matches" && op === "update") {
          matchUpdates.push({ id: filters.id, patch: payload as Record<string, unknown> });
          return { data: null, error: null };
        }
        if (table === "fbi_jobs" && op === "update") jobUpdates.push(payload as Record<string, unknown>);
        if (table === "fbi_schedule_discrepancies" && op !== "select") discrepancyWrites.push({ op, row: payload });
        if (table === "clubs") {
          if (options.failClubsRead) throw new Error("lecture impossible");
          return { data: { timezone: "Europe/Paris" }, error: null };
        }
        if (table === "teams") return { data: { name: "U15", sexe: "F" }, error: null };
        if (table === "matches") return { data: null, error: null };
        return { data: [], error: null };
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const chain: any = new Proxy(
        {},
        {
          get(_t, prop: string) {
            if (prop === "then") return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve().then(result).then(resolve, reject);
            if (prop === "single" || prop === "maybeSingle") return () => Promise.resolve().then(result);
            return (...args: unknown[]) => {
              if (["select", "insert", "update", "upsert", "delete"].includes(prop)) {
                if (prop !== "select" || op === "select") op = prop;
                if (prop !== "select") payload = args[0];
              } else if (prop === "eq") filters[String(args[0])] = args[1];
              return chain;
            };
          },
        },
      );
      return chain;
    },
  };
  return { supabase, matchUpdates, jobUpdates, discrepancyWrites };
}

const job = { id: "job-1", club_id: CLUB_ID, type: "reconcile_schedule", attempt_count: 1, max_attempts: 6 } as FbiJobRow;
const shared = { client: { fetchScheduleRows: async () => [] }, session: {} } as never;

const dateMismatch = (matchId = "m1"): ScheduleDiscrepancyInput => ({
  matchId,
  divisionCode: "U15F",
  numero: "12",
  kind: "mismatch",
  fieldName: "match_datetime",
  ffbbValue: "28/03/2099 10:00",
  fbiValue: "28/03/2099 14:00",
  fbiOpponentName: null,
  correction: { matchDatetime: "2099-03-28T13:00:00.000Z" },
});
const venueMismatch = (matchId = "m1"): ScheduleDiscrepancyInput => ({
  matchId,
  divisionCode: "U15F",
  numero: "12",
  kind: "mismatch",
  fieldName: "venue_raw_label",
  ffbbValue: "GYMNASE A",
  fbiValue: "GYMNASE B",
  fbiOpponentName: null,
  correction: { venueRawLabel: "GYMNASE B" },
});

const sentNotifications = () => notify.mock.calls.map(([, input]) => input as { kind: string; title: string; body: string; dedupeKey: string });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-12T10:00:00.000Z"));
  reconcile.mockReset();
  notify.mockClear();
});

afterEach(() => vi.useRealTimers());

describe("processReconcileScheduleJob → notifications de changement de match", () => {
  it("écart de date : le match est corrigé comme avant ET une notification « Match modifié » part", async () => {
    reconcile.mockReturnValue([dateMismatch()]);
    const { supabase, matchUpdates } = fakeSupabase([futureMatch()]);
    await expect(processReconcileScheduleJob(supabase, job, shared)).resolves.toBe(true);
    expect(matchUpdates).toEqual([{ id: "m1", patch: { match_datetime: "2099-03-28T13:00:00.000Z" } }]);
    expect(sentNotifications()).toEqual([expect.objectContaining({ kind: "MATCH_CHANGED", title: "Match modifié", body: "U15 (F) vs BASKET XYZ : sam. 28 mars à 14:00, GYMNASE A", dedupeKey: expect.stringMatching(/^match-change:m1:/) })]);
  });

  it("écart de date ET de salle sur le même match → une seule notification", async () => {
    reconcile.mockReturnValue([dateMismatch(), venueMismatch()]);
    const { supabase, matchUpdates } = fakeSupabase([futureMatch()]);
    await processReconcileScheduleJob(supabase, job, shared);
    expect(matchUpdates).toHaveLength(2);
    expect(sentNotifications()).toEqual([expect.objectContaining({ body: "U15 (F) vs BASKET XYZ : sam. 28 mars à 14:00, GYMNASE B" })]);
  });

  it("deux matchs corrigés → une notification par match", async () => {
    reconcile.mockReturnValue([dateMismatch("m1"), venueMismatch("m2")]);
    const { supabase } = fakeSupabase([futureMatch(), futureMatch({ id: "m2", numero: "13" })]);
    await processReconcileScheduleJob(supabase, job, shared);
    expect(sentNotifications()).toHaveLength(2);
  });

  it("match passé, ou non « scheduled » : corrigé, mais pas de « Match modifié »", async () => {
    const { supabase, matchUpdates } = fakeSupabase([futureMatch({ id: "past", match_datetime: "2020-03-28T09:00:00.000Z" }), futureMatch({ id: "played", status: "played" })]);
    // La correction FBI de la date d'un match passé reste une date passée : `correction.matchDatetime` est celle du mock.
    reconcile.mockReturnValue([{ ...dateMismatch("past"), correction: { matchDatetime: "2020-03-28T12:00:00.000Z" } }, dateMismatch("played")]);
    await processReconcileScheduleJob(supabase, job, shared);
    expect(matchUpdates).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
  });

  it("écart sans correction (missing_in_ffbb, salle tronquée) : aucune écriture, aucune notification", async () => {
    reconcile.mockReturnValue([{ ...venueMismatch(), correction: null }, { ...dateMismatch(), kind: "missing_in_fbi", matchId: null, correction: null }]);
    const { supabase, matchUpdates } = fakeSupabase([futureMatch()]);
    await processReconcileScheduleJob(supabase, job, shared);
    expect(matchUpdates).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("échec de la notification : le rapprochement continue, résultat identique", async () => {
    reconcile.mockReturnValue([dateMismatch(), venueMismatch()]);
    const ok = fakeSupabase([futureMatch()]);
    await processReconcileScheduleJob(ok.supabase, job, shared);

    notify.mockClear();
    const ko = fakeSupabase([futureMatch()], { failClubsRead: true });
    await expect(processReconcileScheduleJob(ko.supabase, job, shared)).resolves.toBe(true);
    expect(ko.matchUpdates).toEqual(ok.matchUpdates);
    expect(ko.discrepancyWrites).toEqual(ok.discrepancyWrites);
    expect(ko.jobUpdates).toEqual(ok.jobUpdates);
    expect(ko.jobUpdates.at(-1)).toMatchObject({ status: "succeeded", result: expect.objectContaining({ matchesCorrected: 2 }) });
  });
});
