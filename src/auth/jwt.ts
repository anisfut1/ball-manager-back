import { createAnonSupabaseClient } from "../db/client.js";
import { unauthorized } from "../api-error.js";

export interface AuthUser {
  id: string;
  email: string | null;
  /** Adresse vérifiée (code reçu par email) : seule une adresse vérifiée peut prouver un lien avec une fiche. */
  emailConfirmed?: boolean;
  /** Session Supabase du jeton (claim `session_id`) ; `null` s'il n'en porte pas. */
  sessionId?: string | null;
}

const BEARER_PREFIX = "Bearer ";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Claim `session_id` — à ne lire que sur un jeton DÉJÀ validé par Supabase Auth : aucune signature n'est vérifiée ici. */
function sessionIdClaim(verifiedToken: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from(verifiedToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { session_id?: unknown } | null;
    const id = claims?.session_id;
    return typeof id === "string" && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Extrait le JWT de l'en-tête `Authorization: Bearer <jwt>` — jamais un autre format. */
export function extractBearerToken(authorizationHeader: string | undefined): string {
  if (!authorizationHeader?.startsWith(BEARER_PREFIX)) {
    throw unauthorized("En-tête Authorization manquant ou invalide (attendu: Bearer <jwt>).");
  }
  return authorizationHeader.slice(BEARER_PREFIX.length).trim();
}

/**
 * Valide le JWT Supabase Auth du frontend en appelant l'API Auth de
 * Supabase (`auth.getUser(token)`) — pas une vérification de signature
 * locale : ça garantit qu'un jeton révoqué/expiré est bien rejeté sans que
 * ce backend ait besoin de connaître ou faire tourner la logique de
 * rotation de clés de Supabase Auth (voir docs/AUTH.md).
 */
export async function verifyAccessToken(token: string): Promise<AuthUser> {
  const supabase = createAnonSupabaseClient();
  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data.user) {
    throw unauthorized("Jeton invalide ou expiré.");
  }

  return { id: data.user.id, email: data.user.email ?? null, emailConfirmed: Boolean(data.user.email_confirmed_at), sessionId: sessionIdClaim(token) };
}
