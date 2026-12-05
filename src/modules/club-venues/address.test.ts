import { describe, expect, it } from "vitest";
import { blankToNull, resolveVenueAddress } from "./address.js";

describe("resolveVenueAddress", () => {
  it("l'adresse du gymnase du club est prioritaire sur celle de la salle FFBB", () => {
    expect(resolveVenueAddress({ address: "1 rue du Club" }, { address: "2 rue FFBB" })).toBe("1 rue du Club");
  });

  it("repli sur la salle FFBB sans gymnase du club, ou sans adresse sur celui-ci", () => {
    expect(resolveVenueAddress(undefined, { address: "2 rue FFBB" })).toBe("2 rue FFBB");
    expect(resolveVenueAddress({ address: null }, { address: "2 rue FFBB" })).toBe("2 rue FFBB");
  });

  it("aucune adresse → null", () => {
    expect(resolveVenueAddress(undefined, undefined)).toBeNull();
    expect(resolveVenueAddress({ address: null }, { address: null })).toBeNull();
  });

  it("ne touche pas aux valeurs vides ou blanches (comportement des DTO existants)", () => {
    expect(resolveVenueAddress({ address: "" }, { address: "2 rue FFBB" })).toBe("");
    expect(resolveVenueAddress(undefined, { address: "   " })).toBe("   ");
  });
});

describe("blankToNull (nouveaux champs seulement)", () => {
  it.each([null, undefined, "", "   ", "\n\t"])("%j → null", (value) => {
    expect(blankToNull(value)).toBeNull();
  });

  it("une valeur renseignée est rendue telle quelle", () => {
    expect(blankToNull(" 22 rue Maurice Clavel ")).toBe(" 22 rue Maurice Clavel ");
  });
});
