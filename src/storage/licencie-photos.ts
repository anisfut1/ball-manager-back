import { randomUUID } from "node:crypto";
import type { DbClient } from "../db/client.js";

/**
 * Photos de fiches joueurs (retour du club, 2026-10-08 : "insérer des
 * photos png/jpeg, compressées au max, stockées"). Écrites uniquement par
 * l'API (rôle service), au chemin aléatoire `club/licencié/uuid.ext`, et
 * servies par URL signée (voir `modules/licencies/photos.ts`).
 */
export const LICENCIE_PHOTOS_BUCKET = "licencie-photos";

/** Une photo déjà compressée côté navigateur (WebP 512 px ≈ 30-60 Ko) : 512 Ko suffit largement. */
export const MAX_LICENCIE_PHOTO_BYTES = 512 * 1024;

export const LICENCIE_PHOTO_TYPES = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" } as const;
export type LicenciePhotoType = keyof typeof LICENCIE_PHOTO_TYPES;

/** Cache navigateur / CDN d'une photo envoyée : pas plus long que la durée d'une URL signée. */
const PHOTO_CACHE_SECONDS = "3600";

/** Dépose la photo et renvoie son CHEMIN dans le bucket (ce qui est enregistré dans `photo_url`). */
export async function uploadLicenciePhoto(supabase: DbClient, clubId: string, licencieId: string, content: Buffer, contentType: LicenciePhotoType): Promise<string> {
  const path = `${clubId}/${licencieId}/${randomUUID()}.${LICENCIE_PHOTO_TYPES[contentType]}`;
  const { error } = await supabase.storage.from(LICENCIE_PHOTOS_BUCKET).upload(path, content, { contentType, upsert: false, cacheControl: PHOTO_CACHE_SECONDS });
  if (error) throw new Error(`Enregistrement de la photo échoué : ${error.message}`);
  return path;
}

/** Durée de validité d'une URL signée : une adresse copiée cesse de fonctionner au bout d'une heure. */
const SIGNED_URL_TTL_SECONDS = 3600;
/** Une URL déjà signée est resservie tant qu'il lui reste plus que ceci (l'adresse ne change pas à chaque réponse). */
const SIGNED_URL_MIN_REMAINING_MS = 30 * 60_000;
const SIGNED_CACHE_SWEEP_SIZE = 5_000;

/** Mémoire propre à l'instance (chemin → URL signée). Jamais journalisée. */
const signedCache = new Map<string, { url: string; expiresAt: number }>();

/** Réservé aux tests. */
export function resetSignedPhotoCache(): void {
  signedCache.clear();
}

/**
 * URL signées de plusieurs chemins, en un seul appel. Un chemin qui échoue est
 * simplement absent du résultat. Aucun contrôle de droits ici : voir
 * `modules/licencies/photos.ts`.
 */
export async function signPhotoPaths(supabase: DbClient, paths: readonly string[], now: number = Date.now()): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  const missing: string[] = [];
  for (const path of new Set(paths)) {
    const cached = signedCache.get(path);
    if (cached && cached.expiresAt - now > SIGNED_URL_MIN_REMAINING_MS) urls.set(path, cached.url);
    else missing.push(path);
  }
  if (missing.length === 0) return urls;

  const { data, error } = await supabase.storage.from(LICENCIE_PHOTOS_BUCKET).createSignedUrls(missing, SIGNED_URL_TTL_SECONDS);
  // Le message du stockage peut citer un chemin : il n'est pas repris.
  if (error || !data) throw new Error("signature refusée par le stockage");

  if (signedCache.size > SIGNED_CACHE_SWEEP_SIZE) {
    for (const [path, entry] of signedCache) if (entry.expiresAt - now <= SIGNED_URL_MIN_REMAINING_MS) signedCache.delete(path);
  }
  for (const item of data) {
    if (item.error || !item.signedUrl || !item.path) continue;
    signedCache.set(item.path, { url: item.signedUrl, expiresAt: now + SIGNED_URL_TTL_SECONDS * 1000 });
    urls.set(item.path, item.signedUrl);
  }
  return urls;
}

/**
 * Chemin dans le bucket d'une photo stockée par nous (URL publique complète ou
 * chemin seul), seulement s'il est sous `club/`. URL externe : `null`, jamais touchée.
 */
export function storedPhotoPath(stored: string | null, clubId: string): string | null {
  if (!stored) return null;
  const marker = `/storage/v1/object/public/${LICENCIE_PHOTOS_BUCKET}/`;
  const index = stored.indexOf(marker);
  if (index === -1 && stored.includes(":")) return null;
  let path: string;
  try {
    path = decodeURIComponent((index === -1 ? stored : stored.slice(index + marker.length)).split("?")[0]!);
  } catch {
    return null;
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return segments.length > 1 && segments[0] === clubId ? path : null;
}

/** Chemin de la photo de CETTE fiche (`club/licencié/…`), seul chemin qui peut être signé. */
export function licenciePhotoPath(stored: string | null, clubId: string, licencieId: string): string | null {
  const path = storedPhotoPath(stored, clubId);
  const segments = path?.split("/");
  return segments && segments.length > 2 && segments[1] === licencieId ? path : null;
}

export async function removeStoredLicenciePhoto(supabase: DbClient, url: string | null, clubId: string): Promise<void> {
  const path = storedPhotoPath(url, clubId);
  if (!path) return;
  const { error } = await supabase.storage.from(LICENCIE_PHOTOS_BUCKET).remove([path]);
  // Supabase Storage renvoie l'erreur au lieu de la lever : sans ceci, un échec serait invisible pour les appelants qui journalisent.
  if (error) throw new Error(`Suppression de la photo échouée : ${error.message}`);
}
