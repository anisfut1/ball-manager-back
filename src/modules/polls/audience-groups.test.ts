import { describe, expect, it } from "vitest";
import { categoriesAudience, type Person } from "./service.js";

const person = (id: string, over: Partial<Person> = {}): Person => ({ id, firstName: id, lastName: "X", teamId: null, category: null, staff: false, isStaff: false, isCoach: false, coachedTeamIds: [], ...over });
const ids = (people: readonly Person[]) => people.map((p) => p.id);
const audience = (over: Partial<Parameters<typeof categoriesAudience>[1]> = {}) => ({ categories: [], noCategory: false, groups: [], ...over });

const PEOPLE = [
  person("joueur-u11", { category: "U11" }),
  person("coach-u11", { category: "U11", isCoach: true, staff: true }),
  person("admin", { isStaff: true, staff: true }),
  person("admin-coach", { isStaff: true, isCoach: true, staff: true, category: "U18" }),
  person("sans-cat"),
];

describe("categoriesAudience (union pure)", () => {
  it("catégories seules : règle d'origine", () => {
    expect(ids(categoriesAudience(PEOPLE, audience({ categories: ["U11"] })))).toEqual(["joueur-u11", "coach-u11"]);
    expect(ids(categoriesAudience(PEOPLE, audience({ noCategory: true })))).toEqual(["admin", "sans-cat"]);
  });
  it("groupes seuls", () => {
    expect(ids(categoriesAudience(PEOPLE, audience({ groups: ["coaches"] })))).toEqual(["coach-u11", "admin-coach"]);
    expect(ids(categoriesAudience(PEOPLE, audience({ groups: ["staff"] })))).toEqual(["admin", "admin-coach"]);
  });
  it("sentinelle : jamais de doublon, quelle que soit la combinaison, ordre d'origine conservé", () => {
    for (const categories of [[], ["U11"], ["U11", "U18"]])
      for (const noCategory of [false, true])
        for (const groups of [[], ["staff"], ["coaches"], ["staff", "coaches"], ["coaches", "staff"]] as const) {
          const out = ids(categoriesAudience(PEOPLE, audience({ categories, noCategory, groups: [...groups] })));
          expect(new Set(out).size).toBe(out.length);
          expect(out).toEqual(ids(PEOPLE).filter((i) => out.includes(i)));
        }
  });
});
