import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { DbClient } from "../../db/client.js";
import type { AuthUser } from "../../auth/jwt.js";
import { badRequest, conflict, forbidden, notFound } from "../../api-error.js";
import { hasAnyRole, type ClubRole } from "../../tenancy/roles.js";
import { isPersonalLinkExpired } from "../public-tables/token.js";
import { licencieFromToken } from "../public/personal-token.js";
import { resolveDeviceSession } from "../device-auth/service.js";
import { isAccountAdminAnywhere } from "../device-auth/admin-session.js";
import { logError } from "../../logger.js";
import { notifyClubOfPendingLink } from "./notify.js";
import { lastInitial } from "../public/reduce.js";

/**
 * Comptes utilisateurs de l'espace licencié (docs/ACCOUNTS.md).
 *
 * Un compte suit un ou plusieurs licenciés via `account_licencie_links`. Le
 * rattachement est ACTIF tout de suite avec une preuve forte ; sans preuve
 * (`source: "request"`) il est `pending` et le club le valide ou le refuse. Le
 * club peut aussi retirer un rattachement (statut `refused`, qui bloque une
 * nouvelle demande sans preuve) ou retirer le compte entier du club.
 */

export type LinkStatus = "active" | "pending" | "refused";
export type LinkSource = "email_match" | "personal_link" | "device_session" | "invite" | "admin" | "request";

/** Licenciés suivis par un compte, au plus (parent d'une grande fratrie compris). */
export const MAX_LINKS_PER_ACCOUNT = 8;
/** Invitation d'un proche : 7 jours, usage unique. */
export const INVITE_TTL_MS = 7 * 86_400_000;

export interface AccountPerson {
  licencieId: string;
  firstName: string;
  lastName: string;
  teamId: string | null;
  status: LinkStatus;
}

interface LinkRow {
  id: string;
  licencie_id: string;
  status: LinkStatus;
}

/** Licenciés ACTIFS d'un compte dans ce club (ordre de rattachement). */
export async function activeLicencieIds(db: DbClient, clubId: string, userId: string): Promise<string[]> {
  return (await activeLinks(db, clubId, userId)).map((l) => l.licencieId);
}

/** Rattachement sans preuve : ne donne jamais de droits staff (hotfix, audit du 2026-12-09). */
export function isWeakLinkSource(source: LinkSource): boolean {
  return source === "request";
}

/**
 * Liens VALIDÉS d'un compte dans ce club : les seuls qui ouvrent un accès. Un
 * lien sans preuve non validé (`pending`, ou `request` encore actif) n'en fait
 * pas partie : le compte voit ce que voit un visiteur anonyme.
 */
export async function activeLinks(db: DbClient, clubId: string, userId: string): Promise<{ licencieId: string; source: LinkSource }[]> {
  return (await followedLinks(db, clubId, userId)).filter((l) => !isWeakLinkSource(l.source));
}

/** Licenciés que le compte demande à suivre sans que le club l'ait validé. */
export async function unvalidatedLicencieIds(db: DbClient, clubId: string, userId: string): Promise<string[]> {
  const { data } = await db.from("account_licencie_links").select("licencie_id, status, source").eq("club_id", clubId).eq("user_id", userId).in("status", ["active", "pending"]);
  return ((data ?? []) as { licencie_id: string; status: LinkStatus; source: LinkSource }[]).filter((r) => !isValidated(r)).map((r) => r.licencie_id);
}

const isValidated = (link: { status: LinkStatus; source: LinkSource }): boolean => link.status === "active" && !isWeakLinkSource(link.source);

/** Tous les liens `active` d'un compte dans ce club, avec leur source (ordre de rattachement). */
async function followedLinks(db: DbClient, clubId: string, userId: string): Promise<{ licencieId: string; source: LinkSource }[]> {
  const { data } = await db.from("account_licencie_links").select("licencie_id, source, created_at").eq("club_id", clubId).eq("user_id", userId).eq("status", "active").order("created_at", { ascending: true });
  return ((data ?? []) as { licencie_id: string; source: LinkSource }[]).map((r) => ({ licencieId: r.licencie_id, source: r.source }));
}

