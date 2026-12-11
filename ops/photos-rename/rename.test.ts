import { beforeEach, describe, expect, it } from "vitest";
import type { DbClient } from "../../src/db/client.js";
import { resetSignedPhotoCache } from "../../src/storage/licencie-photos.js";
import { main } from "./rename.js";

/** Tout est factice : ni réseau, ni projet Supabase. */
const REF = "projettest";
const URL_ = `https://${REF}.supabase.co`;
const KEY = "cle-service-factice-a-ne-jamais-afficher";
const CLUB = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const YEAR = "max-age=31536000";
const HOUR = "max-age=3600";

const oldPath = (id: string) => `${CLUB}/${id}/ancienne.webp`;
const publicUrl = (path: string) => `${URL_}/storage/v1/object/public/licencie-photos/${path}`;

interface StoredObject {
  content: Buffer;
  type: string;
  cache: string;
}
interface Row {
  id: string;
  club_id: string;
  photo_url: string | null;
  last_name: string;
}

function fakeSupabase() {
  const rows: Row[] = [];
  const objects = new Map<string, StoredObject>();
  /** Écritures et appels sensibles, dans l'ordre. */
  const calls: string[] = [];
  const faults: {
    upload?: boolean;
    sign?: boolean;
    remove?: string;
    update?: "refused" | "lost-after-apply" | "lost-before-apply";
    reread?: boolean;
    changedBeforeUpdate?: string;
    response?: { status?: number; size?: number; cache?: string };
  } = {};
  let reading = 0;

  const add = (id: string, stored: "url" | "path" = "url", cache = YEAR) => {
    const path = oldPath(id);
    objects.set(path, { content: Buffer.from(`image-${id}`), type: "image/webp", cache });
    rows.push({ id, club_id: CLUB, photo_url: stored === "url" ? publicUrl(path) : path, last_name: "Nomsecret" });
  };

  const query = () => {
    const filters: [keyof Row, unknown][] = [];
    let patch: Partial<Row> | null = null;
    const matching = () => rows.filter((row) => filters.every(([column, value]) => row[column] === value));
    const run = () => {
      if (patch) {
        calls.push("update");
        if (faults.changedBeforeUpdate) for (const row of matching()) row.photo_url = faults.changedBeforeUpdate;
        const targets = matching();
        const apply = () => targets.forEach((row) => Object.assign(row, patch));
        if (faults.update === "refused") return { data: null, error: { message: `refus ${publicUrl("x")}` } };
        if (faults.update === "lost-before-apply") return { data: null, error: { message: "délai" } };
        apply();
        if (faults.update === "lost-after-apply") return { data: null, error: { message: "délai" } };
        return { data: targets.map((row) => ({ id: row.id })), error: null };
      }
      return { data: matching().filter((row) => row.photo_url !== null).map((row) => ({ ...row })), error: null };
    };
    const builder = {
      select: () => builder,
      not: () => builder,
      order: () => builder,
      update: (value: Partial<Row>) => ((patch = value), builder),
      eq: (column: keyof Row, value: unknown) => (filters.push([column, value]), builder),
      range: (from: number, to: number) => {
        reading += 1;
        const result = run();
        return Promise.resolve({ ...result, data: result.data?.slice(from, to + 1) ?? null });
      },
      maybeSingle: () => {
        if (faults.reread) return Promise.resolve({ data: null, error: { message: "délai" } });
        return Promise.resolve({ data: matching()[0] ?? null, error: null });
      },
      then: (resolve: (value: unknown) => unknown) => Promise.resolve(run()).then(resolve),
    };
    return builder;
  };

  const bucket = {
    list: (prefix: string, options: { limit: number; offset: number }) => {
      const head = prefix ? `${prefix}/` : "";
      const entries = new Map<string, unknown>();
      for (const [path, object] of objects) {
        if (!path.startsWith(head)) continue;
        const [name, ...rest] = path.slice(head.length).split("/");
        entries.set(name!, rest.length > 0 ? { name, id: null, metadata: null } : { name, id: path, metadata: { cacheControl: object.cache, mimetype: object.type, size: object.content.length } });
      }
      return Promise.resolve({ data: [...entries.values()].slice(options.offset, options.offset + options.limit), error: null });
    },
    download: (path: string) => {
      calls.push("download");
      const object = objects.get(path);
      return Promise.resolve(object ? { data: new Blob([new Uint8Array(object.content)], { type: object.type }), error: null } : { data: null, error: { message: `absent ${path}` } });
    },
    upload: (path: string, content: Buffer, options: { contentType: string; upsert: boolean; cacheControl: string }) => {
      calls.push(`upload upsert=${options.upsert} cache=${options.cacheControl}`);
      if (faults.upload || objects.has(path)) return Promise.resolve({ error: { message: `refus ${path}` } });
      objects.set(path, { content, type: options.contentType, cache: `max-age=${options.cacheControl}` });
      return Promise.resolve({ error: null });
    },
    createSignedUrls: (paths: string[]) => {
      calls.push("sign");
      if (faults.sign) return Promise.resolve({ data: null, error: { message: `refus ${paths[0]}` } });
      return Promise.resolve({ data: paths.map((path) => ({ path, signedUrl: `${URL_}/signe/${path}`, error: null })), error: null });
    },
    remove: (paths: string[]) => {
      const path = paths[0]!;
      calls.push(path.endsWith("ancienne.webp") ? "remove old" : "remove new");
      if (faults.remove && path.endsWith(faults.remove)) return Promise.resolve({ error: { message: `refus ${path}` } });
      objects.delete(path);
      return Promise.resolve({ error: null });
    },
  };

  const client = { from: () => query(), storage: { from: () => bucket } } as unknown as DbClient;

  const fetchSigned = (async (input: string | URL | Request) => {
    calls.push("fetch");
    const url = String(input);
    const object = objects.get(url.slice(`${URL_}/signe/`.length))!;
    const size = faults.response?.size ?? object.content.length;
    return new Response(new Uint8Array(size), { status: faults.response?.status ?? 200, headers: { "cache-control": faults.response?.cache ?? object.cache } });
  }) as typeof fetch;

  return { rows, objects, calls, faults, add, client, fetchSigned, reads: () => reading };
}

