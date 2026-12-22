// Alerts: active US National Weather Service alerts (api.weather.gov) for a point, plus
// any extra forecast zones. The point alone misses alerts people still expect to see:
// marine zones (a gale warning for the harbour down the road) never contain a point on land.

import type { WidgetContext, WidgetProvider } from "../types.ts";
import { asRecord, optNumber, reqNumber, SettingsError } from "../types.ts";

export interface AlertsSettings {
  latitude: number;
  longitude: number;
  /** Extra NWS zone codes (e.g. a marine zone) whose alerts are shown as well. */
  zones: string[];
  /** Lines of text on show under the alert's name; the rest scrolls into view. */
  lines: number;
  /** Tallest the box may grow, in rem, whatever `lines` says. */
  maxHeight: number;
}

/** One labelled part of an alert's text ("What", "Where", ...); the label is empty for plain text. */
export interface AlertSection {
  label: string;
  /** Paragraphs and list items, one per line. */
  text: string;
}

export type Severity = "Extreme" | "Severe" | "Moderate" | "Minor" | "Unknown";

export interface Alert {
  id: string;
  /** e.g. "Winter Storm Warning". */
  event: string;
  /** NWS's one-line summary; may be empty. */
  headline: string;
  severity: Severity;
  /** ISO time the alert ends (falls back to its expiry); null when the NWS gives neither. */
  ends: string | null;
  /** Affected area, e.g. "Suffolk; Essex". */
  area: string;
  /** The alert's description, split into its labelled parts. */
  sections: AlertSection[];
  /** What the NWS says to do; may be empty. */
  instruction: string;
}

export interface AlertsData {
  alerts: Alert[];
}

const SEVERITY_RANK: Record<Severity, number> = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };

const MAX_ZONES = 10;

/**
 * NWS zone codes from a list or a string separated by spaces or commas: two letters,
 * Z (forecast or marine zone) or C (county), three digits. Upper-cased, duplicates dropped.
 */
export function parseZones(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,]+/) : raw == null ? [] : null;
  if (!items) throw new SettingsError("zones must be a list or a string of zone codes");
  const zones = new Set<string>();
  for (const item of items) {
    if (item === "") continue;
    const code = typeof item === "string" ? item.trim().toUpperCase() : "";
    if (!/^[A-Z]{2}[ZC]\d{3}$/.test(code)) {
      throw new SettingsError(`zones: ${JSON.stringify(item)} is not an NWS zone code (for example PZZ135)`);
    }
    zones.add(code);
  }
  if (zones.size > MAX_ZONES) throw new SettingsError(`zones: at most ${MAX_ZONES}`);
  return [...zones];
}

export function parseSettings(raw: unknown): AlertsSettings {
  const rec = asRecord(raw);
  return {
    latitude: reqNumber(rec, "latitude", { min: -90, max: 90 }),
    longitude: reqNumber(rec, "longitude", { min: -180, max: 180 }),
    zones: parseZones(rec.zones),
    lines: Math.round(optNumber(rec, "lines", 4, { min: 1, max: 30 })),
    maxHeight: optNumber(rec, "maxHeight", 20, { min: 4, max: 100 }),
  };
}

const QUERY = { status: "actual", message_type: "alert,update" };

/** api.weather.gov accepts at most four decimal places in a point. */
export function alertsUrl(settings: Pick<AlertsSettings, "latitude" | "longitude">): string {
  const point = `${settings.latitude.toFixed(4)},${settings.longitude.toFixed(4)}`;
  return `https://api.weather.gov/alerts/active?${new URLSearchParams({ point, ...QUERY })}`;
}