/** Tous les liens du compte dans ce club (actifs et en attente ; les refus ne sont pas montrés). */
export async function accountPeople(db: DbClient, clubId: string, userId: string): Promise<AccountPerson[]> {
  const { data } = await db.from("account_licencie_links").select("id, licencie_id, status, source, created_at").eq("club_id", clubId).eq("user_id", userId).in("status", ["active", "pending"]).order("created_at", { ascending: true });
  const links = (data ?? []) as (LinkRow & { source: LinkSource })[];
  if (links.length === 0) return [];
  const { data: rows } = await db.from("licencies").select("id, first_name, last_name, team_id").eq("club_id", clubId).in("id", links.map((l) => l.licencie_id));
  const byId = new Map(((rows ?? []) as { id: string; first_name: string; last_name: string; team_id: string | null }[]).map((l) => [l.id, l]));
  return links.flatMap((link) => {
    const l = byId.get(link.licencie_id);
    if (!l) return [];
    // Non validé : prénom et initiale seulement, comme pour un visiteur anonyme.
    if (!isValidated(link)) return [{ licencieId: l.id, firstName: l.first_name, lastName: lastInitial(l.last_name) ?? "", teamId: null, status: "pending" as const }];
    return [{ licencieId: l.id, firstName: l.first_name, lastName: l.last_name, teamId: l.team_id, status: link.status }];
  });
}

/** Adresses déjà connues pour ce licencié : la fiche (FBI) et ses liens personnels actifs. */
export async function knownEmails(db: DbClient, clubId: string, licencieId: string, now: Date = new Date()): Promise<Set<string>> {
  const emails = new Set<string>();
  const { data: licencie } = await db.from("licencies").select("email").eq("club_id", clubId).eq("id", licencieId).maybeSingle();
  const ficheEmail = (licencie as { email: string | null } | null)?.email;
  if (ficheEmail) emails.add(ficheEmail.trim().toLowerCase());
  const { data: tokens } = await db.from("licencie_public_tokens").select("email, expires_at").eq("club_id", clubId).eq("licencie_id", licencieId).is("revoked_at", null);
  for (const t of (tokens ?? []) as { email: string | null; expires_at: string | null }[]) {
    if (t.email && !isPersonalLinkExpired(t.expires_at, now)) emails.add(t.email.trim().toLowerCase());
  }
  return emails;
}

/** Rôles d'adhésion qui font d'une fiche une fiche « staff » (avec les drapeaux `public_admin`, `public_coach`, `public_coordinator`). */
export const STAFF_MEMBERSHIP_ROLES: readonly string[] = ["club_admin", "correspondant_club", "coach", "responsable_tables"];

/**
 * Fiche « staff » : un drapeau `public_*`, ou une adhésion ACTIVE du même club
 * liée à la fiche avec un rôle de gestion. Un rattachement sans preuve ne doit
 * jamais ouvrir ces droits (hotfix, audit du 2026-12-09).
 */
export async function isStaffLicencie(db: DbClient, clubId: string, licencieId: string): Promise<boolean> {
  const [{ data: licencie }, { data: memberships }] = await Promise.all([
    db.from("licencies").select("public_admin, public_coach, public_coordinator").eq("id", licencieId).eq("club_id", clubId).maybeSingle(),
    db.from("club_memberships").select("id").eq("club_id", clubId).eq("licencie_id", licencieId).eq("status", "active"),
  ]);
  const flags = licencie as { public_admin?: boolean | null; public_coach?: boolean | null; public_coordinator?: boolean | null } | null;
  if (flags?.public_admin === true || flags?.public_coach === true || flags?.public_coordinator === true) return true;
  const ids = ((memberships ?? []) as { id: string }[]).map((m) => m.id);
  if (ids.length === 0) return false;
  const { data: grants } = await db.from("membership_roles").select("role").in("membership_id", ids);
  return ((grants ?? []) as { role: string }[]).some((g) => STAFF_MEMBERSHIP_ROLES.includes(g.role));
}

