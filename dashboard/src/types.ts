// The contract between the dashboard core and a widget's server half.
//
// A widget is two small modules that share a `type` name:
//   src/widgets/<type>.ts   provider: fetches and shapes data (optional; a clock needs none)
//   web/widgets/<type>.js   custom element: renders that data
// The core owns everything else: config, caching, routing, layout, refresh, reload.

export interface DashboardInfo {
  name: string;
  /** IANA zone, e.g. America/New_York. Day boundaries and clock use this, not the server's zone. */
  timezone: string;
  /** BCP 47 tag, e.g. en-US. */
  locale: string;
}

export interface WidgetContext {
  dashboard: DashboardInfo;
  widgetId: string;
  /** Writable directory private to this widget type, for on-disk caches. Created on demand. */
  cacheDir: string;
  /** fetch with a timeout and the configured User-Agent; throws on non-2xx. */
  fetch(url: string, init?: { headers?: Record<string, string>; timeoutMs?: number }): Promise<Response>;
  log(message: string): void;
}

export interface Asset {
  body: Uint8Array;
  contentType: string;
  /** Browser cache lifetime. Omit for no caching. */
  maxAgeSeconds?: number;
}

export interface WidgetProvider<Settings = unknown, Data = unknown> {
  type: string;
  /** How long a loaded result is served from memory before `load` runs again. */
  ttlSeconds: number;
  /** Validate the `settings:` block from the dashboard file. Throw an Error with a readable message. */
  parseSettings(raw: unknown): Settings;
  /** Produce the data the client element renders. Must be JSON-serialisable. */
  load?(settings: Settings, ctx: WidgetContext): Promise<Data>;
  /**
   * The part of the settings the browser may see. Default: nothing, because settings
   * routinely hold secrets (private calendar URLs, API tokens).
   */
  clientSettings?(settings: Settings): Record<string, unknown>;
  /** Serve a binary sub-resource (e.g. a photo) at .../widgets/<id>/asset/<path>. Return null for 404. */
  asset?(settings: Settings, ctx: WidgetContext, path: string, query: URLSearchParams): Promise<Asset | null>;
}

/** What the data endpoint returns: the payload plus enough to tell fresh from stale. */
export interface DataEnvelope<Data = unknown> {
  data: Data;
  /** ISO time `data` was loaded. */
  fetchedAt: string;
  /** True when the latest load failed and `data` is the last good result. */
  stale: boolean;
  error?: string;
}

export class SettingsError extends Error {}

/** Narrow an unknown `settings:` value to a plain object, or fail with a readable message. */
export function asRecord(raw: unknown, what = "settings"): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new SettingsError(`${what} must be a mapping`);
  return raw as Record<string, unknown>;
}

export function optString(rec: Record<string, unknown>, key: string, fallback: string): string {
  const v = rec[key];
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  throw new SettingsError(`${key} must be a string`);
}

export function optNumber(
  rec: Record<string, unknown>,
  key: string,
  fallback: number,
  range?: { min?: number; max?: number },
): number {
  const v = rec[key];
  if (v === undefined || v === null || v === "") return fallback;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw new SettingsError(`${key} must be a number`);
  if (range?.min !== undefined && n < range.min) throw new SettingsError(`${key} must be at least ${range.min}`);
  if (range?.max !== undefined && n > range.max) throw new SettingsError(`${key} must be at most ${range.max}`);
  return n;
}

export function reqNumber(rec: Record<string, unknown>, key: string, range?: { min?: number; max?: number }): number {
  const v = rec[key];
  if (v === undefined || v === null || v === "") throw new SettingsError(`${key} is required`);
  return optNumber(rec, key, 0, range);
}
