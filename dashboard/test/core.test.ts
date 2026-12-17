import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { createApp } from "../src/app.ts";
import { DataCache } from "../src/cache.ts";
import { DashboardStore, interpolate, parseDashboard } from "../src/config.ts";
import { loadProviders } from "../src/registry.ts";
import type { WidgetProvider } from "../src/types.ts";

const root = resolve(import.meta.dirname, "..");

const GRID = { columns: ["1fr"], rows: ["1fr", "auto"], areas: ["top", "bottom"] };

describe("interpolate", () => {
  test("fills variables, applies defaults, reports what is missing", () => {
    const missing = new Set<string>();
    const out = interpolate(
      { a: "${A}", b: "${B:-fallback}", c: ["x ${C} y"], d: 3, e: "${EMPTY:-d}" },
      { A: "one", EMPTY: "" },
      missing,
    );
    assert.deepEqual(out, { a: "one", b: "fallback", c: ["x  y"], d: 3, e: "d" });
    assert.deepEqual([...missing], ["C"]);
  });

  test("a value cannot inject structure", () => {
    const out = interpolate({ url: "${U}" }, { U: "x\nwidgets: []" }, new Set());
    assert.deepEqual(out, { url: "x\nwidgets: []" });
  });
});

describe("parseDashboard", () => {
  test("accepts a minimal dashboard and applies defaults", () => {
    const dash = parseDashboard("d", { grid: GRID, widgets: [{ type: "clock", area: "top" }] });
    assert.equal(dash.title, "d");
    assert.equal(dash.timezone, "UTC");
    assert.equal(dash.scale, 1);
    assert.deepEqual(dash.widgets[0], {
      id: "clock",
      type: "clock",
      area: "top",
      layer: undefined,
      panel: false,
      refreshSeconds: 300,
      settings: {},
    });
  });

  const bad: [string, unknown, RegExp][] = [
    ["unknown area", { grid: GRID, widgets: [{ type: "clock", area: "nowhere" }] }, /not in grid\.areas/],
    ["no placement", { grid: GRID, widgets: [{ type: "clock" }] }, /either area or layer/],
    ["duplicate id", { grid: GRID, widgets: [{ type: "clock", area: "top" }, { type: "clock", area: "bottom" }] }, /used twice/],
    ["type used as a path", { grid: GRID, widgets: [{ type: "../x", area: "top" }] }, /type is required/],
    ["bad timezone", { timezone: "Mars/Olympus", grid: GRID, widgets: [] }, /not a known IANA zone/],
    ["malformed locale", { locale: "en_US", grid: GRID, widgets: [] }, /not a valid language tag/],
    ["refresh too long for a timer", { grid: GRID, widgets: [{ type: "clock", area: "top", refreshSeconds: 9e6 }] }, /at most 86400/],
    ["css injection in a track", { grid: { ...GRID, columns: ["1fr; } body { display: none"] }, widgets: [] }, /invalid value/],
    ["css injection in areas", { grid: { ...GRID, areas: ['top" "x'] }, widgets: [] }, /invalid value/],
  ];
  for (const [name, doc, pattern] of bad) {
    test(`rejects ${name}`, () => assert.throws(() => parseDashboard("d", doc), pattern));
  }
});

describe("DataCache", () => {
  test("serves from memory within the TTL and shares one in-flight load", async () => {
    let now = 0;
    let calls = 0;
    const cache = new DataCache(() => now);
    const load = async () => ++calls;
    const [a, b] = await Promise.all([cache.get("k", 60, load), cache.get("k", 60, load)]);
    assert.equal(calls, 1);
    assert.equal(a.data, 1);
    assert.equal(b.data, 1);
    now = 59_000;
    assert.equal((await cache.get("k", 60, load)).data, 1);
    // Expired: the reader gets the current value at once while a refresh runs behind it.
    now = 61_000;
    assert.equal((await cache.get("k", 60, load)).data, 1);
    await cache.settled("k");
    assert.equal((await cache.get("k", 60, load)).data, 2);
  });

  test("a slow refresh never makes a reader wait once a value exists", async () => {
    let now = 0;
    let release = () => {};
    let slow = false;
    const cache = new DataCache(() => now);
    const load = () => (slow ? new Promise<string>((r) => (release = () => r("new"))) : Promise.resolve("old"));
    await cache.get("k", 60, load);
    slow = true;
    now = 61_000;
    assert.equal((await cache.get("k", 60, load)).data, "old");
    assert.equal((await cache.get("k", 60, load)).data, "old");
    release();
    await cache.settled("k");
    assert.equal((await cache.get("k", 60, load)).data, "new");
  });

  test("a failed refresh keeps the last good value, marked stale, then recovers", async () => {
    let now = 0;
    let fail = false;
    let value = 1;
    const cache = new DataCache(() => now);
    const load = async () => {
      if (fail) throw new Error("upstream down");
      return value;
    };
    await cache.get("k", 300, load);
    fail = true;
    now = 301_000;
    await cache.get("k", 300, load);
    await cache.settled("k");
    const stale = await cache.get("k", 300, load);
    assert.deepEqual({ data: stale.data, stale: stale.stale, error: stale.error }, { data: 1, stale: true, error: "upstream down" });
    assert.equal(stale.fetchedAt, new Date(0).toISOString());

    // Retries after a minute, not after a whole TTL.
    fail = false;
    value = 2;
    now = 301_000 + 59_000;
    assert.equal((await cache.get("k", 300, load)).stale, true);
    now = 301_000 + 61_000;
    await cache.get("k", 300, load);
    await cache.settled("k");
    const fresh = await cache.get("k", 300, load);
    assert.deepEqual({ data: fresh.data, stale: fresh.stale, error: fresh.error }, { data: 2, stale: false, error: undefined });
  });

  test("the first load failing is an error, not an empty result", async () => {
    const cache = new DataCache();
    await assert.rejects(cache.get("k", 60, async () => Promise.reject(new Error("nope"))), /nope/);
  });
});

