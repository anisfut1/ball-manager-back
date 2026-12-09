import type { DbClient } from "../../db/client.js";
import { accountFromRequest, bearerSessionSecret, deviceSessionFromRequest, personalTokenFrom, type RequestLike } from "./credential.js";
import { licencieFromToken } from "./personal-token.js";
import { activeLinks, isWeakLinkSource } from "../user-accounts/service.js";
import { isAdult } from "./age.js";

/**
 * « Visiteur du club » : la requête prouve son appartenance à CE club. Ne lève
 * JAMAIS d'erreur : jeton absent, invalide, expiré ou d'un autre club = anonyme
 * (ces routes publiques ignoraient `Authorization` avant, un 401 casserait les clients).
 *
 * Vrai si, pour ce club :
 *  - `Authorization: Bearer <JWT>` d'un compte avec un lien ACTIF à preuve forte
 *    (un lien `request`, non confirmé par le club, ne compte PAS), ou une adhésion
 *    active (session admin) ;
 *  - `Authorization: Bearer bmd_…` : session d'appareil valide avec au moins un droit ;
 *  - `X-Personal-Link-Token` : lien personnel valide, non révoqué, non échu.
 * `X-BM-As` seul ne prouve rien.
 */
export async function isClubViewer(req: RequestLike, db: DbClient, clubId: string): Promise<boolean> {
  try {
    if (bearerSessionSecret(req)) {
      const session = await deviceSessionFromRequest(req, db, clubId);
      if (session && session.grants.length > 0) return true;
    } else {
      const account = await accountFromRequest(req);
      if (account) {
        const links = await activeLinks(db, clubId, account.id);
        if (links.some((l) => !isWeakLinkSource(l.source))) return true;
        const { data: membership } = await db.from("club_memberships").select("id").eq("club_id", clubId).eq("user_id", account.id).eq("status", "active").maybeSingle();
        if (membership) return true;
      }
    }
  } catch {
    // Jeton invalide : on retombe sur les autres preuves, puis anonyme.
  }
  try {
    const token = personalTokenFrom(req);
    if (token) {
      await licencieFromToken(db, clubId, token);
      return true;
    }
  } catch {
    // Lien inconnu, révoqué ou échu : anonyme.
  }
  return false;
}

/** Ensemble des licenciés MAJEURS parmi `ids` (lecture service role de `birth_date`, jamais renvoyée). */
export async function loadAdultIds(db: DbClient, clubId: string, ids: readonly (string | null)[], timeZone: string, now: Date = new Date()): Promise<Set<string>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Set();
  const { data } = await db.from("licencies").select("id, birth_date").eq("club_id", clubId).in("id", wanted);
  return new Set(((data ?? []) as { id: string; birth_date: string | null }[]).filter((l) => isAdult(l.birth_date, now, timeZone)).map((l) => l.id));
}
