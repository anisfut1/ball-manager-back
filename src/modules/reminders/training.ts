import type { DbClient } from "../../db/client.js";

/**
 * Qui doit répondre à un entraînement, UNE seule règle pour l'écran coach,
 * l'accueil, la relance manuelle et le rappel automatique.
 *
 * Effectif : licenciés actifs rattachés à l'équipe (`team_id`), SAUF ceux qui
 * coachent cette équipe (retour du club, 2026-10-10 : « faut pas demander au
 * coach s'il est dispo à l'entraînement »).
 */

/** Licencié coach (lien personnel) de cette équipe : jamais interrogé pour ses propres entraînements. */
export function coachesTeam(l: { public_coach?: boolean | null; coached_team_ids?: string[] | null }, teamId: string): boolean {
  return l.public_coach === true && (l.coached_team_ids ?? []).includes(teamId);
}

export interface RosterPlayer {
  id: string;
  first_name: string;
  last_name: string;
}

/** Effectif par équipe (coachs de l'équipe exclus). */
export async function trainingRosters(db: DbClient, clubId: string, teamIds: string[]): Promise<Map<string, RosterPlayer[]>> {
  const out = new Map<string, RosterPlayer[]>();
  if (teamIds.length === 0) return out;
  const { data } = await db.from("licencies").select("id, first_name, last_name, team_id, public_coach, coached_team_ids").eq("club_id", clubId).eq("active", true).in("team_id", teamIds);
  for (const l of data ?? []) {
    if (!l.team_id) continue;
    if (coachesTeam(l, l.team_id)) continue;
    out.set(l.team_id, [...(out.get(l.team_id) ?? []), { id: l.id, first_name: l.first_name, last_name: l.last_name }]);
  }
  return out;
}

/** Joueurs de l'équipe sans réponse (présent, absent ou incertain) à chaque séance donnée. */
export async function awaitingTrainingResponse(db: DbClient, clubId: string, occurrences: readonly { id: string; team_id: string }[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (occurrences.length === 0) return out;
  const [rosters, { data: responseRows }] = await Promise.all([
    trainingRosters(db, clubId, [...new Set(occurrences.map((o) => o.team_id))]),
    db.from("training_responses").select("occurrence_id, licencie_id").eq("club_id", clubId).in("occurrence_id", occurrences.map((o) => o.id)),
  ]);
  const answered = new Set(((responseRows ?? []) as { occurrence_id: string; licencie_id: string }[]).map((r) => `${r.occurrence_id}:${r.licencie_id}`));
  for (const o of occurrences) out.set(o.id, (rosters.get(o.team_id) ?? []).filter((p) => !answered.has(`${o.id}:${p.id}`)).map((p) => p.id));
  return out;
}
