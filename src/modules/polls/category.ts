/**
 * Catégorie d'un licencié pour les sondages du club.
 *
 * 1. `teams.category` de son équipe (`SE` s'affiche « Seniors »).
 * 2. Sinon `licencies.category_label` ramené à la catégorie de deux ans.
 * 3. Sinon `null` (affiché « Sans catégorie »).
 *
 * Une valeur inconnue de la table donne `null` : jamais de catégorie devinée.
 */

export const SENIORS = "Seniors";
export const NO_CATEGORY_LABEL = "Sans catégorie";

/** Catégories de deux ans, dans l'ordre d'affichage. */
export const POLL_CATEGORY_ORDER = ["U7", "U9", "U11", "U13", "U15", "U18", SENIORS] as const;

const LABEL_TO_CATEGORY: Readonly<Record<string, string>> = {
  U4: "U7",
  U5: "U7",
  U6: "U7",
  U7: "U7",
  U8: "U9",
  U9: "U9",
  U10: "U11",
  U11: "U11",
  U12: "U13",
  U13: "U13",
  U14: "U15",
  U15: "U15",
  U16: "U18",
  U17: "U18",
  U18: "U18",
  U19: SENIORS,
  U20: SENIORS,
  U21: SENIORS,
  SENIORS: SENIORS,
};

const SENIOR_TEAM_CODES = new Set(["SE", "SENIOR", "SENIORS"]);

/** Catégorie d'équipe telle qu'elle s'affiche : `SE` → « Seniors », « u15 » → « U15 », le reste tel quel. */
function teamCategoryLabel(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  const upper = value.toUpperCase();
  if (SENIOR_TEAM_CODES.has(upper)) return SENIORS;
  return /^U\d{1,2}$/.test(upper) ? upper : value;
}

function labelCategory(raw: string | null | undefined): string | null {
  const value = raw?.trim().toUpperCase();
  if (!value) return null;
  return LABEL_TO_CATEGORY[value] ?? null;
}

export function pollCategoryOf(input: { teamCategory?: string | null; categoryLabel?: string | null }): string | null {
  return teamCategoryLabel(input.teamCategory) ?? labelCategory(input.categoryLabel);
}

/** Tri d'affichage : catégories connues dans l'ordre, puis les autres par ordre alphabétique, « Sans catégorie » (`null`) en dernier. */
export function compareCategories(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const ia = (POLL_CATEGORY_ORDER as readonly string[]).indexOf(a);
  const ib = (POLL_CATEGORY_ORDER as readonly string[]).indexOf(b);
  if (ia !== -1 || ib !== -1) return (ia === -1 ? Number.MAX_SAFE_INTEGER : ia) - (ib === -1 ? Number.MAX_SAFE_INTEGER : ib);
  return a.localeCompare(b, "fr");
}
