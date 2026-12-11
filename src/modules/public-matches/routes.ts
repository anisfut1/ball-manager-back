import { Hono } from "hono";
import { z } from "zod";
import type { DbClient } from "../../db/client.js";
import { badRequest, notFound } from "../../api-error.js";
import { appLinks } from "../../links/links.js";
import { formatTeamNameWithGender } from "../../util/team-name.js";
import { buildTeamCalendarIcs } from "./ics.js";
import { resolvePublicClub, type PublicClub } from "../public/club-resolver.js";
import { photoSigner } from "../licencies/photos.js";
import { listMatchesForClub, loadMatchDetails } from "../matches/shared.js";
import { loadMatchDocuments } from "../documents/shared.js";
import type { TeamDto } from "../../contracts/clubs.js";
import { loadClubStandings } from "../standings/shared.js";
import { isClubViewer, loadAdultIds, setExposureHeaders } from "../public/viewer.js";
import { reduceIdentity, reducedId } from "../public/reduce.js";
import type { MatchDetailsDto } from "../../contracts/matches.js";

/**
 * Vue PUBLIQUE en lecture seule des matchs (retour du club, 2026-09-29 :
 * "je veux une vue publique avec toutes les infos en vue directe, sans les
 * boutons etc, en gros sans les fonctions admin, et sans compte, en libre
 * service"). Contrairement au module `public-tables` (auto-affectation),
 * il n'y a ICI aucune identité à prouver — pas de jeton personnel, pas de
 * `?token=` : ce module ne fait QUE relire les mêmes données que verrait
 * un membre du club non-admin authentifié, réutilisant EXACTEMENT le même
 * moteur (`matches/shared.ts`, `documents/shared.ts`) pour ne jamais
 * diverger du comportement authentifié.
 *
 * Deux garde-fous volontaires, jamais contournables depuis ce routeur :
 * - Aucune URL de téléchargement de document original (`loadMatchDocuments`
 *   appelé avec `canDownload: false` en dur, jamais une variable) — déjà
 *   réservé à `club_admin` côté authentifié (§34 de la demande).
 * - Aucune route d'écriture (dérogation créer/répondre, vérifier sur FBI) —
 *   ce routeur n'a QUE des `GET`.
 *
 * Toute lecture Supabase utilise le rôle service (`resolvePublicClub`, RLS
 * bypass) : c'est CE CODE, pas la RLS, qui garantit qu'un visiteur ne voit
 * jamais les données d'un AUTRE club (même raisonnement que
 * `public-tables`, voir docs/MULTI_TENANCY.md). Monté à
 * `/v1/public/clubs/:clubSlug` (voir src/api/v1/index.ts), aux côtés de
 * `publicTablesRouter`.
 */

interface PublicMatchesEnv {
  Variables: {
    supabase: DbClient;
    publicClub: PublicClub;
  };
}

export const publicMatchesRouter = new Hono<PublicMatchesEnv>();

publicMatchesRouter.use("*", resolvePublicClub<PublicMatchesEnv>());

/** GET /v1/public/clubs/:clubSlug/teams — pour le filtre "équipe" de la liste des matchs, mêmes colonnes que la route authentifiée. */
publicMatchesRouter.get("/teams", async (c) => {
  const club = c.get("publicClub");
  const { data, error } = await c.get("supabase").from("teams").select("id, name, category, sexe, numero_equipe, active").eq("club_id", club.id).order("name");

  if (error) throw new Error(`Lecture des équipes échouée : ${error.message}`);

  const teams: TeamDto[] = (data ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    category: row.category,
    sexe: row.sexe,
    numeroEquipe: row.numero_equipe,
    active: row.active,
  }));

  return c.json({ teams });
});

/** Matchs passés gardés dans le flux iCal ; aucune borne vers l'avenir. */
const CALENDAR_PAST_DAYS = 30;

/**
 * GET /v1/public/clubs/:clubSlug/teams/:teamId/calendar.ics — flux iCal des
 * matchs d'une équipe, à abonner dans un agenda. Mêmes matchs que la liste
 * publique (`listMatchesForClub`), aucune donnée de personne, la session est
 * ignorée : la réponse peut donc être mise en cache.
 */
publicMatchesRouter.get("/teams/:teamId/calendar.ics", async (c) => {
  const club = c.get("publicClub");
  const db = c.get("supabase");
  // Équipe inconnue, d'un autre club ou identifiant invalide : le même 404 qu'un club inconnu.
  const teamId = z.string().uuid().safeParse(c.req.param("teamId"));
  if (!teamId.success) throw notFound("Club introuvable.");
  const { data: team, error } = await db.from("teams").select("id, name, sexe").eq("club_id", club.id).eq("id", teamId.data).maybeSingle();
  if (error) throw new Error(`Lecture de l'équipe échouée : ${error.message}`);
  if (!team) throw notFound("Club introuvable.");

  const now = new Date();
  const from = new Date(now.getTime() - CALENDAR_PAST_DAYS * 86_400_000).toISOString();
  const { matches } = await listMatchesForClub(db, club, { teamId: teamId.data, from, limit: "200" });
  // Sans l'origine de la requête : le corps mis en cache ne dépend pas de l'appelant.
  const links = appLinks();
  const ics = buildTeamCalendarIcs({
    clubName: club.name,
    teamName: formatTeamNameWithGender(team.name, team.sexe),
    matches,
    now,
    matchUrl: (matchId) => links.match(club.slug, matchId),
  });

  return c.body(ics, 200, {
    "Content-Type": "text/calendar; charset=utf-8",
    "Content-Disposition": 'inline; filename="calendar.ics"',
    "Cache-Control": "public, max-age=900, s-maxage=3600, stale-while-revalidate=86400",
    "X-Robots-Tag": "noindex",
  });
});