describe("http", () => {
  let base = "";
  let loads = 0;
  const dir = mkdtempSync(join(tmpdir(), "ochre-dash-"));
  const secret: WidgetProvider<{ url: string; label: string }, { n: number }> = {
    type: "secret",
    ttlSeconds: 60,
    parseSettings(raw) {
      const r = raw as { url?: string; label?: string };
      if (!r.url) throw new Error("url is required");
      return { url: r.url, label: r.label ?? "" };
    },
    clientSettings: (s) => ({ label: s.label }),
    load: async () => ({ n: ++loads }),
    asset: async (_s, _c, path) =>
      path === "ok.txt" ? { body: new TextEncoder().encode("hi"), contentType: "text/plain", maxAgeSeconds: 60 } : null,
  };
  const server = createServer((req, res) => handler(req, res));
  let handler: ReturnType<typeof createApp>;

  before(async () => {
    writeFileSync(
      join(dir, "one.yaml"),
      `grid: { columns: [1fr], rows: [1fr, auto], areas: [top, bottom] }
widgets:
  - { type: secret, area: top, settings: { url: "\${FEED}", label: hello } }
  - { id: unconfigured, type: secret, area: bottom }
  - { type: clock, area: bottom, settings: { hour12: false } }
  - { type: secrte, area: bottom, settings: { url: "\${FEED}" } }
`,
    );
    writeFileSync(join(dir, "broken.yaml"), "grid: nope\nwidgets: []\n");
    handler = createApp({
      store: new DashboardStore(dir, { FEED: "https://example.com/private-token.ics" }),
      providers: new Map([["secret", secret as WidgetProvider]]),
      webDir: join(root, "web"),
      fontsDir: join(root, "web"),
      cacheDir: join(dir, "cache"),
      buildId: "test",
      userAgent: "test",
      log: () => {},
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const get = (path: string) => fetch(base + path, { redirect: "manual" });
  // Response bodies are asserted field by field, so a loose type is enough here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getJson = async (path: string): Promise<any> => (await get(path)).json();

  test("the description never carries provider settings the provider did not release", async () => {
    const res = await get("/api/dashboards/one");
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes("private-token"), "secret URL leaked to the browser");
    const body = JSON.parse(text);
    assert.deepEqual(body.widgets[0].settings, { label: "hello" });
    assert.equal(body.widgets[0].hasData, true);
    // A widget whose settings fail validation reports why, and the rest still load.
    assert.equal(body.widgets[1].error, "url is required");
    // Browser-only widgets get their settings as written.
    assert.deepEqual(body.widgets[2].settings, { hour12: false });
    assert.equal(body.widgets[2].hasData, false);
    // A misspelled type is an error, and its settings (which may hold a secret) are withheld.
    assert.deepEqual(body.widgets[3].settings, {});
    assert.match(body.widgets[3].error, /no widget type "secrte"/);
  });

  test("data is wrapped in an envelope and cached", async () => {
    const first = await getJson("/api/dashboards/one/widgets/secret/data");
    const second = await getJson("/api/dashboards/one/widgets/secret/data");
    assert.deepEqual(first, second);
    assert.equal(first.data.n, 1);
    assert.equal(first.stale, false);
  });

  test("assets are served with their cache lifetime; unknown ones are 404", async () => {
    const ok = await get("/api/dashboards/one/widgets/secret/asset/ok.txt");
    assert.equal(await ok.text(), "hi");
    assert.equal(ok.headers.get("cache-control"), "public, max-age=60");
    assert.equal((await get("/api/dashboards/one/widgets/secret/asset/nope.txt")).status, 404);
  });

  test("errors are specific", async () => {
    assert.equal((await get("/api/dashboards/missing")).status, 404);
    const broken = await get("/api/dashboards/broken");
    assert.equal(broken.status, 500);
    assert.match(((await broken.json()) as { error: string }).error, /configuration error/);
    assert.equal((await get("/api/dashboards/one/widgets/clock/data")).status, 404);
    assert.equal((await fetch(`${base}/api/version`, { method: "POST" })).status, 405);
  });

  test("static files cannot escape the web directory", async () => {
    assert.equal((await get("/static/core/widget.js")).status, 200);
    for (const path of ["/static/%2e%2e/package.json", "/static/..%2fpackage.json", "/static/%2e%2e%2fsrc/main.ts"]) {
      assert.equal((await get(path)).status, 404, path);
    }
  });

  test("the version depends on what variables resolve to, without revealing them", async () => {
    const version = (env: Record<string, string>) => new DashboardStore(dir, env).load().hash;
    assert.notEqual(version({ FEED: "https://example.com/a.ics" }), version({ FEED: "https://example.com/b.ics" }));
    assert.equal(version({ FEED: "https://example.com/a.ics" }), version({ FEED: "https://example.com/a.ics" }));
  });

  test("the version changes when a dashboard file changes", async () => {
    const before = (await getJson("/api/version")).version;
    writeFileSync(join(dir, "two.yaml"), "grid: { columns: [1fr], rows: [1fr], areas: [a] }\nwidgets: []\n");
    const after = (await getJson("/api/version")).version;
    assert.notEqual(before, after);
    // Two valid dashboards and no default: the root lists them instead of redirecting.
    const index = await get("/");
    assert.equal(index.status, 200);
    assert.match(await index.text(), /href="\/d\/one"/);
  });
});

test("every provider in src/widgets registers under its file name", async () => {
  const providers = await loadProviders(join(root, "src", "widgets"));
  for (const [type, provider] of providers) assert.equal(provider.type, type);
});
