import { describe, expect, it } from "vitest";
import { compareCategories, pollCategoryOf } from "./category.js";

describe("pollCategoryOf", () => {
  it.each([
    ["U4", "U7"],
    ["U5", "U7"],
    ["U6", "U7"],
    ["U7", "U7"],
    ["U8", "U9"],
    ["U9", "U9"],
    ["U10", "U11"],
    ["U11", "U11"],
    ["U12", "U13"],
    ["U13", "U13"],
    ["U14", "U15"],
    ["U15", "U15"],
    ["U16", "U18"],
    ["U17", "U18"],
    ["U18", "U18"],
    ["U19", "Seniors"],
    ["U20", "Seniors"],
    ["U21", "Seniors"],
    ["Seniors", "Seniors"],
  ])("category_label %s → %s", (label, expected) => {
    expect(pollCategoryOf({ teamCategory: null, categoryLabel: label })).toBe(expected);
  });

  it("l'équipe est prioritaire : U13 en équipe U15 → U15", () => {
    expect(pollCategoryOf({ teamCategory: "U15", categoryLabel: "U13" })).toBe("U15");
  });

  it("l'équipe reste prioritaire sur les nouveaux libellés : U8 en équipe U13 → U13", () => {
    expect(pollCategoryOf({ teamCategory: "U13", categoryLabel: "U8" })).toBe("U13");
    expect(pollCategoryOf({ teamCategory: "U15", categoryLabel: "U19" })).toBe("U15");
  });

  it("SE s'affiche Seniors, quelle que soit la casse", () => {
    expect(pollCategoryOf({ teamCategory: "SE", categoryLabel: null })).toBe("Seniors");
    expect(pollCategoryOf({ teamCategory: " se ", categoryLabel: "U13" })).toBe("Seniors");
  });

  it("sans équipe ni libellé → null", () => {
    expect(pollCategoryOf({ teamCategory: null, categoryLabel: null })).toBeNull();
    expect(pollCategoryOf({})).toBeNull();
    expect(pollCategoryOf({ teamCategory: "  ", categoryLabel: "" })).toBeNull();
  });

  it("une équipe sans catégorie laisse la main au libellé du licencié", () => {
    expect(pollCategoryOf({ teamCategory: null, categoryLabel: "U13" })).toBe("U13");
  });

  it("valeurs inconnues de la table → null, jamais devinées", () => {
    expect(pollCategoryOf({ categoryLabel: "u 11" })).toBeNull();
    expect(pollCategoryOf({ categoryLabel: "Benjamins" })).toBeNull();
    expect(pollCategoryOf({ categoryLabel: "U 11" })).toBeNull();
    expect(pollCategoryOf({ categoryLabel: "U3" })).toBeNull();
  });

  it("casse et espaces autour ignorés", () => {
    expect(pollCategoryOf({ categoryLabel: "  u12 " })).toBe("U13");
    expect(pollCategoryOf({ categoryLabel: "SENIORS" })).toBe("Seniors");
    expect(pollCategoryOf({ teamCategory: "u15" })).toBe("U15");
  });
});

describe("compareCategories", () => {
  it("U7, U9, U11, U13, U15, U18, Seniors, autres, puis Sans catégorie", () => {
    const sorted = ["Seniors", null, "U15", "U7", "U9", "U18", "U11", "U13"].sort(compareCategories);
    expect(sorted).toEqual(["U7", "U9", "U11", "U13", "U15", "U18", "Seniors", null]);
  });

  it("une catégorie hors liste passe après Seniors et avant Sans catégorie", () => {
    expect(["U3", null, "Seniors", "U7"].sort(compareCategories)).toEqual(["U7", "Seniors", "U3", null]);
  });
});
