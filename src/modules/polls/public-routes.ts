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

const ACT_AS_PREFIX = "as:";

interface Followed {
  viewers: PollViewer[];
  /** Personnes dont l'accès vient d'un compte → id du compte. Les autres répondent « appareil ». */
  accountUserId: Map<string, string>;
}

/**
 * Personnes suivies par l'appelant. Les entrées `as:<licencieId>` sont vérifiées
 * dans les licenciés du compte ou de la session d'appareil ; les autres entrées
 * sont des liens personnels. Les deux peuvent être mêlés (compte connecté, et
 * lien personnel d'un autre licencié dans le corps).
 */
async function followedBy(c: Context<PublicEnv>, tokens: string[]): Promise<Followed> {
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const granted = await grantedLicencieIds(c.req, db, club.id);
  const account = granted ? await accountFromRequest(c.req) : null;
  const asTokens = tokens.filter((t) => t.startsWith(ACT_AS_PREFIX));
  const linkTokens = tokens.filter((t) => !t.startsWith(ACT_AS_PREFIX));
  const [fromGrant, fromLinks] = await Promise.all([
    granted && asTokens.length > 0 ? peopleOf(db, club, asTokens, granted) : { people: [] },
    linkTokens.length > 0 ? peopleOf(db, club, linkTokens, null) : { people: [] },
  ]);
  const byId = new Map<string, PollViewer>();
  const accountUserId = new Map<string, string>();
  for (const p of fromGrant.people) {
    byId.set(p.licencieId, { licencieId: p.licencieId, firstName: p.firstName });
    // Seul un accès par compte compte comme « compte » (une session d'appareil reste « appareil »).
    if (account) accountUserId.set(p.licencieId, account.id);
  }
  for (const p of fromLinks.people) if (!byId.has(p.licencieId)) byId.set(p.licencieId, { licencieId: p.licencieId, firstName: p.firstName });
  return { viewers: [...byId.values()], accountUserId };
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
  const userId = accountUserId.get(body.licencieId);
  const detail = await respondToPoll({ db: c.get("supabase"), clubId: c.get("publicClub").id }, viewers, c.req.param("pollId"), body, userId ? { userId } : null);
  return c.json(detail, 200, NO_STORE);
});
