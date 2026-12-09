/**
 * Règle d'âge de l'exposition publique : majeur = `birth_date` connue ET au
 * moins 18 ans révolus. Date absente ou illisible = MINEUR (décision du
 * 2026-12-09). La date de naissance sert uniquement à ce calcul côté back : elle
 * n'est jamais renvoyée. La catégorie (U-xx) n'entre pas en compte : elle n'est
 * pas fiable (U18 contient des mineurs, libellé parfois absent).
 */
const ADULT_AGE = 18;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** Jour calendaire (AAAA-MM-JJ) de `now` dans le fuseau donné. */
function todayIn(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function isAdult(birthDate: string | null | undefined, now: Date, timeZone: string): boolean {
  const match = birthDate ? ISO_DATE.exec(birthDate) : null;
  if (!match) return false;
  const [, y, m, d] = match;
  const month = Number(m);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  // Les 18 ans tombent le même jour du calendrier ; le jour même, la personne est majeure.
  const eighteenth = `${String(Number(y) + ADULT_AGE).padStart(4, "0")}-${m}-${d}`;
  return eighteenth <= todayIn(now, timeZone);
}
