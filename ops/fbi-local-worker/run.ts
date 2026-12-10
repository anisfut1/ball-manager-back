/**
 * Worker FBI local (2026-10-07) : récupère les feuilles e-Marque avec le code
 * de PRODUCTION depuis un poste dont l'accès à FBI fonctionne (Mac du club),
 * à la place de Vercel, en gardant UNE session FBI ouverte :
 *
 * - un seul navigateur Chromium, lancé au démarrage et gardé ouvert ;
 * - une connexion FBI, puis la MÊME session réutilisée à chaque passe :
 *   aucune connexion tant qu'elle est authentifiée, aucune déconnexion ;
 * - chaque passe (15 min) commence par vérifier la session (page d'accueil
 *   FBI) ; renvoi vers l'identification = session expirée, journalisée avec
 *   ses preuves, traitements de la passe arrêtés. Nouvelle connexion : UNE
 *   seule, au plus tôt à la passe suivante et 12 min après la précédente
 *   (`FBI_LOCAL_RELOGIN=never` pour l'interdire) ;
 * - FBI injoignable (requête anonyme avant chaque passe) : passe sautée,
 *   session conservée ;
 * - prise de relais : bail de 5 min sur `fbi_paused_until`, renouvelé chaque
 *   minute et avant chaque job — Vercel ne se connecte plus à FBI ; libéré à l'arrêt
 *   (Ctrl+C), expiré seul si le poste s'éteint.
 *
 * Tous les jobs FBI du club passent par CETTE session : feuilles e-Marque,
 * calendrier (`reconcile_schedule`), dérogations (`check_all_derogations`,
 * `check_derogation`), test de connexion — et les ÉCRITURES (dérogation
 * officielle, réponse à une dérogation, 2026-10-20) : surveillées toutes les
 * quelques secondes entre deux passes, traitées aussitôt pendant que la
 * personne attend la réponse dans l'app ou sur le site. Le parsing des feuilles et les
 * stats restent faits par l'API.
 *
 * Configuration : `.env.fbi-local` à la racine (voir README), sur le poste.
 * Journal : `fbi-local-worker-<date>.jsonl` (jamais d'identifiant, de mot de
 * passe ni de valeur de cookie).
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname } from "node:os";

const ENV_FILE = ".env.fbi-local";
if (!existsSync(ENV_FILE)) {
  console.error(`Fichier ${ENV_FILE} introuvable à la racine du dépôt — voir ops/fbi-local-worker/README.md.`);
  process.exit(1);
}
process.loadEnvFile(ENV_FILE);
// Sans la clé de chiffrement (variable « Sensitive » sur Vercel, illisible) :
// mot de passe FBI saisi au démarrage, gardé en mémoire le temps du processus.
// Clé factice uniquement pour la validation de configuration (jamais utilisée).
const ASK_PASSWORD = !process.env.FBI_CREDENTIALS_ENCRYPTION_KEY;
if (ASK_PASSWORD) process.env.FBI_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32).toString("base64");
process.env.BROWSER_FBI_ENABLED = "true";
process.env.FBI_LOCAL_BROWSER = "1";
// Requis par la validation de configuration de l'API, inutilisés ici.
process.env.CRON_SECRET ||= "worker-local-non-utilise";
process.env.FRONTEND_ORIGINS ||= "http://localhost";
// Notifications (synchro FFBB : match déplacé/annulé) : mises en file ici,
// envoyées par Vercel (cron /internal/cron/push), seul à avoir les clés APNs.
process.env.PUSH_QUEUE_ONLY = "1";

// Service macOS (service/install.sh) : pas de veille tant que ce processus vit.
// `caffeinate -w` s'arrête de lui-même quand le worker s'arrête.
if (process.platform === "darwin" && process.env.FBI_LOCAL_CAFFEINATE === "1") {
  spawn("/usr/bin/caffeinate", ["-is", "-w", String(process.pid)], { stdio: "ignore", detached: true }).unref();
}

// Cadence (2026-10-07, après les premières passes : ~3 s de travail réel par
// feuille, la pause de 20 s dominait) — même session, aucune connexion en plus.
// Passes espacées de 15 min (2026-10-22, au lieu de 5) : les écritures
// attendues dans l'app restent surveillées toutes les 4 s (base seule).
const INTERVAL_MIN = Number(process.env.FBI_LOCAL_INTERVAL_MIN || 15);
const MAX_JOBS_PER_PASS = Number(process.env.FBI_LOCAL_MAX_JOBS_PER_PASS || 10);
const PAUSE_BETWEEN_JOBS_MS = Number(process.env.FBI_LOCAL_PAUSE_MS || 5_000);
const RELOGIN = process.env.FBI_LOCAL_RELOGIN !== "never";
/**
 * Feuilles e-Marque (2026-12-08) : depuis le 21/11, FBI bloque l'adresse du
 * poste 4 à 5 h presque après chaque recherche de feuille (26 blocages sur 33
 * accès suivants, contre 1 sur 44 avant), dérogations comprises. Les feuilles
 * restent récupérées (stats des joueurs), mais en dernier, une seule par passe,
 * au plus une toutes les `FBI_LOCAL_EMARQUE_GAP_MIN` minutes (60 par défaut).
 * `FBI_LOCAL_EMARQUE=0` les coupe sur ce poste.
 */