let fake: ReturnType<typeof fakeSupabase>;
let output: string[];
let clients: number;

beforeEach(() => {
  resetSignedPhotoCache();
  fake = fakeSupabase();
  output = [];
  clients = 0;
});

function run(args: string[], env: Record<string, string | undefined> = { SUPABASE_URL: URL_, SUPABASE_SERVICE_ROLE_KEY: KEY }) {
  return main({
    argv: args,
    env,
    createClient: () => ((clients += 1), fake.client),
    fetch: fake.fetchSigned,
    print: (line) => output.push(line),
  });
}
const dryRun = () => run([`--project-ref=${REF}`]);
const execute = (expected: number) => run([`--project-ref=${REF}`, "--execute", `--expected=${expected}`]);
const text = () => output.join("\n");
const row = (id: string) => fake.rows.find((r) => r.id === id)!;
const paths = () => [...fake.objects.keys()].sort();
const writes = () => fake.calls.filter((call) => /^(upload|update|remove)/.test(call));
const renamed = (id: string) => new RegExp(`^${CLUB}/${id}/[0-9a-f-]{36}\\.webp$`);

describe("garde-fou du projet", () => {
  it.each([
    ["autre ref", [`--project-ref=autreprojet`], URL_],
    ["ref absente", [], URL_],
    ["hôte plus long", [`--project-ref=${REF}`], `https://${REF}.supabase.co.exemple.test`],
    ["port ajouté", [`--project-ref=${REF}`], `${URL_}:8443`],
    ["sans TLS", [`--project-ref=${REF}`], `http://${REF}.supabase.co`],
    ["URL illisible", [`--project-ref=${REF}`], "pas-une-url"],
  ])("%s : arrêt sans aucun appel", async (_label, args, url) => {
    fake.add(A);
    expect(await run(args, { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: KEY })).not.toBe(0);
    expect(clients).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(text()).not.toContain(url);
    expect(text()).not.toContain(KEY);
  });

  it("variables d'environnement manquantes : arrêt sans appel", async () => {
    expect(await run([`--project-ref=${REF}`], {})).not.toBe(0);
    expect(clients).toBe(0);
  });

  it("argument inconnu : arrêt sans appel", async () => {
    expect(await run([`--project-ref=${REF}`, "--excute"])).not.toBe(0);
    expect(clients).toBe(0);
  });
});

