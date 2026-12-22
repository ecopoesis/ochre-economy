import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { WidgetContext } from "../src/types.ts";
import { SettingsError } from "../src/types.ts";
import { alertsUrl, normalise, parseDescription, parseSettings, parseZones, provider, zonesUrl } from "../src/widgets/alerts.ts";

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/weather/${name}`, import.meta.url), "utf8"));
const sample = read("nws-sample.json");
const empty = read("nws-empty.json");
const NOW = new Date("2026-12-17T23:23:38Z");

test("settings: required, coerced and range-checked", () => {
  assert.deepEqual(parseSettings({ latitude: "42.36", longitude: "-71.06" }), { latitude: 42.36, longitude: -71.06, zones: [], lines: 4, maxHeight: 20 });
  assert.deepEqual(parseSettings({ latitude: 1, longitude: 2, zones: "pzz135, PZZ134", lines: "6", maxHeight: "12" }), {
    latitude: 1,
    longitude: 2,
    zones: ["PZZ135", "PZZ134"],
    lines: 6,
    maxHeight: 12,
  });
  assert.throws(() => parseSettings({ latitude: 1, longitude: 2, maxHeight: 1 }), /maxHeight must be at least 4/);
  assert.throws(() => parseSettings({ latitude: "", longitude: "" }), { message: "latitude is required" });
  assert.throws(() => parseSettings({ latitude: 1, longitude: "" }), { message: "longitude is required" });
  assert.throws(() => parseSettings({ latitude: 100, longitude: 0 }), /latitude must be at most 90/);
  assert.throws(() => parseSettings({ latitude: 0, longitude: 200 }), /longitude must be at most 180/);
  assert.throws(() => parseSettings([]), SettingsError);
});

test("alertsUrl: point to four decimals, actual alerts only", () => {
  const url = new URL(alertsUrl({ latitude: 42.36123456, longitude: -71.06 }));
  assert.equal(url.origin + url.pathname, "https://api.weather.gov/alerts/active");
  assert.equal(url.searchParams.get("point"), "42.3612,-71.0600");
  assert.equal(url.searchParams.get("status"), "actual");
});

test("parseZones: codes from text or a list, upper-cased, without repeats", () => {
  assert.deepEqual(parseZones(undefined), []);
  assert.deepEqual(parseZones(""), []);
  assert.deepEqual(parseZones(" pzz135,PZZ134  wac033 PZZ135 "), ["PZZ135", "PZZ134", "WAC033"]);
  assert.deepEqual(parseZones(["PZZ135"]), ["PZZ135"]);
  assert.throws(() => parseZones("Puget Sound"), /"Puget" is not an NWS zone code/);
  assert.throws(() => parseZones("PZZ135&point=1,2"), /not an NWS zone code/);
  assert.throws(() => parseZones([7]), /not an NWS zone code/);
  assert.throws(() => parseZones(7), SettingsError);
  assert.throws(() => parseZones(Array.from({ length: 11 }, (_, i) => `PZZ1${10 + i}`)), /at most 10/);
});

test("zonesUrl: every zone in one request, actual alerts only", () => {
  const url = new URL(zonesUrl(["PZZ135", "PZZ134"]));
  assert.equal(url.origin + url.pathname, "https://api.weather.gov/alerts/active");
  assert.equal(url.searchParams.get("zone"), "PZZ135,PZZ134");
  assert.equal(url.searchParams.get("point"), null);
  assert.equal(url.searchParams.get("status"), "actual");
});

const GALE =
  "* WHAT...West winds 15 to 20 kt with gusts up to 35 kt and waves\naround 2 feet.\n\n* WHERE...Springfield Harbor.\n\n" +
  "* WHEN...Until 7 PM EST this evening.\n\n* IMPACTS...Strong winds will cause hazardous waves which could\ncapsize or damage vessels and reduce visibility.";

test("parseDescription: the What/Where/When layout becomes labelled parts with the line wrapping undone", () => {
  assert.deepEqual(parseDescription(GALE), [
    { label: "What", text: "West winds 15 to 20 kt with gusts up to 35 kt and waves around 2 feet." },
    { label: "Where", text: "Springfield Harbor." },
    { label: "When", text: "Until 7 PM EST this evening." },
    { label: "Impacts", text: "Strong winds will cause hazardous waves which could capsize or damage vessels and reduce visibility." },
  ]);
});

test("parseDescription: list items stay apart, bare links go, multi-word labels read as a phrase", () => {
  const text =
    "* IMPACTS...Creeks may rise.\n\n* ADDITIONAL DETAILS...\n- A storm will bring rainfall of 2-4\ninches over 18 hours.\n" +
    "- Rivers will rise sharply.\n- http://www.weather.gov/safety/flood";
  assert.deepEqual(parseDescription(text), [
    { label: "Impacts", text: "Creeks may rise." },
    { label: "Additional details", text: "A storm will bring rainfall of 2-4 inches over 18 hours.\nRivers will rise sharply." },
  ]);
});

test("parseDescription: text without the layout is kept as plain paragraphs", () => {
  assert.deepEqual(parseDescription(""), []);
  assert.deepEqual(parseDescription("...HEAVY SNOW TONIGHT...\n\nSnow will spread north\nafter dark.\n\nTravel will be slow."), [
    { label: "", text: "...HEAVY SNOW TONIGHT...\nSnow will spread north after dark.\nTravel will be slow." },
  ]);
  // An introduction before the first bullet survives, and a mid-sentence "..." is not a label.
  assert.deepEqual(parseDescription("The warning continues.\n\n* WHAT...Rain... and wind."), [
    { label: "", text: "The warning continues." },
    { label: "What", text: "Rain... and wind." },
  ]);
});

test("normalise: description and instruction reach the browser; the same alert from two requests shows once", () => {
  const feature = (id: string, event: string) => ({
    properties: { id, status: "Actual", messageType: "Alert", event, severity: "Moderate", ends: "2027-01-01T00:00:00Z", areaDesc: "Springfield Harbor", description: GALE, instruction: "Remain in port,\nor seek safe harbor." },
  });
  const point = { features: [feature("a", "Flood Watch")] };
  const zones = { features: [feature("a", "Flood Watch"), feature("b", "Gale Warning")] };
  const { alerts } = normalise([point, zones], NOW);
  assert.deepEqual(alerts.map((a) => a.event), ["Flood Watch", "Gale Warning"]);
  assert.equal(alerts[1]?.sections.length, 4);
  assert.equal(alerts[1]?.instruction, "Remain in port, or seek safe harbor.");
  assert.throws(() => normalise([point, {}], NOW), /no features list/);
});

test("normalise: no alerts", () => {
  assert.deepEqual(normalise(empty, NOW), { alerts: [] });
});

test("normalise: drops expired, test and cancellation; orders most severe first", () => {
  const { alerts } = normalise(sample, NOW);
  assert.deepEqual(
    alerts.map((a) => a.event),
    ["Winter Storm Warning", "Winter Weather Advisory", "Special Weather Statement"],
  );
  assert.deepEqual(
    alerts.map((a) => a.severity),
    ["Severe", "Moderate", "Minor"],
  );
});

test("normalise: fields the browser needs", () => {
  const [first, , third] = normalise(sample, NOW).alerts;
  assert.deepEqual(first, {
    id: "urn:oid:2.49.0.1.840.0.severe",
    event: "Winter Storm Warning",
    headline: "Winter Storm Warning issued December 17 at 6:00PM EST until December 18 at 1:00PM EST by NWS Boston/Norton MA",
    severity: "Severe",
    ends: "2026-12-18T18:00:00.000Z",
    area: "Suffolk",
    sections: [],
    instruction: "",
  });
  // No "ends": falls back to the expiry; no headline: empty string, never null.
  assert.equal(third?.ends, "2026-12-18T06:00:00.000Z");
  assert.equal(third?.headline, "");
});

test("normalise: an alert expires as time passes", () => {
  const later = new Date("2026-12-18T12:30:00Z"); // after the advisory ends, before the warning does
  assert.deepEqual(
    normalise(sample, later).alerts.map((a) => a.event),
    ["Winter Storm Warning"],
  );
  assert.deepEqual(normalise(sample, new Date("2026-12-19T00:00:00Z")).alerts, []);
});

test("normalise: ties on severity end soonest first; unknown severity sorts last; no end time is kept", () => {
  const feature = (event: string, severity: string, ends: string | null) => ({
    properties: { id: event, status: "Actual", messageType: "Alert", event, severity, ends, areaDesc: "" },
  });
  const raw = {
    features: [
      feature("C", "Weird", "2027-01-01T00:00:00Z"),
      feature("B", "Severe", "2027-01-02T00:00:00Z"),
      feature("A", "Severe", "2027-01-01T00:00:00Z"),
      feature("D", "Severe", null),
    ],
  };
  const { alerts } = normalise(raw, NOW);
  assert.deepEqual(
    alerts.map((a) => a.event),
    ["A", "B", "D", "C"],
  );
  assert.equal(alerts[2]?.ends, null);
  assert.equal(alerts[3]?.severity, "Unknown");
});

test("normalise: malformed response fails readably", () => {
  assert.throws(() => normalise({}, NOW), /no features list/);
  assert.throws(() => normalise({ features: ["x"] }, NOW), /alert must be a mapping/);
});

test("provider: requests geo+json and returns normalised data", async () => {
  let headers: Record<string, string> | undefined;
  const ctx = {
    fetch: async (_url: string, init?: { headers?: Record<string, string> }) => {
      headers = init?.headers;
      return new Response(JSON.stringify(empty));
    },
  } as unknown as WidgetContext;
  const data = await provider.load!(provider.parseSettings({ latitude: 42.36, longitude: -71.06 }), ctx);
  assert.deepEqual(data, { alerts: [] });
  assert.equal(headers?.Accept, "application/geo+json");
  assert.equal(provider.ttlSeconds, 120);
  assert.deepEqual(provider.clientSettings?.(provider.parseSettings({ latitude: 1, longitude: 2, zones: "PZZ135", maxHeight: 30 })), { lines: 4, maxHeight: 30 });
});

test("provider: with extra zones it asks for the point and the zones, and merges them", async () => {
  const urls: string[] = [];
  const ctx = {
    fetch: async (url: string) => {
      urls.push(url);
      const zone = new URL(url).searchParams.has("zone");
      const event = zone ? "Gale Warning" : "Flood Watch";
      return new Response(JSON.stringify({ features: [{ properties: { id: event, status: "Actual", messageType: "Alert", event, severity: "Moderate" } }] }));
    },
  } as unknown as WidgetContext;
  const data = (await provider.load!(provider.parseSettings({ latitude: 42.36, longitude: -71.06, zones: "PZZ135" }), ctx)) as { alerts: { event: string }[] };
  assert.equal(urls.length, 2);
  assert.equal(new URL(urls[0]!).searchParams.get("zone"), null);
  assert.equal(new URL(urls[1]!).searchParams.get("zone"), "PZZ135");
  assert.equal(new URL(urls[1]!).searchParams.get("point"), null);
  assert.deepEqual(data.alerts.map((a) => a.event), ["Flood Watch", "Gale Warning"]);
});

test("provider: a failing zone request is logged and the place's own alerts still show; a failing point request fails", async () => {
  const logged: string[] = [];
  const flood = { features: [{ properties: { id: "f", status: "Actual", messageType: "Alert", event: "Flood Watch", severity: "Severe" } }] };
  const ctx = (failing: "zone" | "point") =>
    ({
      fetch: async (url: string) => {
        if (new URL(url).searchParams.has(failing)) throw new Error("HTTP 400");
        return new Response(JSON.stringify(flood));
      },
      log: (m: string) => logged.push(m),
    }) as unknown as WidgetContext;
  const settings = provider.parseSettings({ latitude: 42.36, longitude: -71.06, zones: "PZZ135" });
  const data = (await provider.load!(settings, ctx("zone"))) as { alerts: { event: string }[] };
  assert.deepEqual(data.alerts.map((a) => a.event), ["Flood Watch"]);
  assert.match(logged.join(), /zones PZZ135 unavailable: HTTP 400/);
  await assert.rejects(provider.load!(settings, ctx("point")), /HTTP 400/);
});

test("normalise: alerts without an id are never merged", () => {
  const feature = { properties: { status: "Actual", messageType: "Alert", event: "Gale Warning", severity: "Minor" } };
  assert.equal(normalise({ features: [feature, feature] }, NOW).alerts.length, 2);
});

test("browser: activeAlerts drops ended alerts, keeps open-ended and unreadable ones", async () => {
  const g = globalThis as any;
  g.HTMLElement ??= class {};
  g.CSSStyleSheet ??= class {
    replaceSync() {}
  };
  const { activeAlerts } = (await import(new URL("../web/widgets/alerts.js", import.meta.url).href)) as any;
  const at = (id: string, ends: string | null) => ({ id, ends });
  const now = Date.parse("2026-12-17T15:45:00Z");
  const kept = activeAlerts([at("past", "2026-12-17T15:44:59Z"), at("edge", "2026-12-17T15:45:00Z"), at("future", "2026-12-17T15:45:01Z"), at("none", null), at("bad", "soon")], now);
  assert.deepEqual(kept.map((a: any) => a.id), ["future", "none", "bad"]);
});