const EMARQUE_LOCAL = process.env.FBI_LOCAL_EMARQUE !== "0";
const EMARQUE_GAP_MS = Number(process.env.FBI_LOCAL_EMARQUE_GAP_MIN || 60) * 60_000;
let lastEmarqueAt = 0;
const emarqueAllowedNow = (): boolean => EMARQUE_LOCAL && Date.now() - lastEmarqueAt >= EMARQUE_GAP_MS;
/**
 * FBI injoignable : la sonde s'espace (15, 30, 60 puis 120 min) au lieu de
 * revenir à chaque passe — un blocage en cours n'est pas relancé par nos
 * propres essais. Une écriture attendue (dérogation) garde sa propre cadence.
 */
let unreachableStreak = 0;
let nextProbeAt = 0;
/**
 * Sortie de veille (2026-12-08 : Mac capot fermé sur batterie, réveils de
 * moins d'une minute) : le réseau n'est pas encore revenu, la première requête
 * FBI échoue et passait pour un blocage. Un trou de plus de 30 s dans ce
 * battement signale un réveil ; on laisse alors 60 s au réseau avant FBI.
 */
const WAKE_GAP_MS = 30_000;
const WAKE_GRACE_MS = 60_000;
let lastHeartbeat = Date.now();
let wokeAt = 0;
setInterval(() => {
  const now = Date.now();
  if (now - lastHeartbeat > WAKE_GAP_MS) wokeAt = now;
  lastHeartbeat = now;
}, 5_000);
const justWokeUp = (): boolean => Date.now() - wokeAt < WAKE_GRACE_MS;
/**
 * Bail FBI court, renouvelé chaque minute tant que le worker tourne (retour du
 * club, 2026-10-22 : Mac en veille de 18:02 à 18:33, envois de dérogations
 * restés en attente parce que le bail de 30 min courait encore). Poste
 * endormi ou worker arrêté : Vercel reprend la main en 5 min au plus.
 */
const LEASE_MIN = 5;
const LEASE_RENEW_MS = 60_000;
/** Bail FFBB inchangé (synchro horaire, pas d'envoi attendu par quelqu'un). */
const FFBB_LEASE_MIN = 30;
const WRITE_POLL_MS = Number(process.env.FBI_LOCAL_WRITE_POLL_MS || 4_000);
const BASE_URL = process.env.FBI_BASE_URL || "https://extranet.ffbb.com/fbi";
/** Entrée du trousseau macOS où lire le mot de passe FBI (voir `service/install.sh`). */
const KEYCHAIN_SERVICE = process.env.FBI_LOCAL_KEYCHAIN_SERVICE || "ball-manager-fbi";
const KEYCHAIN_ACCOUNT = "fbi";

