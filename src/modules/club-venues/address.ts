/**
 * Adresse de la salle d'un match : celle du gymnase du club (`club_venues`)
 * quand la salle FFBB y est rattachée, sinon celle de la salle FFBB
 * (`venues`). Une seule règle pour tous les DTO qui exposent une adresse.
 */

interface WithAddress {
  address: string | null;
}

export function resolveVenueAddress(clubVenue: WithAddress | null | undefined, venue: WithAddress | null | undefined): string | null {
  return clubVenue?.address ?? venue?.address ?? null;
}

/** Valeur absente, vide ou blanche → `null`. */
export function blankToNull(value: string | null | undefined): string | null {
  return value?.trim() ? value : null;
}
