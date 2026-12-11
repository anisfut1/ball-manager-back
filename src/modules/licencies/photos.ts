import type { Context, MiddlewareHandler } from "hono";
import { createServiceSupabaseClient } from "../../db/client.js";
import type { DbClient } from "../../db/client.js";
import { logError } from "../../logger.js";
import { licenciePhotoPath, signPhotoPaths } from "../../storage/licencie-photos.js";
import { accountFromRequest, bearerSessionSecret, deviceSessionFromRequest, personalTokenFrom } from "../public/credential.js";
import { licencieFromToken } from "../public/personal-token.js";
import { isAdult } from "../public/age.js";
import { activeLinks } from "../user-accounts/service.js";

/**
 * Photos des licenciés (docs/LICENCIES.md) — SEUL point de sortie. Aucune route
 * ne recopie `photo_url` : les réponses sont construites avec `photoUrl: null`,
 * puis complétées par `attachPhotos`. Un oubli donne donc `null`, jamais
 * l'adresse stockée.
 *
 *  - visiteur anonyme, compte avec un seul lien non validé : rien ;
 *  - majeur : tout membre du club ou visiteur reconnu ;
 *  - mineur ou âge inconnu : admins, fiche liée, joueurs / parents et coachs
 *    de l'équipe de la fiche (`team_id`).
 */

declare module "hono" {
  interface ContextVariableMap {
    /** Posé dès qu'une URL signée est renvoyée (voir `signedPhotosNoStore`). */
    signedPhotoUrls: boolean;
  }
}

/** Ce que la requête prouve, toutes preuves réunies. */
interface PhotoActor {
  recognized: boolean;
  admin: boolean;
  ownIds: Set<string>;
  teamIds: Set<string>;
  coachTeamIds: Set<string> | "ALL";
}

/** Fiche dont on demande la photo. La date de naissance sert au calcul d'âge et ne sort jamais. */
interface PhotoSubject {
  id: string;
  club_id: string;
  birth_date: string | null;
  team_id: string | null;
  photo_url: string | null;
}

export type PhotoSigner = (licencieIds: readonly string[]) => Promise<Map<string, string>>;

function canSeePhoto(subject: PhotoSubject, actor: PhotoActor, timeZone: string, now: Date): boolean {
  if (!actor.recognized) return false;
  if (actor.admin || actor.ownIds.has(subject.id) || isAdult(subject.birth_date, now, timeZone)) return true;
  const team = subject.team_id;
  return team !== null && (actor.teamIds.has(team) || actor.coachTeamIds === "ALL" || actor.coachTeamIds.has(team));
}

/** Une preuve invalide (jeton expiré, lien inconnu…) ne compte pas : elle ne bloque jamais la réponse. */
async function proof<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch {
    return null;
  }
}

async function loadPhotoActor(c: Context, db: DbClient, clubId: string): Promise<PhotoActor> {
  const actor: PhotoActor = { recognized: false, admin: false, ownIds: new Set(), teamIds: new Set(), coachTeamIds: new Set() };
  const addCoachTeam = (teamId: string | null) => {
    if (teamId === null) actor.coachTeamIds = "ALL";
    else if (actor.coachTeamIds !== "ALL") actor.coachTeamIds.add(teamId);
  };

  // Routes du club : compte déjà vérifié par `requireAuth` ; espace public : preuves de la requête.
  const authenticated = (c.get("user" as never) as { id: string } | undefined)?.id;
  const userId = authenticated ?? (bearerSessionSecret(c.req) ? undefined : (await proof(() => accountFromRequest(c.req)))?.id);
  if (userId) {
    const links = await activeLinks(db, clubId, userId);
    for (const link of links) actor.ownIds.add(link.licencieId);
    const { data: membership } = await db.from("club_memberships").select("id, licencie_id").eq("club_id", clubId).eq("user_id", userId).eq("status", "active").maybeSingle();
    if (links.length > 0 || membership) actor.recognized = true;
    if (membership) {
      if (membership.licencie_id) actor.ownIds.add(membership.licencie_id);
      const { data: roles } = await db.from("membership_roles").select("role, scope_team_id").eq("membership_id", membership.id);
      for (const r of roles ?? []) {
        if (r.role === "club_admin") actor.admin = true;
        if (r.role === "coach") addCoachTeam(r.scope_team_id ?? null);
      }
    }
  }

  const session = bearerSessionSecret(c.req) ? await proof(() => deviceSessionFromRequest(c.req, db, clubId)) : null;
  for (const grant of session?.grants ?? []) {
    actor.ownIds.add(grant.licencieId);
    actor.recognized = true;
  }

  const token = personalTokenFrom(c.req);
  const holder = token ? await proof(() => licencieFromToken(db, clubId, token)) : null;
  if (holder) {
    actor.ownIds.add(holder.id);
    actor.recognized = true;
  }

  if (actor.ownIds.size === 0) return actor;
  const ids = [...actor.ownIds];
  const [{ data: sheets }, { data: sheetMemberships }] = await Promise.all([
    db.from("licencies").select("id, team_id, active, public_admin, public_coach, coached_team_ids").eq("club_id", clubId).in("id", ids),
    db.from("club_memberships").select("id").eq("club_id", clubId).eq("status", "active").in("licencie_id", ids),
  ]);
  for (const sheet of sheets ?? []) {
    if (sheet.public_admin === true) actor.admin = true;
    if (!sheet.active) continue;
    if (sheet.team_id) actor.teamIds.add(sheet.team_id);
    if (sheet.public_coach === true) for (const teamId of sheet.coached_team_ids ?? []) addCoachTeam(teamId);
  }
  const membershipIds = (sheetMemberships ?? []).map((m) => m.id);
  if (membershipIds.length > 0) {
    const { data: admins } = await db.from("membership_roles").select("membership_id").in("membership_id", membershipIds).eq("role", "club_admin");
    if ((admins ?? []).length > 0) actor.admin = true;
  }
  return actor;
}

