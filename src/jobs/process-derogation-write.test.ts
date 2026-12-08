import { describe, expect, it } from "vitest";
import { AUTO_RETRY_WINDOW_MS, nextRetryDelayMs } from "./process-derogation-write.js";

const MIN = 60_000;

describe("nextRetryDelayMs", () => {
  const queuedAt = new Date("2026-12-08T11:18:00Z");

  it("espace les essais : 2, 4, 8, 16, 32 puis 60 min", () => {
    const now = new Date(queuedAt.getTime() + 5 * MIN);
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((attempt) => nextRetryDelayMs(attempt, queuedAt, now))).toEqual([2, 4, 8, 16, 32, 60, 60, 60].map((m) => m * MIN));
  });

  it("continue après 6 essais tant que la fenêtre de 24 h court (abandon du 08/12 après 10 min)", () => {
    expect(nextRetryDelayMs(6, queuedAt, new Date(queuedAt.getTime() + 10 * MIN))).not.toBeNull();
    expect(nextRetryDelayMs(30, queuedAt, new Date(queuedAt.getTime() + AUTO_RETRY_WINDOW_MS - MIN))).toBe(60 * MIN);
  });

  it("abandonne une fois les 24 h écoulées", () => {
    expect(nextRetryDelayMs(3, queuedAt, new Date(queuedAt.getTime() + AUTO_RETRY_WINDOW_MS))).toBeNull();
  });
});
