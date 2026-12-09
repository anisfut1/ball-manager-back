import { describe, expect, it } from "vitest";
import { lastInitial, opaqueId, reduceIdentity, reducedId } from "./reduce.js";

describe("lastInitial", () => {
  it("initiale suivie d'un point", () => {
    expect(lastInitial("Martin")).toBe("M.");
  });
  it("garde l'accent et met en majuscule", () => {
    expect(lastInitial("élodie")).toBe("É.");
    expect(lastInitial("Ébrard")).toBe("É.");
  });
  it("nom composé : première lettre du premier mot", () => {
    expect(lastInitial("De La Cruz")).toBe("D.");
    expect(lastInitial("Dupont-Martin")).toBe("D.");
    expect(lastInitial("  o'Neil ")).toBe("O.");
  });
  it("nul reste nul, vide reste vide", () => {
    expect(lastInitial(null)).toBeNull();
    expect(lastInitial("   ")).toBe("");
  });
});

describe("reduceIdentity", () => {
  it("prénom conservé, nom réduit à l'initiale", () => {
    expect(reduceIdentity("Léa", "Martin")).toEqual({ firstName: "Léa", lastName: "M." });
  });
  it("prénom et nom nuls restent nuls", () => {
    expect(reduceIdentity(null, null)).toEqual({ firstName: null, lastName: null });
  });
});

describe("reducedId", () => {
  it("majeur : identifiant conservé", () => {
    expect(reducedId("abc", true)).toBe("abc");
  });
  it("mineur ou inconnu : null", () => {
    expect(reducedId("abc", false)).toBeNull();
    expect(reducedId(null, true)).toBeNull();
  });
});

describe("opaqueId (transitoire, classement)", () => {
  it("UUID différent à chaque appel", () => {
    const a = opaqueId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(opaqueId()).not.toBe(a);
  });
});
