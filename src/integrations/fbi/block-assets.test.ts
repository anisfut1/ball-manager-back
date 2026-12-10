import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { chromium, type Browser } from "playwright-core";
import { TestServer } from "../../test-support/static-server.js";
import { blockAssetsKeepingCache } from "./browser-client.js";

const CLOUD_CHROMIUM = "/opt/pw-browsers/chromium";
let browser: Browser;
let server: TestServer;

beforeAll(async () => {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH ?? (existsSync(CLOUD_CHROMIUM) ? CLOUD_CHROMIUM : undefined);
  browser = await chromium.launch({ headless: true, executablePath });
  server = new TestServer();
  await server.start();
  server.setRoute({ path: "/page.fbi", contentType: "text/html", body: '<html><head><link rel="stylesheet" href="/style.css"></head><body><img src="/logo.png?v=2"><p>ok</p></body></html>' });
  server.setRoute({ path: "/style.css", contentType: "text/css", body: "p { color: red; }", headers: { "cache-control": "max-age=3600" } });
  server.setRoute({ path: "/logo.png", contentType: "image/png", body: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
});

afterAll(async () => {
  await browser.close();
  await server.stop();
});

describe("blockAssetsKeepingCache (synchro FBI : le cache du navigateur doit servir, 2026-12-10)", () => {
  it("bloque les images et ne redemande pas la feuille de style à chaque page", async () => {
    const context = await browser.newContext();
    await blockAssetsKeepingCache(context);
    const page = await context.newPage();
    await page.goto(`${server.baseUrl}/page.fbi`, { waitUntil: "load" });
    await page.goto(`${server.baseUrl}/page.fbi?action=autre`, { waitUntil: "load" });
    // Onglet ouvert plus tard (page de détail) : même réglage.
    const detail = await context.newPage();
    await detail.goto(`${server.baseUrl}/page.fbi`, { waitUntil: "load" });
    await context.close();

    expect(server.hits.get("/page.fbi")).toBe(3);
    expect(server.hits.get("/logo.png") ?? 0).toBe(0);
    expect(server.hits.get("/style.css")).toBe(1);
  });
});