async function upsertLink(db: DbClient, input: { clubId: string; userId: string; licencieId: string; status: LinkStatus; source: LinkSource; decidedBy?: string | null }, now: Date): Promise<LinkStatus> {
  const { data: existing } = await db.from("account_licencie_links").select("id, status, source").eq("user_id", input.userId).eq("licencie_id", input.licencieId).maybeSingle();
  const current = existing as { id: string; status: LinkStatus; source: LinkSource } | null;
  if (current?.status === "active") {
    // Une preuve forte remplace la source d'un lien sans preuve (sinon un titulaire déjà lié en `request` resterait sans droits).
    if (isWeakLinkSource(current.source) && !isWeakLinkSource(input.source)) {
      await db.from("account_licencie_links").update({ source: input.source, decided_at: now.toISOString(), decided_by: input.decidedBy ?? null }).eq("id", current.id);
    }
    // Un lien actif ne redescend jamais en attente ni en `request` par une nouvelle demande.
    // Un lien `request` encore actif n'est pas validé : il est annoncé en attente.
    return isWeakLinkSource(current.source) && isWeakLinkSource(input.source) ? "pending" : "active";
  }
  // Rattachement retiré par le club : seule une preuve forte (ou l'admin) le rétablit.
  if (current?.status === "refused" && input.source === "request") throw forbidden("Le club a retiré ce rattachement. Contacte le club.", "LINK_REMOVED_BY_CLUB");
  const decided = input.status === "active" ? { decided_at: now.toISOString(), decided_by: input.decidedBy ?? null } : { decided_at: null, decided_by: null };
  if (current) {
    await db.from("account_licencie_links").update({ status: input.status, source: input.source, ...decided }).eq("id", current.id);
  } else {
    const { error } = await db.from("account_licencie_links").insert({ club_id: input.clubId, user_id: input.userId, licencie_id: input.licencieId, status: input.status, source: input.source, ...decided });
    if (error) throw new Error(`Rattachement du compte échoué : ${error.message}`);
  }
  return input.status;
}

async function assertRoomForLink(db: DbClient, userId: string, licencieId: string): Promise<void> {
  const { data } = await db.from("account_licencie_links").select("licencie_id").eq("user_id", userId).in("status", ["active", "pending"]);
  const ids = new Set(((data ?? []) as { licencie_id: string }[]).map((r) => r.licencie_id));
  if (!ids.has(licencieId) && ids.size >= MAX_LINKS_PER_ACCOUNT) throw badRequest(`Un compte suit au plus ${MAX_LINKS_PER_ACCOUNT} licenciés.`, "TOO_MANY_LINKS");
}

async function assertLicencieInClub(db: DbClient, clubId: string, licencieId: string): Promise<void> {
  const { data } = await db.from("licencies").select("id").eq("club_id", clubId).eq("id", licencieId).maybeSingle();
  if (!data) throw notFound("Licencié introuvable.");
}

/**
 * « C'est moi / c'est mon enfant » après la recherche du nom : actif tout de
 * suite avec une preuve forte (lien personnel, adresse VÉRIFIÉE connue sur la
 * fiche) ; sinon `pending` jusqu'à la décision du club.
 */
