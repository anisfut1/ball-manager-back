/**
 * Renommage des photos de licenciés (lot P-4.4). Les objets envoyés avant
 * P-4.1 ont un cache d'un an et une adresse publique déjà diffusée : chacun est
 * recopié sous un chemin neuf (cache 1 h), la fiche est mise à jour, puis
 * l'ancien est supprimé. Procédure : ops/README.md.
 *
 * La sortie ne contient que des comptes, des identifiants de fiche et des codes
 * fixes : jamais d'URL, de chemin, de nom, de clé ni de message d'erreur du
 * SDK (il peut citer un chemin ou une adresse).
 */
import type { DbClient } from "../../src/db/client.js";
import {
  LICENCIE_PHOTOS_BUCKET,
  LICENCIE_PHOTO_TYPES,
  licenciePhotoPath,
  removeStoredLicenciePhoto,
  signPhotoPaths,
  uploadLicenciePhoto,
  type LicenciePhotoType,
} from "../../src/storage/licencie-photos.js";

export interface Deps {
  argv: readonly string[];
  env: Record<string, string | undefined>;
  createClient: (url: string, serviceRoleKey: string) => DbClient;
  fetch: typeof fetch;
  print: (line: string) => void;
}

const SHORT_CACHE = "max-age=3600";
const PAGE_SIZE = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Options {
  projectRef: string;
  execute: boolean;
  expected: number | null;
}

interface StoredObject {
  cacheControl: string;
  mimetype: string;
}

interface Sheet {
  id: string;
  club_id: string;
  photo_url: string;
}

interface Photo {
  sheet: Sheet;
  path: string;
  type: LicenciePhotoType;
}

interface Anomaly {
  id: string;
  code: "chemin-hors-fiche" | "objet-absent" | "cache-inattendu" | "type-non-pris-en-charge";
}

type Failure = "telechargement" | "envoi" | "verification" | "mise-a-jour" | "mise-a-jour-incertaine" | "suppression-ancien";

function parseArgs(argv: readonly string[]): Options | null {
  const options: Options = { projectRef: "", execute: false, expected: null };
  for (const arg of argv) {
    const ref = /^--project-ref=([a-z0-9]+)$/.exec(arg);
    const expected = /^--expected=(\d+)$/.exec(arg);
    if (ref) options.projectRef = ref[1]!;
    else if (expected) options.expected = Number(expected[1]);
    else if (arg === "--execute") options.execute = true;
    else return null;
  }
  return options.projectRef ? options : null;
}

/** L'hôte doit être exactement `<ref>.supabase.co`, en HTTPS : sinon aucun appel n'est fait. */
function isProjectUrl(url: string, projectRef: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.host === `${projectRef}.supabase.co`;
  } catch {
    return false;
  }
}

async function loadSheets(db: DbClient): Promise<Sheet[]> {
  const sheets: Sheet[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await db
      .from("licencies")
      .select("id, club_id, photo_url")
      .not("photo_url", "is", null)
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error || !data) throw new Error("lecture des fiches");
    sheets.push(...(data as Sheet[]).filter((sheet) => sheet.photo_url));
    if (data.length < PAGE_SIZE) return sheets;
  }
}

/** Tous les objets du bucket, par chemin. */
async function listObjects(db: DbClient, prefix = "", found = new Map<string, StoredObject>()): Promise<Map<string, StoredObject>> {
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await db.storage.from(LICENCIE_PHOTOS_BUCKET).list(prefix, { limit: PAGE_SIZE, offset });
    if (error || !data) throw new Error("listage du bucket");
    for (const entry of data) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      // Un dossier n'a pas d'identifiant.
      if (entry.id === null) await listObjects(db, path, found);
      else found.set(path, { cacheControl: String(entry.metadata?.cacheControl ?? ""), mimetype: String(entry.metadata?.mimetype ?? "") });
    }
    if (data.length < PAGE_SIZE) return found;
  }
}

async function inventory(db: DbClient) {
  const sheets = await loadSheets(db);
  const objects = await listObjects(db);
  const toRename: Photo[] = [];
  const anomalies: Anomaly[] = [];
  const referenced = new Set<string>();
  let upToDate = 0;

  for (const sheet of sheets) {
    const path = licenciePhotoPath(sheet.photo_url, sheet.club_id, sheet.id);
    if (!path) {
      anomalies.push({ id: sheet.id, code: "chemin-hors-fiche" });
      continue;
    }
    referenced.add(path);
    const object = objects.get(path);
    if (!object) anomalies.push({ id: sheet.id, code: "objet-absent" });
    else if (sheet.photo_url === path) {
      if (object.cacheControl.includes(SHORT_CACHE)) upToDate += 1;
      else anomalies.push({ id: sheet.id, code: "cache-inattendu" });
    } else if (Object.hasOwn(LICENCIE_PHOTO_TYPES, object.mimetype)) toRename.push({ sheet, path, type: object.mimetype as LicenciePhotoType });
    else anomalies.push({ id: sheet.id, code: "type-non-pris-en-charge" });
  }

  /** Identifiant de fiche (2e segment du chemin) de chaque objet qu'aucune fiche ne référence. */
  const orphans = [...objects.keys()].filter((path) => !referenced.has(path)).map((path) => path.split("/")[1] ?? "");
  return { total: sheets.length, toRename, upToDate, anomalies, orphans };
}

