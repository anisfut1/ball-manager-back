import { Hono, type Context } from "hono";
import type { DbClient } from "../../db/client.js";
import { CreateTeamPollDtoSchema, TeamPollRecipientsRequestDtoSchema, TeamPollRemindDtoSchema, TeamPollReopenDtoSchema, TeamPollRequestDtoSchema, TeamPollResultsRequestDtoSchema } from "../../contracts/polls.js";
import { resolvePublicClub, type PublicClub } from "../public/club-resolver.js";
import { accountFromRequest, grantedLicencieIds } from "../public/credential.js";
import { parse } from "../trainings/routes.js";
import { mergedActor, peopleOf } from "../trainings/public-routes.js";
import { closeTeamPoll, createTeamPoll, deleteTeamPoll, listTeamPolls, remindTeamPoll, reopenTeamPoll, teamPollRecipients, teamPollResults, type TeamPollCaller } from "./team-service.js";

/**
 * `/v1/public/clubs/{clubSlug}/team-polls` — sondages d'équipe pour les coachs.
 *
 * Même authentification que l'accueil (`action-center`) : liens dans le corps,
 * ou compte / session d'appareil (`as:<licencieId>`). Les droits sont calculés
 * UNE fois (`peopleOf` + `mergedActor`) ; un lien de compte sans preuve
 * (`request`) ne donne aucun droit de coach.
 */
interface PublicEnv {
  Variables: { supabase: DbClient; publicClub: PublicClub };
}

export const publicTeamPollsRouter = new Hono<PublicEnv>();
publicTeamPollsRouter.use("*", resolvePublicClub<PublicEnv>());

const NO_STORE = { "Cache-Control": "no-store" };

async function callerOf(c: Context<PublicEnv>, tokens: string[]): Promise<{ core: { db: DbClient; clubId: string }; caller: TeamPollCaller }> {
  const db = c.get("supabase");
  const club = c.get("publicClub");
  const { people } = await peopleOf(db, club, tokens, await grantedLicencieIds(c.req, db, club.id));
  const account = await accountFromRequest(c.req);
  return {
    core: { db, clubId: club.id },
    caller: {
      actor: mergedActor(people),
      people: people.map((p) => ({ licencieId: p.licencieId, isAdmin: p.actor.isAdmin, coachTeamList: p.actor.coachTeamList })),
      accountUserId: account?.id ?? null,
    },
  };
}

publicTeamPollsRouter.post("/", async (c) => {
  const body = await parse(CreateTeamPollDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await createTeamPoll(core, caller, body), 200, NO_STORE);
});

publicTeamPollsRouter.post("/list", async (c) => {
  const body = await parse(TeamPollRequestDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await listTeamPolls(core, caller), 200, NO_STORE);
});

publicTeamPollsRouter.post("/:pollId/results", async (c) => {
  const body = await parse(TeamPollResultsRequestDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await teamPollResults(core, caller, c.req.param("pollId"), { categories: body.categories }), 200, NO_STORE);
});

publicTeamPollsRouter.post("/:pollId/recipients", async (c) => {
  const body = await parse(TeamPollRecipientsRequestDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await teamPollRecipients(core, caller, c.req.param("pollId"), { status: body.status, categories: body.categories, q: body.q, cursor: body.cursor }), 200, NO_STORE);
});

publicTeamPollsRouter.post("/:pollId/close", async (c) => {
  const body = await parse(TeamPollRequestDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await closeTeamPoll(core, caller, c.req.param("pollId")), 200, NO_STORE);
});

publicTeamPollsRouter.post("/:pollId/reopen", async (c) => {
  const body = await parse(TeamPollReopenDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await reopenTeamPoll(core, caller, c.req.param("pollId"), body.closesAt), 200, NO_STORE);
});

publicTeamPollsRouter.post("/:pollId/delete", async (c) => {
  const body = await parse(TeamPollRequestDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  await deleteTeamPoll(core, caller, c.req.param("pollId"));
  return c.body(null, 204);
});

publicTeamPollsRouter.post("/:pollId/remind", async (c) => {
  const body = await parse(TeamPollRemindDtoSchema, c);
  const { core, caller } = await callerOf(c, body.tokens);
  return c.json(await remindTeamPoll(core, caller, c.req.param("pollId"), body), 200, NO_STORE);
});