export async function requestLink(
  db: DbClient,
  clubId: string,
  user: AuthUser,
  input: { licencieId: string; personalLinkToken?: string | null },
  now: Date = new Date(),
): Promise<LinkStatus> {
  await assertLicencieInClub(db, clubId, input.licencieId);
  await assertRoomForLink(db, user.id, input.licencieId);

  if (input.personalLinkToken) {
    const proven = await licencieFromToken(db, clubId, input.personalLinkToken);
    if (proven.id !== input.licencieId) throw forbidden("Ce lien personnel est celui d'une autre personne.", "TOKEN_MISMATCH");
    return upsertLink(db, { clubId, userId: user.id, licencieId: input.licencieId, status: "active", source: "personal_link" }, now);
  }

  const email = user.email?.trim().toLowerCase();
  if (email && user.emailConfirmed && (await knownEmails(db, clubId, input.licencieId, now)).has(email)) {
    return upsertLink(db, { clubId, userId: user.id, licencieId: input.licencieId, status: "active", source: "email_match" }, now);
  }
  // Sans preuve : demande EN ATTENTE, aucun accès tant que le club n'a pas validé (fiche staff ou non).
  // Un lien déjà actif (ancien lien `request`) reste actif ; un lien retiré par le club reste refusé.
  const { data: before } = await db.from("account_licencie_links").select("status").eq("user_id", user.id).eq("licencie_id", input.licencieId).maybeSingle();
  const status = await upsertLink(db, { clubId, userId: user.id, licencieId: input.licencieId, status: "pending", source: "request" }, now);
  // Un seul e-mail par demande : seulement quand le lien devient `pending` (pas pour une demande répétée ni un lien déjà actif).
  const previous = (before as { status: LinkStatus } | null)?.status;
  if (status === "pending" && previous !== "pending" && previous !== "active") {
    try {
      const { data: link } = await db.from("account_licencie_links").select("id").eq("user_id", user.id).eq("licencie_id", input.licencieId).maybeSingle();
      await notifyClubOfPendingLink(db, { clubId, linkId: (link as { id: string } | null)?.id ?? "", licencieId: input.licencieId, staff: await isStaffLicencie(db, clubId, input.licencieId) });
    } catch (error) {
      logError("alerte club : préparation de la notification en erreur", error, { clubId });
    }
  }
  return status;
}

/** Reprise d'une session d'appareil existante (app iOS d'avant les comptes) : toutes ses personnes deviennent actives sur le compte. */
export async function linkFromDeviceSession(db: DbClient, clubId: string, user: AuthUser, sessionSecret: string, now: Date = new Date()): Promise<string[]> {
  const session = await resolveDeviceSession(db, clubId, sessionSecret);
  if (!session || session.grants.length === 0) throw forbidden("Session d'appareil expirée ou révoquée.", "SESSION_INVALID");
  const ids = [...new Set(session.grants.map((g) => g.licencieId))];
  for (const licencieId of ids) {
    await assertRoomForLink(db, user.id, licencieId);
    await upsertLink(db, { clubId, userId: user.id, licencieId, status: "active", source: "device_session" }, now);
  }
  return ids;
}

export async function removeLink(db: DbClient, clubId: string, userId: string, licencieId: string): Promise<void> {
  await db.from("account_licencie_links").delete().eq("club_id", clubId).eq("user_id", userId).eq("licencie_id", licencieId);
}

// ─── Invitations d'un proche ────────────────────────────────────────────────

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/** Lien à partager (Messages, WhatsApp…) : seul un compte ACTIF à preuve forte sur ce licencié peut inviter. */
export async function createInvite(db: DbClient, clubId: string, userId: string, licencieId: string, now: Date = new Date()): Promise<{ code: string; expiresAt: string }> {
  const link = (await followedLinks(db, clubId, userId)).find((l) => l.licencieId === licencieId);
  if (!link) throw forbidden("Tu ne suis pas ce licencié.", "NOT_LINKED");
  // Un lien sans preuve (`request`) ne peut pas « blanchir » l'accès par une invitation (source `invite`, réputée forte), quelle que soit la fiche.
  if (isWeakLinkSource(link.source)) {
    throw forbidden("Le club n'a pas encore validé ton rattachement : tu ne peux pas inviter de proche. Contacte le club.", "LINK_REQUIRES_CLUB_VALIDATION");
  }
  const code = randomBytes(18).toString("base64url");
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString();
  const { error } = await db.from("account_invites").insert({ club_id: clubId, licencie_id: licencieId, invited_by: userId, code_hash: hashCode(code), expires_at: expiresAt });
  if (error) throw new Error(`Création de l'invitation échouée : ${error.message}`);
  return { code, expiresAt };
}