/**
 * Signeur d'une requête : URL signées des fiches que le demandeur a le droit de
 * voir, signées en un lot. En cas d'erreur : aucune photo, jamais un 500.
 */
export function photoSigner(c: Context, clubId: string, timeZone: string): PhotoSigner {
  let actor: Promise<PhotoActor> | null = null;
  return async (licencieIds) => {
    const urls = new Map<string, string>();
    const ids = [...new Set(licencieIds.filter(Boolean))];
    if (ids.length === 0) return urls;
    try {
      // D'abord les colonnes ouvertes aux membres, avec le client de la requête : sans photo à signer,
      // aucune lecture en rôle service (la date de naissance n'est lue que pour les fiches avec photo).
      const reader = (c.get("supabase" as never) as DbClient | undefined) ?? createServiceSupabaseClient();
      const { data, error } = await reader.from("licencies").select("id, club_id, team_id, photo_url").eq("club_id", clubId).in("id", ids);
      if (error) throw new Error("lecture des fiches refusée");
      const withPhoto = ((data ?? []) as Omit<PhotoSubject, "birth_date">[]).flatMap((sheet) => {
        const path = sheet.club_id === clubId ? licenciePhotoPath(sheet.photo_url, clubId, sheet.id) : null;
        return path ? [{ sheet, path }] : [];
      });
      if (withPhoto.length === 0) return urls;

      const db = createServiceSupabaseClient();
      const { data: births, error: birthError } = await db.from("licencies").select("id, birth_date").eq("club_id", clubId).in("id", withPhoto.map(({ sheet }) => sheet.id));
      if (birthError) throw new Error("lecture des dates de naissance refusée");
      const birthOf = new Map(((births ?? []) as { id: string; birth_date: string | null }[]).map((l) => [l.id, l.birth_date]));
      const candidates = withPhoto.map(({ sheet, path }) => ({ subject: { ...sheet, birth_date: birthOf.get(sheet.id) ?? null }, path }));

      const viewer = await (actor ??= loadPhotoActor(c, db, clubId));
      const now = new Date();
      const allowed = candidates.filter(({ subject }) => canSeePhoto(subject, viewer, timeZone, now));
      const signed = await signPhotoPaths(db, allowed.map(({ path }) => path));
      for (const { subject, path } of allowed) {
        const url = signed.get(path);
        if (url) urls.set(subject.id, url);
      }
    } catch (error) {
      logError("Signature de photos impossible", error, { clubId });
    }
    if (urls.size > 0) c.set("signedPhotoUrls", true);
    return urls;
  };
}

/** Complète les `photoUrl` d'une réponse, en un seul lot. */
export async function attachPhotos(signer: PhotoSigner, people: readonly { id: string; photoUrl?: string | null }[]): Promise<void> {
  const urls = await signer(people.map((p) => p.id));
  for (const person of people) person.photoUrl = urls.get(person.id) ?? null;
}

/** Une réponse qui contient une URL signée n'est jamais mise en cache. */
export const signedPhotosNoStore: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.get("signedPhotoUrls")) c.header("Cache-Control", "private, no-store");
};
