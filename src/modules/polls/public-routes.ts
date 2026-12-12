import { Hono, type Context } from "hono";
import type { DbClient } from "../../db/client.js";
import { PollPublicRequestDtoSchema, PollRespondDtoSchema } from "../../contracts/polls.js";
import { resolvePublicClub, type PublicClub } from "../public/club-resolver.js";
import { accountFromRequest, grantedLicencieIds } from "../public/credential.js";
import { parse } from "../trainings/routes.js";
import { peopleOf } from "../trainings/public-routes.js";
import { pollPublicDetail, respondToPoll, type PollViewer } from "./public-service.js";

/**
 * `/v1/public/clubs/{clubSlug}/polls` — sondages côté licencié (espace public).
 *
 * Mêmes personnes suivies que l'accueil (`action-center`) : liens personnels
 * dans le corps, ou compte / session d'appareil (`as:<licencieId>`). Un lien de
 * compte sans preuve (`request`) ne donne aucun accès. Un sondage inconnu, hors
 * du club ou dont aucune personne suivie n'est destinataire répond le même 404.
 */
interface PublicEnv {
  Variables: { supabase: DbClient; publicClub: PublicClub };
}

export const publicPollsRouter = new Hono<PublicEnv>();
publicPollsRouter.use("*", resolvePublicClub<PublicEnv>());

interface Followed {
  viewers: PollViewer[];
  /** Compte dont viennent les personnes suivies, `null` pour un lien personnel ou une session d'appareil. */
  accountUserId: string | null;
}

/**
 * Personnes suivies par l'appelant : exactement la règle de l'accueil
 * (`action-center`). Avec un compte ou une session d'appareil, seules les
 * entrées `as:<licencieId>` comptent ; sinon ce sont des liens personnels. Un
 * lien personnel est refusé quand un compte est présent.
 */
async function followedBy(c: Context<PublicEnv>, tokens: string[]): Promise<Followed> {
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const granted = await grantedLicencieIds(c.req, db, club.id);
  const account = granted ? await accountFromRequest(c.req) : null;
  const { people } = await peopleOf(db, club, tokens, granted);
  return { viewers: people.map((p) => ({ licencieId: p.licencieId, firstName: p.firstName })), accountUserId: account?.id ?? null };
}

const NO_STORE = { "Cache-Control": "no-store" };

publicPollsRouter.post("/:pollId", async (c) => {
  const body = await parse(PollPublicRequestDtoSchema, c);
  const { viewers } = await followedBy(c, body.tokens);
  const detail = await pollPublicDetail({ db: c.get("supabase"), clubId: c.get("publicClub").id }, viewers, c.req.param("pollId"));
  return c.json(detail, 200, NO_STORE);
});

publicPollsRouter.post("/:pollId/respond", async (c) => {
  const body = await parse(PollRespondDtoSchema, c);
  const { viewers, accountUserId } = await followedBy(c, body.tokens);
  const detail = await respondToPoll({ db: c.get("supabase"), clubId: c.get("publicClub").id }, viewers, c.req.param("pollId"), body, accountUserId ? { userId: accountUserId } : null);
  return c.json(detail, 200, NO_STORE);
});