const { createServiceSupabaseClient } = await import("../../src/db/client.js");
const { claimNextLocalJob } = await import("../../src/jobs/claim.js");
const { enqueueEmarqueDiscoveryJobsForClub } = await import("../../src/jobs/enqueue-emarque.js");
const { enqueueFbiVerificationJobsForClub } = await import("../../src/jobs/enqueue-fbi-verifications.js");
const { processReconcileScheduleJob } = await import("../../src/jobs/process-reconcile-schedule.js");
const { processCheckAllDerogationsJob } = await import("../../src/jobs/process-check-all-derogations.js");
const { processCheckDerogationJob } = await import("../../src/jobs/process-check-derogation.js");
const { processImportLicencesJob } = await import("../../src/jobs/process-import-licences.js");
const { processDerogationWriteJob } = await import("../../src/jobs/process-derogation-write.js");
const { claimNextFbiWriteJob } = await import("../../src/modules/derogations/fbi-write-routing.js");
const { captureSalleForm } = await import("./capture-salle.js");
const { processDiscoverEmarqueJobInSession } = await import("../../src/jobs/process-discover-emarque.js");
const { checkFbiReachability, recordFbiReachability, recentFbiCredentialLogin } = await import("../../src/integrations/fbi/fbi-diagnostics.js");
const { getFbiCredentials } = await import("../../src/integrations/fbi/credentials-store.js");
const { launchServerlessBrowser } = await import("../../src/integrations/fbi/browser-launcher.js");
const { BrowserFbiClient } = await import("../../src/integrations/fbi/browser-client.js");
const selectors = await import("../../src/integrations/fbi/selectors.js");
const { ask } = await import("../fbi-session-worker/prompt.js");
const { syncAllDueClubs } = await import("../../src/integrations/ffbb/scheduler.js");
const { FfbbPublicProvider } = await import("../../src/integrations/ffbb/public-provider.js");
const { FFBB_LOCAL_LEASE_KEY } = await import("../../src/integrations/ffbb/local-lease.js");
type Session = Awaited<ReturnType<InstanceType<typeof BrowserFbiClient>["login"]>>;

const supabase = createServiceSupabaseClient();
const workerId = `local#${hostname()}`;
const logFile = `fbi-local-worker-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;

function record(event: string, data: Record<string, unknown> = {}, message?: string): void {
  appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`);
  console.log(`[${new Date().toISOString()}] ${message ?? event}`);
}

// Synchro FFBB depuis ce poste (2026-10-19) : api.ffbb.app refuse l'adresse
// de Vercel depuis le 13/10 mais répond à celle du club. `FFBB_LOCAL=0` pour
// la laisser à Vercel.
const FFBB_LOCAL = process.env.FFBB_LOCAL !== "0";

