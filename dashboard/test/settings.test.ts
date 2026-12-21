import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { createApp } from "../src/app.ts";
import { DashboardStore, interpolate } from "../src/config.ts";
import { SettingsStore, urlHint } from "../src/settings.ts";

const root = resolve(import.meta.dirname, "..");
const SECRET = "https://calendar.example.com/ical/family/private-0123456789abcdef/basic.ics";
const VALID = { latitude: "42.36", longitude: "-71.06", timezone: "America/New_York", units: "imperial", calendarDays: 4, photoIntervalSeconds: 60 };

function store(env: Record<string, string> = {}): { settings: SettingsStore; file: string } {
  const file = join(mkdtempSync(join(tmpdir(), "ochre-settings-")), "nested", "settings.json");
  mkdirSync(dirname(file));
  return { settings: new SettingsStore(file, env), file };
}

describe("SettingsStore", () => {
  test("starts from the environment", () => {
    const { settings } = store({ LATITUDE: "1", LONGITUDE: "2", CALENDAR_URLS: `${SECRET} https://example.com/b.ics` });
    const now = settings.current();
    assert.equal(now.latitude, "1");
    assert.equal(now.calendarDays, 4);
    assert.deepEqual(now.calendars.map((c) => c.url), [SECRET, "https://example.com/b.ics"]);
    assert.deepEqual(settings.variables().CALENDARS, [{ url: SECRET }, { url: "https://example.com/b.ics" }]);
  });

  test("the view never contains an address", () => {
    const { settings } = store({ CALENDAR_URLS: SECRET });
    const text = JSON.stringify(settings.view());
    assert.ok(!text.includes("private-0123456789abcdef"));
    assert.ok(!urlHint(SECRET).includes("0123456789abcdef"));
    assert.match(text, /calendar\.example\.com/);
  });

  test("saving keeps an address by id, adds new ones, and drops removed ones", () => {
    const { settings, file } = store({ CALENDAR_URLS: `${SECRET} https://example.com/old.ics` });
    const [kept] = settings.view().calendars;
    const view = settings.save({
      ...VALID,
      calendars: [
        { id: kept!.id, name: "Family", color: "#3366cc", enabled: false },
        { url: "webcal://example.com/soccer.ics", name: "" },
      ],
    });
    assert.deepEqual(view.calendars.map((c) => [c.name, c.enabled]), [["Family", false], ["", true]]);
    const saved = settings.current().calendars;
    assert.deepEqual(saved.map((c) => c.url), [SECRET, "https://example.com/soccer.ics"]);
    // Disabled calendars stay saved but are not given to dashboards.
    assert.deepEqual(settings.variables().CALENDARS, [{ url: "https://example.com/soccer.ics" }]);
    assert.equal(settings.variables().LATITUDE, "42.36");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).calendars.length, 2);
  });

  test("a second store on the same file sees the change (two stacks share one file)", () => {
    const { settings, file } = store();
    const other = new SettingsStore(file, {});
    const before = other.stamp();
    settings.save({ ...VALID, latitude: "10", calendars: [] });
    assert.notEqual(other.stamp(), before);
    assert.equal(other.current().latitude, "10");
  });

  test("a damaged file falls back to the environment instead of failing", () => {
    const { settings, file } = store({ LATITUDE: "5" });
    settings.save({ ...VALID, calendars: [] });
    writeFileSync(file, "{ not json");
    assert.equal(new SettingsStore(file, { LATITUDE: "5" }).current().latitude, "5");
  });

  test("a file with bad values loses only those values, and says so", () => {
    const { settings, file } = store({ LATITUDE: "5", CALENDAR_URLS: SECRET });
    settings.save({ ...VALID, calendars: [] });
    const logged: string[] = [];
    for (const doc of [
      { calendars: null },
      { timezone: "Mars/Olympus", latitude: 12.5, units: "kelvin" },
      { calendars: [{ url: "file:///etc/passwd" }, { url: "https://example.com/ok.ics", color: "red" }, 7, { url: "https://example.com/good.ics" }] },
    ]) {
      writeFileSync(file, JSON.stringify(doc));
      const fresh = new SettingsStore(file, { LATITUDE: "5", CALENDAR_URLS: SECRET }, (m) => logged.push(m));
      assert.doesNotThrow(() => fresh.variables());
      assert.doesNotThrow(() => fresh.view());
      assert.equal(fresh.current().timezone, "America/New_York");
    }
    // A number written as a number still reaches dashboards as text.
    writeFileSync(file, JSON.stringify({ latitude: 12.5 }));
    assert.equal(new SettingsStore(file, {}).variables().LATITUDE, "12.5");
    writeFileSync(file, JSON.stringify({ calendars: [{ url: "file:///x" }, { url: "https://example.com/good.ics" }] }));
    assert.deepEqual(new SettingsStore(file, {}).current().calendars.map((c) => c.url), ["https://example.com/good.ics"]);
    assert.ok(logged.length > 0 && logged.every((m) => !m.includes("private-")));
  });

  test("a file that becomes unreadable keeps the settings already in use", () => {
    const { settings, file } = store({ LATITUDE: "5" });
    settings.save({ ...VALID, latitude: "10", calendars: [] });
    assert.equal(settings.current().latitude, "10");
    writeFileSync(file, '{ "latitude": "1');
    assert.equal(settings.current().latitude, "10");
  });

  test("a save keeps keys written by a newer version, and leaves no temporary files", () => {
    const { settings, file } = store();
    writeFileSync(file, JSON.stringify({ ...VALID, calendars: [], futureSetting: { a: 1 } }), { flag: "w" });
    settings.save({ ...VALID, latitude: "11", calendars: [] });
    const doc = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(doc.futureSetting, { a: 1 });
    assert.equal(doc.latitude, "11");
    assert.deepEqual(readdirSync(dirname(file)), ["settings.json"]);
  });

  test("the hint never carries a secret, wherever the service puts it", () => {
    assert.equal(urlHint(SECRET), "calendar.example.com … basic.ics");
    assert.equal(urlHint("https://cloud.example.net/remote.php/dav/public-calendars/k3RtY8pQzW2mN9xB?export"), "cloud.example.net");
    assert.equal(urlHint("https://p01.example.com/published/2/MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkw"), "p01.example.com");
    assert.equal(urlHint("https://example.com/k3RtY8pQzW2mN9xBk3RtY8pQ.ics"), "example.com");
  });

  test("webcal addresses from the environment are stored as https", () => {
    const { settings } = store({ CALENDAR_URLS: "webcal://example.com/a.ics webcals://example.com/b.ics" });
    assert.deepEqual(settings.current().calendars.map((c) => c.url), ["https://example.com/a.ics", "https://example.com/b.ics"]);
  });

  test("extra alert zones: tidied when saved, empty when not sent, offered to dashboards", () => {
    const { settings } = store({ ALERT_ZONES: "pzz100" });
    assert.equal(settings.current().alertZones, "PZZ100");
    assert.equal(settings.save({ ...VALID, alertZones: " pzz135, PZZ134 ", calendars: [] }).alertZones, "PZZ135 PZZ134");
    assert.equal(settings.variables().ALERT_ZONES, "PZZ135 PZZ134");
    // A page loaded before the field existed does not send it: the saved zones stay.
    assert.equal(settings.save({ ...VALID, calendars: [] }).alertZones, "PZZ135 PZZ134");
    assert.equal(settings.save({ ...VALID, alertZones: "", calendars: [] }).alertZones, "");
    assert.equal(store({ ALERT_ZONES: "not a zone" }).settings.current().alertZones, "");
    assert.equal(store({ ALERT_ZONES: "pzz135 harbour,PZZ134" }).settings.current().alertZones, "PZZ135 PZZ134");
  });

  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["latitude out of range", { latitude: "91" }, /Latitude must be/],
    ["longitude not a number", { longitude: "west" }, /Longitude must be/],
    ["unknown time zone", { timezone: "Mars/Olympus" }, /not a known zone/],
    ["bad units", { units: "kelvin" }, /Units must be/],
    ["alert zone that is not a code", { alertZones: "harbor" }, /Extra alert zones: "harbor" is not an NWS zone code/],
    ["alert zones that are not text", { alertZones: ["PZZ135"] }, /Extra alert zones must be text/],
    ["fractional days", { calendarDays: 2.5 }, /whole number/],
    ["interval too long for a timer", { photoIntervalSeconds: 9e6 }, /Seconds per photo/],
    ["calendar without an address", { calendars: [{ name: "x" }] }, /paste the calendar/],
    ["unknown id without an address", { calendars: [{ id: "nope" }] }, /paste the calendar/],
    ["non-web address", { calendars: [{ url: "file:///etc/passwd" }] }, /must start with https/],
    ["duplicate address", { calendars: [{ url: SECRET }, { url: SECRET }] }, /already in the list/],
    ["colour that is not a hex colour", { calendars: [{ url: SECRET, color: "red; x" }] }, /colour must look like/],
  ];
  for (const [name, patch, pattern] of bad) {
    test(`rejects ${name}`, () => {
      const { settings } = store();
      assert.throws(() => settings.save({ ...VALID, calendars: [], ...patch }), pattern);
      // A rejected save changes nothing.
      assert.equal(settings.stamp(), "none");
    });
  }

  test("validation errors never echo an address", () => {
    const { settings } = store();
    assert.throws(
      () => settings.save({ ...VALID, calendars: [{ url: SECRET }, { url: SECRET }] }),
      (err: Error) => !err.message.includes("private-"),
    );
  });
});

