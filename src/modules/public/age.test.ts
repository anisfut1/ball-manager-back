import { describe, expect, it } from "vitest";
import { isAdult } from "./age.js";

const TZ = "Europe/Paris";

describe("isAdult (règle d'âge : birth_date seule, inconnu = mineur)", () => {
  const now = new Date("2026-12-09T10:00:00Z");

  it("majeur : plus de 18 ans", () => {
    expect(isAdult("2000-05-01", now, TZ)).toBe(true);
  });

  it("mineur : moins de 18 ans", () => {
    expect(isAdult("2012-01-01", now, TZ)).toBe(false);
  });

  it("date absente ou vide : mineur", () => {
    expect(isAdult(null, now, TZ)).toBe(false);
    expect(isAdult(undefined, now, TZ)).toBe(false);
    expect(isAdult("", now, TZ)).toBe(false);
  });

  it("date illisible : mineur", () => {
    expect(isAdult("pas-une-date", now, TZ)).toBe(false);
    expect(isAdult("2008-13-45", now, TZ)).toBe(false);
  });

  it("le jour des 18 ans : majeur", () => {
    expect(isAdult("2008-12-09", now, TZ)).toBe(true);
  });

  it("la veille des 18 ans : mineur", () => {
    expect(isAdult("2008-12-10", now, TZ)).toBe(false);
  });

  it("utilise le jour du fuseau du club, pas celui d'UTC", () => {
    // 2026-12-08 23:30 UTC = 2026-12-09 00:30 à Paris : le jour des 18 ans est arrivé.
    expect(isAdult("2008-12-09", new Date("2026-12-08T23:30:00Z"), TZ)).toBe(true);
    expect(isAdult("2008-12-09", new Date("2026-12-08T23:30:00Z"), "UTC")).toBe(false);
  });

  it("né un 29 février : majeur seulement le 1er mars (prudent)", () => {
    expect(isAdult("2008-02-29", new Date("2026-02-28T12:00:00Z"), TZ)).toBe(false);
    expect(isAdult("2008-02-29", new Date("2026-03-01T12:00:00Z"), TZ)).toBe(true);
  });
});