async function setFfbbLease(until: Date | null): Promise<void> {
  const { error } = await supabase
    .from("platform_settings")
    .upsert({ key: FFBB_LOCAL_LEASE_KEY, value: until ? until.toISOString() : "", updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) record("ffbb_lease_error", { error: error.message }, `bail FFBB : écriture impossible (${error.message})`);
}

/** Clubs dont la synchro FFBB est due (même planification que Vercel, pause de 6 h après un refus 403). */
async function syncFfbbIfDue(): Promise<void> {
  await setFfbbLease(new Date(Date.now() + FFBB_LEASE_MIN * 60_000));
  try {
    const result = await syncAllDueClubs(supabase, new FfbbPublicProvider());
    if (result.clubsDue > 0) record("ffbb_sync", { ...result }, `synchro FFBB : ${result.clubsSynced} club(s) à jour, ${result.clubsFailed} en erreur`);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    record("ffbb_sync", { error: message }, `synchro FFBB en erreur : ${message}`);
  }
}

let leaseRenewedAt = 0;

/** Renouvelle le bail FBI au plus une fois par minute (boucle d'attente, avant chaque job). */
async function renewLease(): Promise<void> {
  if (Date.now() - leaseRenewedAt < LEASE_RENEW_MS) return;
  leaseRenewedAt = Date.now();
  await setLease(new Date(Date.now() + LEASE_MIN * 60_000));
}

async function setLease(until: Date | null): Promise<void> {
  const { error } = await supabase
    .from("platform_settings")
    .upsert({ key: "fbi_paused_until", value: until ? until.toISOString() : "", updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) record("lease_error", { error: error.message }, `bail Vercel : écriture impossible (${error.message})`);
}

// Club dont le compte FBI est utilisé (un seul aujourd'hui ; `FBI_LOCAL_CLUB_ID` pour choisir).
async function resolveClubId(): Promise<string> {
  if (process.env.FBI_LOCAL_CLUB_ID) return process.env.FBI_LOCAL_CLUB_ID;
  const { data, error } = await supabase.from("fbi_credentials").select("club_id");
  if (error || !data || data.length === 0) throw new Error(`aucun identifiant FBI en base (${error?.message ?? "table vide"})`);
  if (data.length > 1) throw new Error("plusieurs clubs ont des identifiants FBI : préciser FBI_LOCAL_CLUB_ID dans .env.fbi-local");
  return data[0].club_id;
}

const clubId = await resolveClubId();

/**
 * Mot de passe FBI rangé dans le trousseau macOS (service lancé au démarrage
 * du Mac, 2026-11-27 : aucun terminal pour le saisir). Jamais écrit sur disque
 * en clair ni journalisé. `null` s'il n'y est pas (ou hors macOS).
 */
function passwordFromKeychain(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const value = execFileSync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return value.replace(/\n$/, "") || null;
  } catch {
    return null;
  }
}

let typedCredentials: { username: string; password: string } | null = null;
if (ASK_PASSWORD) {
  const interactive = Boolean(process.stdin.isTTY);
  const { data } = await supabase.from("fbi_credentials").select("username").eq("club_id", clubId).maybeSingle();
  const stored = passwordFromKeychain();
  if (!stored && !interactive) {
    console.error(
      `Mot de passe FBI introuvable : ni FBI_CREDENTIALS_ENCRYPTION_KEY dans ${ENV_FILE}, ni entrée « ${KEYCHAIN_SERVICE} » dans le trousseau, ` +
        "et aucun terminal pour le saisir. Voir ops/fbi-local-worker/README.md, « Service automatique ».",
    );
    process.exit(1);
  }
  const username = data?.username || (await ask("Identifiant FBI : ", false));
  // Identifiant affiché seulement à l'écran d'un terminal, jamais dans un journal de service.
  if (interactive) console.log(`Identifiant FBI : ${username}`);
  const password = stored ?? (await ask("Mot de passe FBI (masqué, gardé en mémoire seulement) : ", true));
  if (stored) record("credentials_source", { source: "keychain" }, "mot de passe FBI lu dans le trousseau macOS");
  typedCredentials = { username, password };
}
const browser = await launchServerlessBrowser();
/**
 * Trace des requêtes envoyées à FBI (2026-12-08) : chemin seulement (jamais
 * la requête ni un identifiant), compté par job, pour savoir ce qui précède
 * un blocage de FBI. Remis à zéro après chaque job journalisé.
 */
const fbiRequests = new Map<string, number>();
/** Chemin sans paramètre de matrice : FBI y accroche `;jsessionid=…`, à ne jamais journaliser. */
const safePath = (url: URL): string => url.pathname.split(";")[0] ?? "";
const tracedNewContext = browser.newContext.bind(browser);
browser.newContext = async (options) => {
  const context = await tracedNewContext(options);
  // Requêtes réellement servies (bloquées et échouées exclues ; une réponse
  // du cache disque compte encore, celle du cache mémoire non).
  context.on("requestfinished", (request) => {
    try {
      const url = new URL(request.url());
      if (!url.hostname.endsWith("ffbb.com")) return;
      const key = `${request.method()} ${safePath(url)}`;
      fbiRequests.set(key, (fbiRequests.get(key) ?? 0) + 1);
    } catch {
      // URL illisible : ignorée.
    }
  });
  return context;
};
function takeFbiRequests(): { total: number; byPath: Record<string, number> } {
  const byPath = Object.fromEntries([...fbiRequests.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25));
  const total = [...fbiRequests.values()].reduce((sum, n) => sum + n, 0);
  fbiRequests.clear();
  return { total, byPath };
}
// Session complète (scripts FBI chargés) : le calendrier et les dérogations en ont besoin.
// Pas de limite Vercel ici : le détail de CHAQUE dérogation (demandeur, motif,
// horaire demandé, réponse) a le temps d'être lu, jamais tronqué à 220 s.
// Détail des dérogations : une page toutes les 5 s au plus (FBI_LOCAL_DETAIL_PAUSE_MS),
// seulement pour les dérogations nouvelles ou modifiées, arrêt si FBI ne répond plus.
const client = new BrowserFbiClient({
  baseUrl: BASE_URL,
  browser,
  derogationDetailBudgetMs: 25 * 60_000,
  derogationDetailPauseMs: Number(process.env.FBI_LOCAL_DETAIL_PAUSE_MS || 5_000),
});
let session: Session | null = null;
let sessionSince: string | null = null;
let expiredOnce = false;

async function jsessionFingerprint(): Promise<string | null> {
  if (!session) return null;
  const cookie = (await session.context.cookies(BASE_URL)).find((c) => c.name === "JSESSIONID");
  return cookie ? createHash("sha256").update(cookie.value).digest("hex").slice(0, 10) : null;
}

/** Page d'accueil FBI dans la session gardée : authentifiée, renvoyée vers l'identification, ou erreur réseau (jamais devinée). */
async function checkSession(): Promise<"authenticated" | "expired" | "network_error"> {
  if (!session) return "expired";
  const before = await jsessionFingerprint();
  try {
    const response = await session.page.goto(`${BASE_URL}/accueil.fbi`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const finalPath = safePath(new URL(session.page.url()));
    const passwordField = await selectors.looksLikeLoginPage(session.page);
    const expired = /\/(identification|connexion)\.fbi/.test(finalPath) || passwordField;
    record("session_check", { status: response?.status() ?? null, finalPath, passwordField, jsessionBefore: before, jsessionAfter: await jsessionFingerprint(), sessionSince }, `session : ${expired ? "EXPIRÉE (renvoi vers l'identification)" : "authentifiée"} — ouverte depuis ${sessionSince}`);
    return expired ? "expired" : "authenticated";
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : String(error);
    record("session_check", { error: message, sessionSince }, `session : vérification impossible (${message}) — session conservée`);
    return "network_error";
  }
}

/** UNE connexion, sans nouvel essai. */
async function loginOnce(): Promise<boolean> {
  const credentials = typedCredentials ?? (await getFbiCredentials(supabase, clubId));
  if (!credentials) {
    record("login", { ok: false, error: "aucun identifiant FBI" }, "connexion impossible : aucun identifiant FBI en base");
    return false;
  }
  await supabase.from("fbi_integration_status").upsert({ club_id: clubId, last_credential_login_at: new Date().toISOString() }, { onConflict: "club_id" });
  try {
    session = await client.login(credentials);
    sessionSince = new Date().toISOString();
    record("login", { ok: true, jsession: await jsessionFingerprint() }, "connexion FBI réussie — session gardée ouverte");
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    record("login", { ok: false, error: message }, `connexion FBI échouée : ${message} (pas de nouvel essai avant la passe suivante)`);
    return false;
  }
}

async function dropSession(): Promise<void> {
  // Fermeture locale seulement : aucune requête de déconnexion vers FBI.
  await session?.context.close().catch(() => undefined);
  session = null;
  sessionSince = null;
}

async function pass(): Promise<void> {
  leaseRenewedAt = 0;
  await renewLease();
  // FFBB d'abord : indépendant de FBI (une passe FBI sautée ne bloque pas les matchs).
  if (FFBB_LOCAL) await syncFfbbIfDue();

  // Matchs tout juste passés « joués » (synchro FFBB) : recherche de feuille
  // créée dès cette passe, sans attendre le planificateur de l'API (base seule).
  const enqueued = EMARQUE_LOCAL ? await enqueueEmarqueDiscoveryJobsForClub(supabase, clubId).catch(() => null) : null;
  if (enqueued?.jobsCreated) record("enqueued", { jobsCreated: enqueued.jobsCreated }, `${enqueued.jobsCreated} nouvelle(s) feuille(s) e-Marque à chercher`);
  // Dérogations + calendrier : une fois par jour (idempotent, base seule),
  // même sans aucun match à traiter.
  const verifications = await enqueueFbiVerificationJobsForClub(supabase, clubId).catch(() => null);
  if (verifications?.checkAllDerogationsCreated || verifications?.reconcileScheduleCreated) {
    record("enqueued", { verifications }, "vérification quotidienne des dérogations et du calendrier planifiée");
  }

  let dueQuery = supabase.from("fbi_jobs").select("id").eq("status", "pending").eq("club_id", clubId).lte("scheduled_at", new Date().toISOString());
  // Feuille pas encore permise (coupées ou trop tôt) : elle ne doit pas faire toucher FBI.
  if (!emarqueAllowedNow()) dueQuery = dueQuery.neq("type", "discover_emarque");
  const { data: due, error } = await dueQuery;
  if (error) return record("pass_skipped", { error: error.message }, `lecture des jobs impossible : ${error.message}`);
  // Rien de dû : aucun accès à FBI, même pas la vérification (même règle que
  // le cron Vercel ; 2026-10-22, « intervalles de 5 min, ça va me faire ban ») —
  // la session est revérifiée à la prochaine passe qui a du travail.
  if (!due || due.length === 0) return record("idle", {}, `aucun job FBI à traiter, aucun accès à FBI${session ? " (session gardée ouverte)" : ""}`);

  if (justWokeUp()) return record("pass_skipped", { wokeAt: new Date(wokeAt).toISOString() }, "sortie de veille : FBI attendu une minute, le temps que le réseau revienne");
  if (Date.now() < nextProbeAt) return record("pass_skipped", { nextProbeAt: new Date(nextProbeAt).toISOString() }, `FBI injoignable aux dernières passes : prochain essai à ${new Date(nextProbeAt).toISOString()}`);
  const reachability = await checkFbiReachability(undefined);
  await recordFbiReachability(supabase, reachability);
  if (reachability.ok) unreachableStreak = 0;
  else {
    unreachableStreak += 1;
    nextProbeAt = Date.now() + Math.min(15 * 2 ** (unreachableStreak - 1), 120) * 60_000 - 60_000;
  }
  if (!reachability.ok) {
    return record("pass_skipped", { reachability }, `FBI injoignable (${reachability.error ?? `HTTP ${reachability.httpStatus}`}) : passe sautée, session conservée`);
  }

  if (session) {
    const state = await checkSession();
    if (state === "network_error") return;
    if (state === "expired") {
      expiredOnce = true;
      record("session_expired", { sessionSince }, "session FBI expirée : traitements de cette passe arrêtés");
      await dropSession();
      return;
    }
  }

  if (!session) {
    if (expiredOnce && !RELOGIN) return record("pass_skipped", {}, "session expirée et FBI_LOCAL_RELOGIN=never : aucune nouvelle connexion");
    const lastLogin = await recentFbiCredentialLogin(supabase, clubId);
    if (lastLogin) return record("pass_skipped", { lastLogin }, `dernière connexion FBI à ${lastLogin.toISOString()} (< 12 min) : connexion à la passe suivante`);
    if (!(await loginOnce())) return;
  }

  for (let done = 0; done < MAX_JOBS_PER_PASS && session; done += 1) {
    // Une écriture attendue par quelqu'un passe avant la suite de la passe.
    await processWriteJobs();
    if (!session) break;
    await renewLease();
    const job = await claimNextLocalJob(supabase, clubId, workerId, { includeEmarque: emarqueAllowedNow() });
    if (!job) break;
    if (done > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_BETWEEN_JOBS_MS));
    // Heure notée AVANT la feuille : une feuille en erreur compte aussi dans la pause d'une heure.
    if (job.type === "discover_emarque") lastEmarqueAt = Date.now();
    const outcome = await runJob(job, session);
    record("job", { jobId: job.id, type: job.type, matchId: job.match_id, outcome, fbiRequests: takeFbiRequests() }, `${JOB_LABELS[job.type] ?? job.type}${job.match_id ? ` (match ${job.match_id})` : ""} : ${outcome}`);
    // Erreur : on n'enchaîne pas, la session est revérifiée à la passe suivante.
    if (outcome.startsWith("erreur")) break;
    // Une feuille e-Marque au plus par passe, et rien après (voir EMARQUE_LOCAL).
    if (job.type === "discover_emarque") break;
  }
}

/**
 * Écritures FBI en file (dérogation officielle, réponse) : traitées tout de
 * suite dans la session gardée. Session expirée ou absente : UNE connexion,
 * aux mêmes conditions qu'une passe ; sinon l'écriture attend la passe suivante.
 */
async function processWriteJobs(): Promise<void> {
  // Réseau pas encore revenu après une veille : l'envoi attend la minute suivante.
  if (justWokeUp()) return;
  await processCaptureRequest();
  for (;;) {
    const { data: waiting } = await supabase
      .from("fbi_jobs")
      .select("id")
      .eq("club_id", clubId)
      .in("type", ["create_derogation", "respond_derogation"])
      .eq("status", "pending")
      .lte("scheduled_at", new Date().toISOString())
      .limit(1)
      .maybeSingle();
    if (!waiting) return;
    if (session && (await checkSession()) === "expired") {
      expiredOnce = true;
      await dropSession();
    }
    if (!session) {
      if (expiredOnce && !RELOGIN) return record("write_waiting", {}, "envoi FBI en attente : session expirée et FBI_LOCAL_RELOGIN=never");
      const lastLogin = await recentFbiCredentialLogin(supabase, clubId);
      if (lastLogin) return record("write_waiting", { lastLogin }, `envoi FBI en attente : dernière connexion à ${lastLogin.toISOString()} (< 12 min)`);
      if (!(await loginOnce())) return;
    }
    await renewLease();
    const job = await claimNextFbiWriteJob(supabase, clubId, workerId);
    if (!job || !session) return;
    const outcome = await runJob(job, session);
    record("job", { jobId: job.id, type: job.type, matchId: job.match_id, outcome, fbiRequests: takeFbiRequests() }, `${JOB_LABELS[job.type] ?? job.type}${job.match_id ? ` (match ${job.match_id})` : ""} : ${outcome}`);
  }
}

/**
 * Relevé en lecture seule demandé à distance (`platform_settings.fbi_capture_request`
 * = "salle") : formulaire de modification de salle, jamais enregistré.
 */
async function processCaptureRequest(): Promise<void> {
  const { data: requested } = await supabase.from("platform_settings").select("value").eq("key", "fbi_capture_request").maybeSingle();
  if (requested?.value !== "salle") return;
  if (session && (await checkSession()) === "expired") await dropSession();
  if (!session) {
    if (await recentFbiCredentialLogin(supabase, clubId)) return;
    if (!(await loginOnce())) return;
  }
  if (!session) return;
  await supabase.from("platform_settings").upsert({ key: "fbi_capture_request", value: "", updated_at: new Date().toISOString() }, { onConflict: "key" });
  record("capture", {}, "relevé du formulaire de salle FBI (lecture seule, rien n'est enregistré)…");
  try {
    const result = await captureSalleForm(client, session, BASE_URL);
    await supabase.from("platform_settings").upsert({ key: "fbi_capture_salle", value: JSON.stringify(result), updated_at: new Date().toISOString() }, { onConflict: "key" });
    record("capture", { ok: result.ok, notes: result.notes }, `relevé du formulaire de salle terminé : ${JSON.stringify(result.notes)}`);
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
    await supabase.from("platform_settings").upsert({ key: "fbi_capture_salle", value: JSON.stringify({ at: new Date().toISOString(), ok: false, error: message }), updated_at: new Date().toISOString() }, { onConflict: "key" });
    record("capture", { error: message }, `relevé du formulaire de salle en erreur : ${message}`);
  }
}

const JOB_LABELS: Record<string, string> = {
  create_derogation: "envoi d'une dérogation officielle",
  respond_derogation: "réponse à une dérogation",
  discover_emarque: "feuille e-Marque",
  reconcile_schedule: "calendrier FBI",
  check_all_derogations: "dérogations (toutes)",
  check_derogation: "dérogation",
  import_licences: "licences validées",
  test_connection: "test de connexion",
};

/** Un job, dans la session gardée — jamais de connexion ni de déconnexion ici. */
async function runJob(job: Awaited<ReturnType<typeof claimNextLocalJob>> & object, current: Session): Promise<string> {
  const shared = { client, session: current };
  switch (job.type) {
    case "discover_emarque": {
      const outcome = await processDiscoverEmarqueJobInSession(supabase, job, client, current);
      return outcome === "succeeded" ? "feuille récupérée" : outcome === "not_yet" ? "pas encore disponible (nouvel essai planifié)" : outcome === "error" ? "erreur FBI (nouvel essai planifié)" : "job invalide";
    }
    case "reconcile_schedule":
      return (await processReconcileScheduleJob(supabase, job, shared)) ? "calendrier rapproché" : "erreur (nouvel essai planifié)";
    case "check_all_derogations":
      return (await processCheckAllDerogationsJob(supabase, job, shared)) ? "dérogations vérifiées" : "erreur (nouvel essai planifié)";
    case "check_derogation":
      return (await processCheckDerogationJob(supabase, job, shared)) ? "dérogation vérifiée" : "erreur (nouvel essai planifié)";
    case "import_licences":
      return (await processImportLicencesJob(supabase, job, shared)) ? "licenciés mis à jour" : "erreur (nouvel essai planifié)";
    case "create_derogation":
    case "respond_derogation": {
      const result = await processDerogationWriteJob(supabase, job, shared);
      return !result ? "erreur (non rejouée, message affiché à la personne)" : result.outcome === "success" ? "envoyé sur FBI" : `refusé par FBI : ${result.message ?? "sans message"}`;
    }
    case "test_connection": {
      // La session gardée vient d'être vérifiée authentifiée en début de passe.
      const now = new Date().toISOString();
      await supabase.from("fbi_integration_status").upsert({ club_id: clubId, configured: true, last_test_at: now, last_test_success: true, last_test_message: "Connexion FBI valide (session du worker local)", updated_at: now }, { onConflict: "club_id" });
      await supabase.from("fbi_jobs").update({ status: "succeeded", finished_at: now, result: { loginStatus: "SUCCESS", via: "worker local" } }).eq("id", job.id);
      return "connexion valide";
    }
    default:
      await supabase.from("fbi_jobs").update({ status: "pending", scheduled_at: new Date(Date.now() + 60 * 60_000).toISOString(), last_error: `[info] Type de job non pris en charge par le worker local : ${job.type}` }).eq("id", job.id);
      return `erreur : type ${job.type} non pris en charge`;
  }
}

let stopping = false;
// SIGINT : Ctrl+C dans un terminal. SIGTERM : arrêt du service (launchctl, extinction du Mac).
function stop(): void {
  if (stopping) process.exit(130);
  stopping = true;
  record("stopped", {}, "arrêt : baux FBI et FFBB libérés (Vercel reprend la main), navigateur fermé sans déconnexion FBI");
  void setLease(null)
    .then(() => (FFBB_LOCAL ? setFfbbLease(null) : undefined))
    .then(() => browser.close())
    .finally(() => process.exit(0));
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

record("started", { workerId, clubId, intervalMin: INTERVAL_MIN, maxJobsPerPass: MAX_JOBS_PER_PASS, relogin: RELOGIN, ffbbLocal: FFBB_LOCAL, emarque: EMARQUE_LOCAL, emarqueGapMin: EMARQUE_GAP_MS / 60_000 }, `worker FBI${FFBB_LOCAL ? " + FFBB" : ""} local démarré${EMARQUE_LOCAL ? ` (une feuille e-Marque au plus toutes les ${EMARQUE_GAP_MS / 60_000} min)` : " (feuilles e-Marque coupées)"}, une passe toutes les ${INTERVAL_MIN} min — journal ${logFile} — Ctrl+C pour arrêter`);
for (;;) {
  try {
    await pass();
  } catch (error) {
    record("pass_error", { error: error instanceof Error ? error.message.split("\n")[0] : String(error) }, `passe en erreur : ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  // Entre deux passes : un envoi FBI demandé dans l'app part en quelques secondes.
  const nextPass = Date.now() + INTERVAL_MIN * 60_000;
  while (Date.now() < nextPass) {
    await new Promise((resolve) => setTimeout(resolve, WRITE_POLL_MS));
    try {
      await renewLease();
      await processWriteJobs();
    } catch (error) {
      record("write_error", { error: error instanceof Error ? error.message.split("\n")[0] : String(error) }, `envoi FBI en erreur : ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
}
