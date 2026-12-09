import type { DbClient } from "../../db/client.js";
import { appLinks } from "../../links/links.js";
import { buildLinkRequestEmail } from "../../email/account-emails.js";
import { isEmailConfigured, sendEmail } from "../../email/resend.js";
import { logError, logInfo } from "../../logger.js";

/**
 * Alerte du club à chaque NOUVELLE demande de rattachement sans preuve : e-mail aux
 * `club_admin` et `correspondant_club` actifs (aux `club_admin` seuls pour une fiche staff).
 * Le texte ne contient que le prénom et l'initiale du nom de la fiche, jamais l'adresse du
 * demandeur, la date de naissance ni le téléphone. Un envoi raté est journalisé SANS adresse
 * et ne fait jamais échouer la création du lien.
 */
interface Recipient {
  email: string;
  audience: "administrateur" | "responsable";
}

async function recipientsFor(db: DbClient, clubId: string, staffLicencie: boolean): Promise<Recipient[]> {
  const wanted = staffLicencie ? ["club_admin"] : ["club_admin", "correspondant_club"];
  const { data: memberships } = await db.from("club_memberships").select("id, user_id").eq("club_id", clubId).eq("status", "active");
  const ids = ((memberships ?? []) as { id: string; user_id: string }[]).map((m) => m.id);
  if (ids.length === 0) return [];
  const { data: grants } = await db.from("membership_roles").select("membership_id, role").in("membership_id", ids);
  const rolesOf = new Map<string, Set<string>>();
  for (const g of (grants ?? []) as { membership_id: string; role: string }[]) rolesOf.set(g.membership_id, (rolesOf.get(g.membership_id) ?? new Set()).add(g.role));
  const found = new Map<string, Recipient>();
  for (const m of (memberships ?? []) as { id: string; user_id: string }[]) {
    const roles = rolesOf.get(m.id);
    if (!roles || !wanted.some((r) => roles.has(r))) continue;
    try {
      const { data } = await db.auth.admin.getUserById(m.user_id);
      const email = data?.user?.email?.trim();
      if (!email) continue;
      const audience = roles.has("club_admin") ? "administrateur" : "responsable";
      const key = email.toLowerCase();
      if (found.get(key)?.audience !== "administrateur") found.set(key, { email, audience });
    } catch {
      // Compte illisible : ignoré, jamais bloquant.
    }
  }
  return [...found.values()];
}

/** Retourne le nombre d'e-mails envoyés. Ne lève jamais. */
export async function notifyClubOfPendingLink(db: DbClient, input: { clubId: string; linkId: string; licencieId: string; staff: boolean }): Promise<number> {
  try {
    const [{ data: club }, { data: licencie }] = await Promise.all([
      db.from("clubs").select("slug, name, logo_url, accent_color").eq("id", input.clubId).maybeSingle(),
      db.from("licencies").select("first_name, last_name").eq("club_id", input.clubId).eq("id", input.licencieId).maybeSingle(),
    ]);
    if (!club || !licencie) return 0;
    const recipients = await recipientsFor(db, input.clubId, input.staff);
    if (!isEmailConfigured()) {
      logInfo("alerte club : e-mail non configuré, aucun envoi", { clubId: input.clubId, linkId: input.linkId, destinataires: recipients.length });
      return 0;
    }
    const initial = (licencie.last_name ?? "").trim().charAt(0).toUpperCase();
    const label = `${(licencie.first_name ?? "").trim()}${initial ? ` ${initial}.` : ""}`;
    const link = appLinks().clubAdminPlayers(club.slug);
    const results = await Promise.all(
      recipients.map((r) =>
        sendEmail({ to: r.email, fromName: "Ball Manager", ...buildLinkRequestEmail({ club: { name: club.name, logoUrl: club.logo_url ?? null, accentColor: club.accent_color ?? null }, licencieLabel: label, staff: input.staff, audience: r.audience, link }) })
          .then(() => 1)
          .catch((error: unknown) => {
            logError("alerte club : e-mail de demande de rattachement non envoyé", error, { clubId: input.clubId, linkId: input.linkId });
            return 0;
          }),
      ),
    );
    const count = results.reduce<number>((sum, n) => sum + n, 0);
    logInfo("alerte club : demande de rattachement notifiée", { clubId: input.clubId, linkId: input.linkId, destinataires: recipients.length, envoyes: count });
    return count;
  } catch (error) {
    logError("alerte club : notification de demande de rattachement en erreur", error, { clubId: input.clubId, linkId: input.linkId });
    return 0;
  }
}
