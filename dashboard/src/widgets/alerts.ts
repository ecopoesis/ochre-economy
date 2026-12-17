// Alerts: active US National Weather Service alerts for a point (api.weather.gov).

import type { WidgetContext, WidgetProvider } from "../types.ts";
import { asRecord, reqNumber } from "../types.ts";

export interface AlertsSettings {
  latitude: number;
  longitude: number;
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
}

export interface AlertsData {
  alerts: Alert[];
}

const SEVERITY_RANK: Record<Severity, number> = { Extreme: 0, Severe: 1, Moderate: 2, Minor: 3, Unknown: 4 };

export function parseSettings(raw: unknown): AlertsSettings {
  const rec = asRecord(raw);
  return {
    latitude: reqNumber(rec, "latitude", { min: -90, max: 90 }),
    longitude: reqNumber(rec, "longitude", { min: -180, max: 180 }),
  };
}

/** api.weather.gov accepts at most four decimal places in a point. */
export function alertsUrl(settings: AlertsSettings): string {
  const point = `${settings.latitude.toFixed(4)},${settings.longitude.toFixed(4)}`;
  const params = new URLSearchParams({ point, status: "actual", message_type: "alert,update" });
  return `https://api.weather.gov/alerts/active?${params}`;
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

/**
 * Keep only alerts that are real, current and in force, most severe first
 * (ties: ending soonest, then by event name).
 */
export function normalise(raw: unknown, now: Date = new Date()): AlertsData {
  const features = asRecord(raw, "alerts response").features;
  if (!Array.isArray(features)) throw new Error("alerts response has no features list");

  const alerts: Array<Alert & { endMs: number | null }> = [];
  for (const feature of features) {
    const p = asRecord(asRecord(feature, "alert").properties, "alert properties");
    if (p.status !== "Actual") continue; // Test, Exercise, System, Draft
    if (p.messageType === "Cancel") continue;
    const event = text(p.event);
    if (!event) continue;
    const endMs = time(p.ends) ?? time(p.expires);
    if (endMs !== null && endMs <= now.getTime()) continue;
    alerts.push({
      id: text(p.id) || text(asRecord(feature).id) || event,
      event,
      headline: text(p.headline),
      severity: severity(p.severity),
      ends: endMs === null ? null : new Date(endMs).toISOString(),
      area: text(p.areaDesc),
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
  async load(settings: AlertsSettings, ctx: WidgetContext): Promise<AlertsData> {
    const response = await ctx.fetch(alertsUrl(settings), { headers: { Accept: "application/geo+json" } });
    return normalise(await response.json());
  },
};
