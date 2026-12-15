import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("migration audience_groups", () => {
  const SQL = readFileSync(new URL("../../../supabase/migrations/20261216090000_club_polls_audience_groups.sql", import.meta.url), "utf8");
  const STATEMENTS = SQL.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").toLowerCase();
  it("sentinelle : additive (ni drop, ni rename, ni alter … type)", () => {
    expect(STATEMENTS).not.toMatch(/\bdrop\b/);
    expect(STATEMENTS).not.toMatch(/\brename\b/);
    expect(STATEMENTS).not.toMatch(/alter\s+column/);
    expect(STATEMENTS).not.toMatch(/\btype\b/);
    expect(STATEMENTS.match(/add\s+column/g)).toHaveLength(1);
  });
  it("colonne text[] not null default '{}' bornée à staff et coaches", () => {
    expect(STATEMENTS).toMatch(/add\s+column\s+audience_groups\s+text\[\]\s+not\s+null\s+default\s+'\{\}'/);
    expect(STATEMENTS).toContain("audience_groups <@ array['staff', 'coaches']::text[]");
  });
});
