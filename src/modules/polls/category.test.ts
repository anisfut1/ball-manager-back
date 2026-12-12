import { describe, expect, it } from "vitest";
import { compareCategories, pollCategoryOf } from "./category.js";

describe("pollCategoryOf", () => {
  it.each([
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
    ["U20", "Seniors"],
    ["U21", "Seniors"],
    ["Seniors", "Seniors"],
  ])("category_label %s → %s", (label, expected) => {
    expect(pollCategoryOf({ teamCategory: null, categoryLabel: label })).toBe(expected);
  });

  it("l'équipe est prioritaire : U13 en équipe U15 → U15", () => {
    expect(pollCategoryOf({ teamCategory: "U15", categoryLabel: "U13" })).toBe("U15");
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
    expect(pollCategoryOf({ categoryLabel: "U7" })).toBeNull();
    expect(pollCategoryOf({ categoryLabel: "U19" })).toBeNull();
  });

  it("casse et espaces autour ignorés", () => {
    expect(pollCategoryOf({ categoryLabel: "  u12 " })).toBe("U13");
    expect(pollCategoryOf({ categoryLabel: "SENIORS" })).toBe("Seniors");
    expect(pollCategoryOf({ teamCategory: "u15" })).toBe("U15");
  });
});

describe("compareCategories", () => {
  it("U9, U11, U13, U15, U18, Seniors, autres, puis Sans catégorie", () => {
    const sorted = ["Seniors", null, "U7", "U15", "U9", "U18", "U11", "U13"].sort(compareCategories);
    expect(sorted).toEqual(["U9", "U11", "U13", "U15", "U18", "Seniors", "U7", null]);
  });
});