describe("mode à blanc", () => {
  it("compte les catégories sans rien écrire", async () => {
    fake.add(A);
    fake.add(B, "path", HOUR);
    expect(await dryRun()).toBe(0);
    expect(writes()).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(text()).toContain("Fiches avec photo : 2");
    expect(text()).toContain("URL complète (à traiter) : 1");
    expect(text()).toContain("Chemin seul avec cache 1 h (rien à faire) : 1");
    expect(text()).toContain("Anomalies : 0");
  });

  it("signale les anomalies avec l'identifiant de la fiche", async () => {
    fake.add(A);
    fake.objects.delete(oldPath(A));
    fake.add(B, "path", YEAR);
    row(B).photo_url = oldPath(B);
    const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    fake.rows.push({ id: C, club_id: CLUB, photo_url: publicUrl(oldPath(A)), last_name: "Nomsecret" });
    await dryRun();
    expect(text()).toContain("Anomalies : 3");
    expect(text()).toContain(`${A} objet-absent`);
    expect(text()).toContain(`${B} cache-inattendu`);
    expect(text()).toContain(`${C} chemin-hors-fiche`);
  });
});

describe("--execute : garde-fou de volume", () => {
  it.each([
    ["sans --expected", ["--execute"]],
    ["compte différent", ["--execute", "--expected=2"]],
    ["compte illisible", ["--execute", "--expected=un"]],
  ])("%s : aucune écriture", async (_label, args) => {
    fake.add(A);
    expect(await run([`--project-ref=${REF}`, ...args])).not.toBe(0);
    expect(fake.calls).toEqual([]);
    expect(paths()).toEqual([oldPath(A)]);
  });
});

describe("--execute : renommage", () => {
  it("respecte l'ordre des étapes et remplace l'objet", async () => {
    fake.add(A);
    expect(await execute(1)).toBe(0);
    expect(fake.calls).toEqual(["download", "upload upsert=false cache=3600", "sign", "fetch", "update", "remove old"]);
    expect(row(A).photo_url).toMatch(renamed(A));
    expect(paths()).toEqual([row(A).photo_url]);
    expect(fake.objects.get(row(A).photo_url!)).toMatchObject({ type: "image/webp", cache: HOUR, content: Buffer.from(`image-${A}`) });
    expect(text()).toContain("Renommées : 1");
  });

  it.each([
    ["envoi refusé", () => (fake.faults.upload = true), "envoi"],
    ["signature refusée", () => (fake.faults.sign = true), "verification"],
    ["réponse 404", () => (fake.faults.response = { status: 404 }), "verification"],
    ["taille différente", () => (fake.faults.response = { size: 3 }), "verification"],
    ["cache d'un an", () => (fake.faults.response = { cache: YEAR }), "verification"],
    ["mise à jour refusée", () => (fake.faults.update = "refused"), "mise-a-jour"],
    ["réponse perdue, rien appliqué", () => (fake.faults.update = "lost-before-apply"), "mise-a-jour"],
  ])("%s : l'ancien objet et la base restent intacts", async (_label, inject, code) => {
    fake.add(A);
    inject();
    expect(await execute(1)).toBe(1);
    expect(fake.calls).not.toContain("remove old");
    expect(row(A).photo_url).toBe(publicUrl(oldPath(A)));
    expect(paths()).toEqual([oldPath(A)]);
    expect(text()).toContain(`${A} ${code}`);
  });

  it("accepte un cache-control qui contient max-age=3600", async () => {
    fake.add(A);
    fake.faults.response = { cache: `public, ${HOUR}` };
    expect(await execute(1)).toBe(0);
  });

  it("un échec n'empêche pas de traiter la photo suivante", async () => {
    fake.add(A);
    fake.add(B);
    const download = fake.client.storage.from("licencie-photos");
    const original = download.download.bind(download);
    download.download = ((path: string) => (path === oldPath(A) ? Promise.resolve({ data: null, error: { message: path } }) : original(path))) as typeof download.download;
    expect(await execute(2)).toBe(1);
    expect(text()).toContain(`${A} telechargement`);
    expect(row(B).photo_url).toMatch(renamed(B));
  });

  it("n'écrase pas une valeur changée entre-temps", async () => {
    fake.add(A);
    fake.faults.changedBeforeUpdate = `${CLUB}/${A}/envoi-recent.webp`;
    expect(await execute(1)).toBe(1);
    expect(row(A).photo_url).toBe(`${CLUB}/${A}/envoi-recent.webp`);
    expect(fake.calls).not.toContain("remove old");
    expect(fake.calls).toContain("remove new");
  });

  it("réponse perdue mais mise à jour appliquée : réussite", async () => {
    fake.add(A);
    fake.faults.update = "lost-after-apply";
    expect(await execute(1)).toBe(0);
    expect(paths()).toEqual([row(A).photo_url]);
  });

  it("relecture impossible : les deux objets sont gardés", async () => {
    fake.add(A);
    fake.faults.update = "lost-after-apply";
    fake.faults.reread = true;
    expect(await execute(1)).toBe(1);
    expect(fake.calls.filter((call) => call.startsWith("remove"))).toEqual([]);
    expect(paths()).toHaveLength(2);
    expect(text()).toContain(`${A} mise-a-jour-incertaine`);
  });
});

