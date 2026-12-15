import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SQL = readFileSync(new URL("../../../supabase/migrations/20261215100000_club_polls_title.sql", import.meta.url), "utf8");
/** Instructions seules : les commentaires (`-- …`) ne comptent pas. */
const STATEMENTS = SQL.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").toLowerCase();

describe("migration du titre des sondages", () => {
  it("est additive : aucune suppression, aucun renommage, aucun changement de type, aucun not null", () => {
    expect(STATEMENTS).not.toMatch(/\bdrop\b/);
    expect(STATEMENTS).not.toMatch(/\brename\b/);
    expect(STATEMENTS).not.toMatch(/alter\s+column/);
    expect(STATEMENTS).not.toMatch(/\btype\b/);
    expect(STATEMENTS).not.toMatch(/\bnot\s+null\b/);
  });

  it("ajoute une seule colonne nullable `title`, bornée de 1 à 80 caractères", () => {
    expect(STATEMENTS.match(/add\s+column/g)).toHaveLength(1);
    expect(STATEMENTS).toMatch(/add\s+column\s+title\s+text/);
    expect(STATEMENTS).toContain("title is null or char_length(btrim(title)) between 1 and 80");
  });

  it("est postérieure à la migration d'origine des sondages", () => {
    const files = readdirSync(new URL("../../../supabase/migrations/", import.meta.url)).sort();
    expect(files.indexOf("20261215100000_club_polls_title.sql")).toBeGreaterThan(files.indexOf("20261212170000_club_polls.sql"));
  });
});
