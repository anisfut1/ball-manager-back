import type { DbClient } from "../../db/client.js";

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

/** Adresse d'une salle FFBB pour un champ de DTO : même règle, blanc → `null`. Sans salle reliée, aucune lecture. */
export async function loadVenueAddress(db: DbClient, clubId: string, venueId: string | null | undefined): Promise<string | null> {
  if (!venueId) return null;
  const [{ data: venue }, { data: clubVenue }] = await Promise.all([
    db.from("venues").select("address").eq("id", venueId).maybeSingle(),
    db.from("club_venues").select("address").eq("club_id", clubId).eq("venue_id", venueId).maybeSingle(),
  ]);
  return blankToNull(resolveVenueAddress(clubVenue, venue));
}