describe("reprise et orphelins", () => {
  it("une relance ne retouche pas une fiche déjà renommée", async () => {
    fake.add(A);
    await execute(1);
    const stored = row(A).photo_url;
    fake.calls.length = 0;
    expect(await execute(0)).toBe(0);
    expect(fake.calls).toEqual([]);
    expect(row(A).photo_url).toBe(stored);
  });

  it("interruption après l'envoi : la photo est retraitée, l'orphelin signalé et conservé", async () => {
    fake.add(A);
    const orphan = `${CLUB}/${A}/essai-interrompu.webp`;
    fake.objects.set(orphan, { content: Buffer.from("x"), type: "image/webp", cache: HOUR });
    expect(await execute(1)).toBe(1);
    expect(row(A).photo_url).toMatch(renamed(A));
    expect(fake.objects.has(orphan)).toBe(true);
    expect(text()).toContain("Objets orphelins : 1");
    expect(text()).toContain(`${A} orphelin`);
  });

  it("suppression de l'ancien en échec : signalée, puis à chaque relance", async () => {
    fake.add(A);
    fake.faults.remove = "ancienne.webp";
    expect(await execute(1)).toBe(1);
    expect(text()).toContain(`${A} suppression-ancien`);
    expect(text()).toContain(`${A} orphelin`);

    output = [];
    expect(await dryRun()).toBe(1);
    expect(text()).toContain(`${A} orphelin`);
    expect(fake.objects.has(oldPath(A))).toBe(true);
  });
});

describe("sortie", () => {
  it("ne contient ni clé, ni URL, ni chemin, ni nom, même en cas d'erreur", async () => {
    fake.add(A);
    fake.add(B);
    fake.faults.update = "refused";
    await execute(2);
    fake.faults.update = undefined;
    fake.faults.upload = true;
    await execute(2);
    for (const secret of [KEY, REF, "http", "supabase.co", CLUB, "ancienne", ".webp", "Nomsecret"]) expect(text()).not.toContain(secret);
  });

  it("une exception inattendue ne laisse passer aucun message", async () => {
    fake.client.from = (() => {
      throw new Error(`panne ${URL_} ${KEY}`);
    }) as unknown as DbClient["from"];
    expect(await dryRun()).toBe(1);
    expect(text()).not.toContain(KEY);
    expect(text()).not.toContain("http");
  });
});