export async function acceptInvite(db: DbClient, clubId: string, user: AuthUser, code: string, now: Date = new Date()): Promise<string> {
  const invalid = () => badRequest("Invitation invalide, déjà utilisée ou expirée. Demande-en une nouvelle.", "INVITE_INVALID");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(code)) throw invalid();
  const { data } = await db.from("account_invites").select("id, licencie_id, expires_at, accepted_at").eq("club_id", clubId).eq("code_hash", hashCode(code)).maybeSingle();
  const invite = data as { id: string; licencie_id: string; expires_at: string; accepted_at: string | null } | null;
  if (!invite || invite.accepted_at || new Date(invite.expires_at).getTime() <= now.getTime()) throw invalid();
  await assertRoomForLink(db, user.id, invite.licencie_id);
  // Usage unique : la mise à jour ne passe que si personne ne l'a acceptée entre-temps.
  const { data: claimed } = await db.from("account_invites").update({ accepted_at: now.toISOString(), accepted_by: user.id }).eq("id", invite.id).is("accepted_at", null).select("id");
  if (!claimed || claimed.length === 0) throw invalid();
  await upsertLink(db, { clubId, userId: user.id, licencieId: invite.licencie_id, status: "active", source: "invite" }, now);
  return invite.licencie_id;
}

// ─── Administration du club ─────────────────────────────────────────────────

export interface AdminLinkRow {
  id: string;
  licencieId: string;
  firstName: string;
  lastName: string;
  email: string | null;
  status: LinkStatus;
  source: LinkSource;
  createdAt: string;
}

export async function listClubLinks(db: DbClient, clubId: string, filter: { status?: LinkStatus; licencieId?: string }): Promise<AdminLinkRow[]> {
  let query = db.from("account_licencie_links").select("id, user_id, licencie_id, status, source, created_at").eq("club_id", clubId).order("created_at", { ascending: false }).limit(500);
  if (filter.status) query = query.eq("status", filter.status);
  if (filter.licencieId) query = query.eq("licencie_id", filter.licencieId);
  const { data } = await query;
  const rows = (data ?? []) as { id: string; user_id: string; licencie_id: string; status: LinkStatus; source: LinkSource; created_at: string }[];
  if (rows.length === 0) return [];
  const { data: licencies } = await db.from("licencies").select("id, first_name, last_name").eq("club_id", clubId).in("id", [...new Set(rows.map((r) => r.licencie_id))]);
  const byId = new Map(((licencies ?? []) as { id: string; first_name: string; last_name: string }[]).map((l) => [l.id, l]));
  const emails = new Map<string, string | null>();
  await Promise.all(
    [...new Set(rows.map((r) => r.user_id))].map(async (id) => {
      const { data: user } = await db.auth.admin.getUserById(id);
      emails.set(id, user?.user?.email ?? null);
    }),
  );
  return rows.map((r) => ({
    id: r.id,
    licencieId: r.licencie_id,
    firstName: byId.get(r.licencie_id)?.first_name ?? "",
    lastName: byId.get(r.licencie_id)?.last_name ?? "",
    email: emails.get(r.user_id) ?? null,
    status: r.status,
    source: r.source,
    createdAt: r.created_at,
  }));
}

/** Qui décide : l'utilisateur et ses rôles dans CE club. */
export interface LinkDecider {
  id: string;
  roles: readonly ClubRole[];
}

/**
 * Le club valide (`active`, source `admin` : preuve forte) ou refuse une
 * demande. Fiche staff : `club_admin` seulement. Pas d'auto-validation. Seule
 * une demande `pending` se décide ; un lien `request` déjà actif peut aussi
 * être confirmé (« à vérifier »). Un lien `refused` reste refusé (définitif).
 */
