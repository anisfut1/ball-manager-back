import { Hono } from "hono";
import type { DbClient } from "../../db/client.js";
import { badRequest, notFound } from "../../api-error.js";
import { resolvePublicClub, type PublicClub } from "../public/club-resolver.js";
import { attachPhotos, photoSigner } from "../licencies/photos.js";
import { loadPublicPlayerProfile } from "./shared.js";
import { isClubViewer, loadAdultIds, setExposureHeaders } from "../public/viewer.js";
import { reduceIdentity } from "../public/reduce.js";

/**
 * Fiche joueur PUBLIQUE, sans compte, lecture seule (retour du club,
 * 2026-10-08). Monté à `/v1/public/clubs/:clubSlug/players` (voir
 * src/api/v1/index.ts). Uniquement des `GET`.
 */
interface PublicPlayersEnv {
  Variables: {
    supabase: DbClient;
    publicClub: PublicClub;
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const publicPlayersRouter = new Hono<PublicPlayersEnv>();

publicPlayersRouter.use("*", resolvePublicClub<PublicPlayersEnv>());

/** GET /v1/public/clubs/:clubSlug/players/:licencieId */
publicPlayersRouter.get("/:licencieId", async (c) => {
  const licencieId = c.req.param("licencieId");
  if (!licencieId) throw badRequest("Paramètre de route :licencieId manquant.");
  if (!UUID.test(licencieId)) throw notFound("Joueur introuvable.");
  const db = c.get("supabase");
  const club = c.get("publicClub");

  // Visiteur du club : fiche complète, comme avant. Anonyme : seuls les majeurs ont une fiche,
  // réduite (prénom + initiale, sans photo). Mineur, âge inconnu, autre club ou identifiant
  // inconnu : la MÊME 404, pour ne pas révéler que la fiche existe.
  const viewer = await isClubViewer(c.req, db, club.id);
  setExposureHeaders(c, viewer);
  if (!viewer && !(await loadAdultIds(db, club.id, [licencieId], club.timezone)).has(licencieId)) throw notFound("Joueur introuvable.");

  const profile = await loadPublicPlayerProfile(db, club.id, licencieId);
  if (viewer) {
    await attachPhotos(photoSigner(c, club.id, club.timezone), [profile.player]);
    return c.json(profile);
  }
  const { firstName, lastName } = reduceIdentity(profile.player.firstName, profile.player.lastName);
  return c.json({ ...profile, player: { ...profile.player, firstName, lastName: lastName ?? "", photoUrl: null } });
});