function printOrphans(orphans: readonly string[], print: Deps["print"]): void {
  print(`Objets orphelins : ${orphans.length}`);
  for (const id of orphans) print(`  ${UUID.test(id) ? id : "(hors fiche)"} orphelin`);
}

async function isVerified(db: DbClient, path: string, size: number, fetcher: typeof fetch): Promise<boolean> {
  try {
    const url = (await signPhotoPaths(db, [path])).get(path);
    if (!url) return false;
    const response = await fetcher(url);
    const body = await response.arrayBuffer();
    return response.status === 200 && body.byteLength === size && (response.headers.get("cache-control") ?? "").includes(SHORT_CACHE);
  } catch {
    return false;
  }
}

/** La fiche pointe-t-elle sur le nouveau chemin ? Mise à jour conditionnelle : seulement si l'ancienne valeur est intacte. */
async function updateSheet(db: DbClient, sheet: Sheet, newPath: string): Promise<"done" | "not-done" | "unknown"> {
  try {
    const { data, error } = await db.from("licencies").update({ photo_url: newPath }).eq("id", sheet.id).eq("club_id", sheet.club_id).eq("photo_url", sheet.photo_url).select("id");
    if (!error && data?.length === 1) return "done";
  } catch {
    // Résultat incertain : la relecture tranche.
  }
  try {
    const { data, error } = await db.from("licencies").select("photo_url").eq("id", sheet.id).maybeSingle();
    if (error) return "unknown";
    return data?.photo_url === newPath ? "done" : "not-done";
  } catch {
    return "unknown";
  }
}

/** Un échec ici est sans gravité : l'objet resté sera signalé comme orphelin. */
async function discard(db: DbClient, path: string, clubId: string): Promise<void> {
  try {
    await removeStoredLicenciePhoto(db, path, clubId);
  } catch {
    // Voir ci-dessus.
  }
}

async function renamePhoto(db: DbClient, { sheet, path, type }: Photo, fetcher: typeof fetch): Promise<Failure | null> {
  let content: Buffer;
  try {
    const { data, error } = await db.storage.from(LICENCIE_PHOTOS_BUCKET).download(path);
    if (error || !data) return "telechargement";
    content = Buffer.from(await data.arrayBuffer());
  } catch {
    return "telechargement";
  }

  let newPath: string;
  try {
    newPath = await uploadLicenciePhoto(db, sheet.club_id, sheet.id, content, type);
  } catch {
    return "envoi";
  }

  if (!(await isVerified(db, newPath, content.length, fetcher))) {
    await discard(db, newPath, sheet.club_id);
    return "verification";
  }

  const update = await updateSheet(db, sheet, newPath);
  if (update === "unknown") return "mise-a-jour-incertaine";
  if (update === "not-done") {
    await discard(db, newPath, sheet.club_id);
    return "mise-a-jour";
  }

  try {
    await removeStoredLicenciePhoto(db, path, sheet.club_id);
  } catch {
    return "suppression-ancien";
  }
  return null;
}

async function rename({ createClient, fetch: fetcher, print }: Deps, options: Options, url: string, key: string): Promise<number> {
  const db = createClient(url, key);
  const before = await inventory(db);

  print(options.execute ? "Mode : exécution" : "Mode : à blanc (aucune écriture)");
  print(`Fiches avec photo : ${before.total}`);
  print(`URL complète (à traiter) : ${before.toRename.length}`);
  print(`Chemin seul avec cache 1 h (rien à faire) : ${before.upToDate}`);
  print(`Anomalies : ${before.anomalies.length}`);
  for (const { id, code } of before.anomalies) print(`  ${id} ${code}`);

  if (!options.execute) {
    printOrphans(before.orphans, print);
    return before.orphans.length > 0 ? 1 : 0;
  }
  if (options.expected !== before.toRename.length) {
    print(`Arrêt sans écriture : --expected doit valoir exactement le nombre de photos à traiter (${before.toRename.length}).`);
    return 1;
  }

  let renamed = 0;
  let failed = 0;
  for (const photo of before.toRename) {
    const failure = await renamePhoto(db, photo, fetcher);
    if (!failure) renamed += 1;
    else {
      failed += 1;
      print(`  ${photo.sheet.id} ${failure}`);
    }
  }
  print(`Renommées : ${renamed}`);
  print(`Échecs : ${failed}`);

  // Relecture du bucket : un ancien objet resté en place apparaît ici.
  const { orphans } = await inventory(db);
  printOrphans(orphans, print);
  return failed > 0 || orphans.length > 0 ? 1 : 0;
}

/** Renvoie le code de sortie. */
export async function main(deps: Deps): Promise<number> {
  const options = parseArgs(deps.argv);
  if (!options) {
    deps.print("Usage : --project-ref=<ref> [--execute --expected=<N>]");
    return 2;
  }
  const url = deps.env.SUPABASE_URL;
  const key = deps.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    deps.print("Arrêt : exporter SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY dans le terminal.");
    return 2;
  }
  if (!isProjectUrl(url, options.projectRef)) {
    deps.print("Arrêt : SUPABASE_URL ne correspond pas à --project-ref.");
    return 2;
  }
  try {
    return await rename(deps, options, url, key);
  } catch {
    deps.print("Arrêt : erreur inattendue (lecture de la base ou du stockage). Relancer à blanc pour voir l'état.");
    return 1;
  }
}