export async function decideLink(db: DbClient, clubId: string, linkId: string, decision: "active" | "refused", actor: LinkDecider, now: Date = new Date()): Promise<void> {
  const { data } = await db.from("account_licencie_links").select("id, user_id, licencie_id, status, source").eq("club_id", clubId).eq("id", linkId).maybeSingle();
  const link = data as { id: string; user_id: string; licencie_id: string; status: LinkStatus; source: LinkSource } | null;
  if (!link) throw notFound("Demande introuvable.");
  if (!hasAnyRole(actor.roles, ["club_admin"]) && (await isStaffLicencie(db, clubId, link.licencie_id))) {
    throw forbidden("Cette fiche donne des droits de gestion : seul un administrateur du club peut décider.", "STAFF_LINK_REQUIRES_ADMIN");
  }
  if (decision === "active" && link.user_id === actor.id) throw forbidden("Tu ne peux pas valider ta propre demande.", "SELF_DECISION");
  const confirmsWeakLink = decision === "active" && link.status === "active" && isWeakLinkSource(link.source);
  if (link.status !== "pending" && !confirmsWeakLink) throw conflict("Cette demande n'est plus en attente.", "LINK_NOT_PENDING");
  // Garde de concurrence : la décision ne passe que si le lien n'a pas changé d'état entre-temps.
  const { data: updated } = await db
    .from("account_licencie_links")
    .update({ status: decision, ...(decision === "active" ? { source: "admin" as const } : {}), decided_at: now.toISOString(), decided_by: actor.id })
    .eq("club_id", clubId)
    .eq("id", linkId)
    .eq("status", link.status)
    .select("id");
  if (!updated || updated.length === 0) throw conflict("Cette demande n'est plus en attente.", "LINK_NOT_PENDING");
}

export interface QueueItem {
  id: string;
  licencieId: string;
  firstName: string;
  lastName: string;
  requesterEmail: string | null;
  status: "pending" | "active";
  source: "request";
  isStaff: boolean;
  createdAt: string;
  canDecide: boolean;
}

/**
 * File « à valider » : demandes `pending` et liens `request` actifs « à vérifier ».
 * Le `correspondant_club` ne voit pas les fiches staff (réservées au `club_admin`).
 * Colonnes lues : prénom, nom, e-mail du COMPTE ; jamais date de naissance, téléphone ni e-mail de la fiche.
 */
export async function listReviewQueue(db: DbClient, clubId: string, roles: readonly ClubRole[]): Promise<QueueItem[]> {
  const { data } = await db.from("account_licencie_links").select("id, user_id, licencie_id, status, created_at").eq("club_id", clubId).eq("source", "request").in("status", ["pending", "active"]).order("created_at", { ascending: false }).limit(500);
  const rows = (data ?? []) as { id: string; user_id: string; licencie_id: string; status: "pending" | "active"; created_at: string }[];
  if (rows.length === 0) return [];
  const isAdmin = hasAnyRole(roles, ["club_admin"]);
  const licencieIds = [...new Set(rows.map((r) => r.licencie_id))];
  const { data: licencies } = await db.from("licencies").select("id, first_name, last_name").eq("club_id", clubId).in("id", licencieIds);
  const names = new Map(((licencies ?? []) as { id: string; first_name: string; last_name: string }[]).map((l) => [l.id, l]));
  const staff = new Map(await Promise.all(licencieIds.map(async (id) => [id, await isStaffLicencie(db, clubId, id)] as const)));
  const visible = rows.filter((r) => names.has(r.licencie_id) && (isAdmin || !staff.get(r.licencie_id)));
  const emails = new Map<string, string | null>();
  await Promise.all(
    [...new Set(visible.map((r) => r.user_id))].map(async (id) => {
      const { data: user } = await db.auth.admin.getUserById(id);
      emails.set(id, user?.user?.email ?? null);
    }),
  );
  return visible.map((r) => ({
    id: r.id,
    licencieId: r.licencie_id,
    firstName: names.get(r.licencie_id)!.first_name,
    lastName: names.get(r.licencie_id)!.last_name,
    requesterEmail: emails.get(r.user_id) ?? null,
    status: r.status,
    source: "request" as const,
    isStaff: staff.get(r.licencie_id) === true,
    createdAt: r.created_at,
    canDecide: true,
  }));
}