/** Alerts for whole zones. The API refuses `point` and `zone` in one request, so this is a second one. */
export function zonesUrl(zones: string[]): string {
  return `https://api.weather.gov/alerts/active?${new URLSearchParams({ zone: zones.join(","), ...QUERY })}`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function time(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function severity(value: unknown): Severity {
  return typeof value === "string" && Object.hasOwn(SEVERITY_RANK, value) ? (value as Severity) : "Unknown";
}

/** NWS text is hard-wrapped at about 70 columns: rejoin the lines, keeping paragraphs and "- " list items apart. */
function unwrap(raw: string): string {
  const out: string[] = [];
  let open = false;
  for (const line of raw.split("\n").map((l) => l.trim())) {
    if (line === "") {
      open = false;
    } else if (/^[-*•]\s/.test(line) || !open) {
      out.push(line.replace(/^[-*•]\s+/, ""));
      open = true;
    } else {
      out[out.length - 1] += ` ${line}`;
    }
  }
  // A line that is only a link is no use on a wall.
  return out.filter((p) => !/^https?:\/\/\S+$/i.test(p)).join("\n");
}

function sentenceCase(label: string): string {
  const lower = label.trim().toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * Split an alert description into its parts. Most NWS products use the "What, Where, When,
 * Impacts" layout: bullets written `* WHAT...text`. Text outside any bullet (some products
 * have only that) comes back with an empty label.
 */
export function parseDescription(description: string): AlertSection[] {
  const sections: AlertSection[] = [];
  const marker = /^\*\s*([A-Z][A-Z /&'-]*?)\.\.\./gm;
  let label = "";
  let from = 0;
  const push = (to: number) => {
    const text = unwrap(description.slice(from, to));
    if (text) sections.push({ label, text });
  };
  for (const match of description.matchAll(marker)) {
    push(match.index);
    label = sentenceCase(match[1]!);
    from = match.index + match[0].length;
  }
  push(description.length);
  return sections;
}

/**
 * Keep only alerts that are real, current and in force, most severe first
 * (ties: ending soonest, then by event name).
 */
export function normalise(raw: unknown | unknown[], now: Date = new Date()): AlertsData {
  const features: unknown[] = [];
  for (const response of Array.isArray(raw) ? raw : [raw]) {
    const list = asRecord(response, "alerts response").features;
    if (!Array.isArray(list)) throw new Error("alerts response has no features list");
    features.push(...list);
  }

  const alerts: Array<Alert & { endMs: number | null }> = [];
  const seen = new Set<string>();
  for (const feature of features) {
    const p = asRecord(asRecord(feature, "alert").properties, "alert properties");
    if (p.status !== "Actual") continue; // Test, Exercise, System, Draft
    if (p.messageType === "Cancel") continue;
    const event = text(p.event);
    if (!event) continue;
    const endMs = time(p.ends) ?? time(p.expires);
    if (endMs !== null && endMs <= now.getTime()) continue;
    // The same alert comes back from the point and from a zone it covers.
    const realId = text(p.id) || text(asRecord(feature).id);
    if (realId && seen.has(realId)) continue;
    seen.add(realId);
    const id = realId || event;
    alerts.push({
      id,
      event,
      headline: text(p.headline),
      severity: severity(p.severity),
      ends: endMs === null ? null : new Date(endMs).toISOString(),
      area: text(p.areaDesc),
      sections: parseDescription(text(p.description)),
      instruction: unwrap(text(p.instruction)),
      endMs,
    });
  }

  alerts.sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      (a.endMs ?? Infinity) - (b.endMs ?? Infinity) ||
      a.event.localeCompare(b.event),
  );
  return { alerts: alerts.map(({ endMs: _endMs, ...alert }) => alert) };
}

export const provider: WidgetProvider<AlertsSettings, AlertsData> = {
  type: "alerts",
  ttlSeconds: 120,
  parseSettings,
  clientSettings: (settings) => ({ lines: settings.lines, maxHeight: settings.maxHeight }),
  async load(settings: AlertsSettings, ctx: WidgetContext): Promise<AlertsData> {
    const get = async (url: string): Promise<unknown> => (await ctx.fetch(url, { headers: { Accept: "application/geo+json" } })).json();
    // The extra zones are a bonus: a mistyped code or a failing zone request must never
    // cost the alerts for the place itself.
    const [point, zones] = await Promise.allSettled([get(alertsUrl(settings)), settings.zones.length > 0 ? get(zonesUrl(settings.zones)) : null]);
    if (point.status === "rejected") throw point.reason;
    const responses = [point.value];
    if (zones.status === "rejected") {
      ctx.log(`alerts for zones ${settings.zones.join(", ")} unavailable: ${zones.reason instanceof Error ? zones.reason.message : String(zones.reason)}`);
    } else if (zones.value !== null) {
      responses.push(zones.value);
    }
    return normalise(responses);
  },
};