test("interpolate: a list variable replaces a whole value, never part of a string", () => {
  const env = { CALENDARS: [{ url: "u" }], NAME: "x" };
  assert.deepEqual(interpolate({ a: "${CALENDARS}", b: "pre ${CALENDARS}", c: "${NAME}" }, env, new Set()), {
    a: [{ url: "u" }],
    b: "pre ",
    c: "x",
  });
});

describe("management API", () => {
  let base = "";
  const dir = mkdtempSync(join(tmpdir(), "ochre-manage-"));
  const settings = new SettingsStore(join(dir, "settings.json"), { CALENDAR_URLS: SECRET, LATITUDE: "1", LONGITUDE: "2" });
  const feed = createServer((req, res) => {
    if (req.url === "/good.ics") res.end("BEGIN:VCALENDAR\r\nX-WR-CALNAME:Soccer\r\nBEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
    else if (req.url === "/login") res.end("<html>Sign in</html>");
    else if (req.url === "/huge") res.end("BEGIN:VCALENDAR\r\n" + "X".repeat(6_000_000));
    else res.writeHead(404).end();
  });
  const server = createServer((req, res) => handler(req, res));
  let handler: ReturnType<typeof createApp>;
  let feedBase = "";

  before(async () => {
    writeFileSync(
      join(dir, "wall.yaml"),
      'timezone: "${TIMEZONE}"\ngrid: { columns: [1fr], rows: [1fr], areas: [a] }\nwidgets:\n  - { type: clock, area: a, settings: { lat: "${LATITUDE}" } }\n',
    );
    handler = createApp({
      store: new DashboardStore(dir, { get: () => settings.variables(), stamp: () => settings.stamp() }),
      providers: new Map(),
      webDir: join(root, "web"),
      fontsDir: join(root, "web"),
      cacheDir: join(dir, "cache"),
      buildId: "test",
      userAgent: "test",
      settings,
      managementHost: "manage.test",
      log: () => {},
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    await new Promise<void>((done) => feed.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    feedBase = `http://127.0.0.1:${(feed.address() as AddressInfo).port}`;
  });
  after(() => {
    server.close();
    feed.close();
  });

  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const getJson = async (path: string): Promise<any> => (await fetch(base + path)).json();

  test("the page and its settings load; the address stays on the server", async () => {
    assert.equal((await fetch(`${base}/manage`)).status, 200);
    assert.equal((await fetch(`${base}/static/manage/manage.js`)).status, 200);
    const text = await (await fetch(`${base}/api/manage/settings`)).text();
    assert.ok(!text.includes("private-"));
    assert.equal(JSON.parse(text).calendars.length, 1);
  });

  test("the management hostname opens the page; other hosts get the dashboard", async () => {
    // fetch() will not send a custom Host header, so ask with node:http.
    const location = await new Promise((done) => {
      request(`${base}/`, { headers: { Host: "manage.test" } }, (res) => done(res.headers.location)).end();
    });
    assert.equal(location, "/manage");
    const other = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(other.headers.get("location"), "/d/wall");
  });

  test("saving changes what dashboards resolve to, and the version open pages watch", async () => {
    const before = (await getJson("/api/version")).version;
    const [cal] = (await getJson("/api/manage/settings")).calendars;
    const res = await send("PUT", "/api/manage/settings", { ...VALID, latitude: "33", calendars: [{ id: cal.id, name: "Family" }] });
    assert.equal(res.status, 200);
    assert.ok(!(await res.text()).includes("private-"));
    const dash = await getJson("/api/dashboards/wall");
    assert.equal(dash.widgets[0].settings.lat, "33");
    assert.notEqual((await getJson("/api/version")).version, before);
    assert.equal(settings.current().calendars[0]!.url, SECRET);
  });

  test("a bad value is refused with a readable reason", async () => {
    const res = await send("PUT", "/api/manage/settings", { ...VALID, latitude: "north", calendars: [] });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /Latitude must be/);
  });

  test("writes from another site are refused", async () => {
    const body = { ...VALID, calendars: [] };
    assert.equal((await send("PUT", "/api/manage/settings", body, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await send("PUT", "/api/manage/settings", body, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await send("POST", "/api/manage/check", { url: "x" }, { "Sec-Fetch-Site": "same-site" })).status, 403);
    // A form post (what a hostile page can send without permission) is not JSON.
    const form = await fetch(`${base}/api/manage/settings`, { method: "PUT", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(body) });
    assert.equal(form.status, 415);
    assert.equal((await send("PUT", "/api/manage/settings", body, { "Sec-Fetch-Site": "same-origin" })).status, 200);
  });

  test("management answers only under its own name or localhost (DNS rebinding)", async () => {
    const ask = (method: string, path: string, host: string, body?: string) =>
      new Promise<number>((done) => {
        const req = request(`${base}${path}`, { method, headers: { Host: host, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" } }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        });
        req.end(body);
      });
    const body = JSON.stringify({ ...VALID, calendars: [] });
    assert.equal(await ask("PUT", "/api/manage/settings", "evil.example:8770", body), 403);
    assert.equal(await ask("GET", "/api/manage/settings", "evil.example", undefined), 403);
    assert.equal(await ask("GET", "/manage", "dash.example.net", undefined), 403);
    assert.equal(await ask("POST", "/api/manage/check", "evil.example", "{}"), 403);
    assert.equal(await ask("GET", "/api/manage/settings", "MANAGE.test:443", undefined), 200);
    assert.equal(await ask("PUT", "/api/manage/settings", "manage.test", body), 200);
    // Dashboards themselves are not restricted to a name.
    assert.equal(await ask("GET", "/api/dashboards/wall", "anything.example", undefined), 200);
  });

  test("the page refuses to be framed, and odd request bodies are client errors", async () => {
    const page = await fetch(`${base}/manage`);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal((await send("POST", "/api/manage/check", null)).status, 200);
    assert.equal((await send("PUT", "/api/manage/settings", null)).status, 400);
  });

  test("a feed too large to be a calendar is refused without reading it all", async () => {
    const result = (await (await send("POST", "/api/manage/check", { url: `${feedBase}/huge` })).json()) as { ok: boolean; problem: string };
    assert.equal(result.ok, false);
    assert.match(result.problem, /too large/);
  });

  test("checking a feed reports its name, or why it is not a calendar", async () => {
    const check = async (body: unknown) => (await send("POST", "/api/manage/check", body)).json();
    assert.deepEqual(await check({ url: `${feedBase}/good.ics` }), { ok: true, name: "Soccer", events: 1 });
    assert.match(((await check({ url: `${feedBase}/login` })) as { problem: string }).problem, /does not return a calendar/);
    assert.match(((await check({ url: `${feedBase}/missing` })) as { problem: string }).problem, /answered 404/);
    assert.equal(((await check({ id: "unknown" })) as { ok: boolean }).ok, false);
  });
});