/**
 * Le club retire un rattachement : le lien passe à `refused` (et non supprimé)
 * pour que le compte ne puisse pas le redemander aussitôt.
 */
export async function deleteClubLink(db: DbClient, clubId: string, linkId: string, adminId: string, now: Date = new Date()): Promise<void> {
  const { data } = await db.from("account_licencie_links").update({ status: "refused", decided_at: now.toISOString(), decided_by: adminId }).eq("club_id", clubId).eq("id", linkId).select("id");
  if (!data || data.length === 0) throw notFound("Lien introuvable.");
}

/**
 * Le club retire un COMPTE (quelqu'un a fait n'importe quoi) : tous ses
 * rattachements dans ce club sont retirés, ses jetons push du club effacés.
 * Si le compte ne suit plus personne ailleurs, il est supprimé entièrement.
 * Un compte admin d'un club n'est jamais supprimé par cette voie.
 */
export async function removeAccountFromClub(db: DbClient, clubId: string, linkId: string, adminId: string, now: Date = new Date()): Promise<{ accountDeleted: boolean }> {
  const { data: link } = await db.from("account_licencie_links").select("user_id").eq("club_id", clubId).eq("id", linkId).maybeSingle();
  const userId = (link as { user_id: string } | null)?.user_id;
  if (!userId) throw notFound("Lien introuvable.");
  if (userId === adminId) throw badRequest("Tu ne peux pas retirer ton propre compte.", "SELF_REMOVAL");
  await db.from("account_licencie_links").update({ status: "refused", decided_at: now.toISOString(), decided_by: adminId }).eq("club_id", clubId).eq("user_id", userId);
  await db.from("account_push_tokens").delete().eq("club_id", clubId).eq("user_id", userId);

  const { data: elsewhere } = await db.from("account_licencie_links").select("id").eq("user_id", userId).neq("club_id", clubId).in("status", ["active", "pending"]).limit(1);
  if ((elsewhere ?? []).length > 0) return { accountDeleted: false };
  const { data: memberships } = await db.from("club_memberships").select("id").eq("user_id", userId).limit(1);
  if ((memberships ?? []).length > 0) return { accountDeleted: false };
  const { error } = await db.auth.admin.deleteUser(userId);
  if (error) throw new Error(`Suppression du compte échouée : ${error.message}`);
  return { accountDeleted: true };
}

// ─── Suppression du compte ──────────────────────────────────────────────────

export const ADMIN_ACCOUNT_MESSAGE = "Tu es administrateur d'un club : demande à un autre administrateur de te retirer ce rôle, ou écris à contact@ball-manager.fr.";

/**
 * Suppression du COMPTE (guideline Apple 5.1.1(v)) : l'utilisateur Auth, et
 * en cascade ses liens, invitations acceptées et jetons push. Les fiches
 * sportives restent au club. Un compte `club_admin` actif dans n'importe quel
 * club est refusé (le club ne doit pas se retrouver sans admin par erreur).
 */
export async function deleteAccount(db: DbClient, userId: string): Promise<void> {
  if (await isAccountAdminAnywhere(db, userId)) throw forbidden(ADMIN_ACCOUNT_MESSAGE, "ADMIN_ACCOUNT");
  const { error } = await db.auth.admin.deleteUser(userId);
  if (error) throw new Error(`Suppression du compte échouée : ${error.message}`);
}

// ─── Codes de vérification (création de compte) ─────────────────────────────

export const SIGNUP_CODE_TTL_MS = 30 * 60_000;
export const SIGNUP_CODE_MAX_ATTEMPTS = 5;

export function generateSignupCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function hashSignupCode(userId: string, code: string): string {
  return createHash("sha256").update(`${userId}:${code}`).digest("hex");
}

export function signupCodeMatches(userId: string, code: string, expectedHash: string): boolean {
  const a = Buffer.from(hashSignupCode(userId, code), "hex");
  const b = Buffer.from(expectedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
