import { describe, expect, it } from "vitest";
import { zonedWallTimeToUtc } from "../../util/timezone.js";
import { buildTeamCalendarIcs, type CalendarMatch } from "./ics.js";

const NOW = new Date("2027-01-15T08:30:45.123Z");

const MATCH: CalendarMatch = {
  id: "11111111-1111-4111-8111-111111111111",
  matchDatetime: "2027-02-06T13:00:00+00:00",
  isHome: true,
  opponentName: "MEZE LOUPIAN",
  venueLabel: "GYMNASE MAURICE CLAVEL",
  status: "scheduled",
};

function build(matches: readonly CalendarMatch[], matchUrl?: (id: string) => string): string {
  return buildTeamCalendarIcs({ clubName: "Club A Basket", teamName: "U13 (F)", matches, now: NOW, matchUrl });
}

/** Lignes logiques : dépliage RFC 5545 puis découpage. */
const lines = (ics: string): string[] => ics.replaceAll("\r\n ", "").split("\r\n");
const values = (ics: string, name: string): string[] => lines(ics).filter((l) => l.startsWith(`${name}:`)).map((l) => l.slice(name.length + 1));

describe("buildTeamCalendarIcs", () => {
  it("encadre le calendrier et pose les 8 propriétés d'en-tête, en CRLF", () => {
    const ics = build([MATCH]);
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
    expect(lines(ics)).toEqual(
      expect.arrayContaining([
        "VERSION:2.0",
        "PRODID:-//Ball manager//Agenda equipe//FR",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:Club A Basket — U13 (F)",
        "X-WR-TIMEZONE:Europe/Paris",
        "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
        "X-PUBLISHED-TTL:PT6H",
      ]),
    );
  });

  it("reste un calendrier bien formé sans aucun match", () => {
    const ics = build([]);
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics).not.toContain("VEVENT");
  });

  it.each([
    [27, "20270327T090000Z", "20270327T110000Z"],
    [28, "20270328T080000Z", "20270328T100000Z"],
  ])("écrit les heures en UTC autour du passage à l'heure d'été (%i mars 2027, 10 h à Paris)", (day, start, end) => {
    const instant = zonedWallTimeToUtc(2027, 3, day, 10, 0, 0, "Europe/Paris").toISOString();
    const ics = build([{ ...MATCH, matchDatetime: instant }]);
    expect(values(ics, "DTSTART")).toEqual([start]);
    expect(values(ics, "DTEND")).toEqual([end]);
  });

  it("échappe antislash, point-virgule, virgule et retour à la ligne", () => {
    const ics = build([{ ...MATCH, opponentName: 'Sète, Frontignan; "B"\nTeam\\X' }]);
    expect(values(ics, "SUMMARY")).toEqual(['U13 (F) — vs Sète\\, Frontignan\\; "B"\\nTeam\\\\X (dom.)']);
  });

  it("plie à 75 octets sans couper de caractère", () => {
    const opponentName = "é".repeat(120);
    const ics = build([{ ...MATCH, opponentName }]);
    const physical = ics.split("\r\n");
    for (const line of physical) expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    // Un caractère coupé en deux laisserait un surrogate isolé ou U+FFFD après un aller-retour UTF-8.
    for (const line of physical) expect(Buffer.from(line, "utf8").toString("utf8")).toBe(line);
    expect(physical.some((l) => l.startsWith(" "))).toBe(true);
    expect(values(ics, "SUMMARY")).toEqual([`U13 (F) — vs ${opponentName} (dom.)`]);
  });

  it("ne coupe pas une paire de substitution (caractère sur 4 octets)", () => {
    const opponentName = "🏀".repeat(60);
    const ics = build([{ ...MATCH, opponentName }]);
    for (const line of ics.split("\r\n")) {
      expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
      expect(Buffer.from(line, "utf8").toString("utf8")).toBe(line);
    }
    expect(values(ics, "SUMMARY")).toEqual([`U13 (F) — vs ${opponentName} (dom.)`]);
  });

  it.each([
    ["scheduled", "CONFIRMED", ""],
    ["played", "CONFIRMED", ""],
    ["cancelled", "CANCELLED", "[ANNULÉ] "],
    ["forfeit", "CANCELLED", "[FORFAIT] "],
    ["postponed", "TENTATIVE", "[REPORTÉ] "],
  ] as const)("statut %s → STATUS:%s et préfixe « %s »", (status, icsStatus, prefix) => {
    const ics = build([{ ...MATCH, status }]);
    expect(values(ics, "STATUS")).toEqual([icsStatus]);
    expect(values(ics, "SUMMARY")).toEqual([`${prefix}U13 (F) — vs MEZE LOUPIAN (dom.)`]);
  });

  it.each([
    [{ isHome: true }, "U13 (F) — vs MEZE LOUPIAN (dom.)"],
    [{ isHome: false }, "U13 (F) — vs MEZE LOUPIAN (ext.)"],
    [{ isHome: null }, "U13 (F) — vs MEZE LOUPIAN"],
    [{ opponentName: null }, "U13 (F) — Match"],
  ])("titre pour %o", (patch, summary) => {
    expect(values(build([{ ...MATCH, ...patch }]), "SUMMARY")).toEqual([summary]);
  });

  it("omet LOCATION sans salle", () => {
    expect(values(build([MATCH]), "LOCATION")).toEqual(["GYMNASE MAURICE CLAVEL"]);
    expect(values(build([{ ...MATCH, venueLabel: null }]), "LOCATION")).toEqual([]);
  });

  it("omet un match sans date", () => {
    expect(build([{ ...MATCH, matchDatetime: null }])).not.toContain("VEVENT");
  });

  it("garde le même UID quand la date change", () => {
    const uid = [`match-${MATCH.id}@ball-manager.fr`];
    expect(values(build([MATCH]), "UID")).toEqual(uid);
    expect(values(build([{ ...MATCH, matchDatetime: "2027-02-13T15:00:00Z" }]), "UID")).toEqual(uid);
  });

  it("prend DTSTAMP de l'instant injecté, sans SEQUENCE ni LAST-MODIFIED", () => {
    const ics = build([MATCH]);
    expect(values(ics, "DTSTAMP")).toEqual(["20270115T083045Z"]);
    expect(ics).not.toMatch(/SEQUENCE|LAST-MODIFIED/);
  });

  it("ajoute URL et DESCRIPTION seulement quand un lien est fourni", () => {
    const ics = build([MATCH], (id) => `https://web.test/public/club-a/matchs/${id}`);
    const url = `https://web.test/public/club-a/matchs/${MATCH.id}`;
    expect(values(ics, "URL")).toEqual([url]);
    expect(values(ics, "DESCRIPTION")).toEqual([url]);
    expect(build([MATCH])).not.toMatch(/URL:|DESCRIPTION:/);
  });

  it("ne recopie aucun champ en trop de l'objet match", () => {
    const polluted = { ...MATCH, coach: "SENTINEL_COACH", email: "sentinel@example.test" };
    const ics = build([polluted], (id) => `https://web.test/matchs/${id}`);
    expect(ics).not.toContain("SENTINEL_COACH");
    expect(ics).not.toContain("sentinel@example.test");
  });
});