/** GET /v1/public/clubs/:clubSlug/matches — mêmes filtres/pagination que `GET /v1/clubs/:clubId/matches` (voir `matches/shared.ts#listMatchesForClub`). */
publicMatchesRouter.get("/matches", async (c) => {
  const club = c.get("publicClub");
  const result = await listMatchesForClub(c.get("supabase"), club, c.req.query());
  // Dérogations jamais exposées sans compte (retour du club, 2026-10-01 : « tout
  // ce qui est dérogation ça doit pas être visible au public, seulement aux
  // admin et admin du club »).
  return c.json({ ...result, matches: result.matches.map((m) => ({ ...m, derogationStatus: null })) });
});

/**
 * Anonyme : chaque personne (joueurs des deux équipes, coachs, officiels, table) en prénom + initiale,
 * photo nulle ; `licencieId` conservé pour un majeur lié, `null` sinon (mineur, âge inconnu, adversaire
 * sans fiche). Les champs restent présents (clients publiés). `birth_date` n'est jamais lue ici.
 */
export function reducePeople(dto: MatchDetailsDto, adults: ReadonlySet<string>): MatchDetailsDto {
  const reduce = <T extends { firstName: string | null; lastName: string | null; licencieId: string | null }>(p: T): T => ({
    ...p,
    ...reduceIdentity(p.firstName, p.lastName),
    licencieId: reducedId(p.licencieId, p.licencieId !== null && adults.has(p.licencieId)),
  });
  return {
    ...dto,
    participants: dto.participants.map(reduce),
    coaches: dto.coaches.map(reduce),
    officials: dto.officials.map(reduce),
    tableOfficials: dto.tableOfficials.map(reduce),
    stats: dto.stats.map((s) => ({ ...reduce(s), photoUrl: null })),
  };
}

/** GET /v1/public/clubs/:clubSlug/matches/:matchId — fiche complète (composition, stats, officiels, e-Marque), voir `matches/shared.ts#loadMatchDetails`. */
publicMatchesRouter.get("/matches/:matchId", async (c) => {
  const club = c.get("publicClub");
  const matchId = c.req.param("matchId");
  if (!matchId) throw badRequest("Paramètre de route :matchId manquant.");

  const db = c.get("supabase");
  // Visiteur du club : détail complet, comme avant. Anonyme : personnes réduites (voir `reducePeople`).
  const viewer = await isClubViewer(c.req, db, club.id);
  setExposureHeaders(c, viewer);
  const dto = await loadMatchDetails(db, club, matchId, viewer ? { photos: photoSigner(c, club.id, club.timezone) } : {});
  // Garde-fou de publication (processus e-Marque, 2026-10-06 : "un coup les
  // stats sont fausses") : une lecture "à vérifier" (total des points ≠
  // score officiel, maillot en double...) ou en erreur n'est JAMAIS
  // affichée au public — l'onglet indique simplement qu'elle est en cours
  // de vérification ; l'admin du club la voit, avec la raison.
  const unpublished = dto.emarque.status === "needs_review" || dto.emarque.status === "error";
  const published = unpublished ? { ...dto, participants: [], coaches: [], stats: [] } : dto;
  if (viewer) return c.json(published);

  const everyone = [...published.participants, ...published.coaches, ...published.officials, ...published.tableOfficials, ...published.stats];
  const adults = await loadAdultIds(db, club.id, everyone.map((p) => p.licencieId), club.timezone);
  return c.json(reducePeople(published, adults));
});

/**
 * GET /v1/public/clubs/:clubSlug/matches/:matchId/documents — liste des
 * documents e-Marque, `downloadUrl` toujours `null` (aucune URL signée
 * générée pour un visiteur anonyme, `canDownload: false` en dur).
 */
publicMatchesRouter.get("/matches/:matchId/documents", async (c) => {
  const club = c.get("publicClub");
  const matchId = c.req.param("matchId");
  if (!matchId) throw badRequest("Paramètre de route :matchId manquant.");

  const documents = await loadMatchDocuments(c.get("supabase"), club, matchId, false);
  return c.json({ documents });
});

/**
 * GET /v1/public/clubs/:clubSlug/matches/:matchId/derogation — conservée pour
 * compatibilité des clients existants, mais renvoie TOUJOURS `null` : les
 * dérogations sont réservées aux club_admin / platform_admin (retour du club,
 * 2026-10-01), jamais lues ni exposées pour un visiteur anonyme.
 */
/**
 * GET /v1/public/clubs/:clubSlug/standings — classements FFBB des poules
 * où le club est engagé (retour du club, 2026-10-01 : onglet « Résultats »
 * de l'espace public). Données publiques FFBB, lecture seule.
 */
publicMatchesRouter.get("/standings", async (c) => {
  const standings = await loadClubStandings(c.get("supabase"), c.get("publicClub").id);
  return c.json({ standings });
});

publicMatchesRouter.get("/matches/:matchId/derogation", (c) => c.json({ derogation: null }));
