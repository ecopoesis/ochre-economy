import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { SettingsError } from "./types.ts";
import { parseZones } from "./widgets/alerts.ts";

// Household settings that change without a deploy: which calendars, where the house is.
// They are edited on the management page, kept in one JSON file, and reach dashboards
// as the same ${VARIABLES} the environment provides. A stored value wins over the
// environment; the environment is the starting point before anything is saved.

export interface StoredCalendar {
  id: string;
  /** Empty means "use the name the feed gives itself". */
  name: string;
  url: string;
  /** #rrggbb, or empty for the default accent. */
  color: string;
  enabled: boolean;
}

export interface Settings {
  latitude: string;
  longitude: string;
  timezone: string;
  units: "imperial" | "metric";
  /** Extra NWS zone codes for weather alerts, separated by spaces; may be empty. */
  alertZones: string;
  calendarDays: number;
  photoIntervalSeconds: number;
  calendars: StoredCalendar[];
}

/** A calendar as the management page sees it: the address is a secret, so only a hint leaves the server. */
export interface CalendarView {
  id: string;
  name: string;
  color: string;
  enabled: boolean;
  urlHint: string;
}

export type SettingsView = Omit<Settings, "calendars"> & { calendars: CalendarView[] };

/** What the page sends back. A calendar without `url` keeps the address stored under its id. */
export interface CalendarInput {
  id?: unknown;
  name?: unknown;
  url?: unknown;
  color?: unknown;
  enabled?: unknown;
}

type Env = Record<string, string | undefined>;

const MAX_CALENDARS = 50;

function stableId(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 12);
}

/**
 * Enough of an address to recognise it, never enough to use it. Services put the secret
 * in different places (a path folder for Google, the last path segment for iCloud and
 * Nextcloud), so only the host is shown, plus a file name when it is plainly just a
 * file name.
 */
export function urlHint(url: string): string {
  try {
    const u = new URL(url);
    const file = u.pathname.split("/").pop() ?? "";
    return /^[a-z][a-z_-]{0,19}\.ics$/i.test(file) ? `${u.host} … ${file}` : u.host;
  } catch {
    return "(unreadable address)";
  }
}

/** webcal:// and webcals:// are how calendar apps spell http(s). */
export function webAddress(raw: string): string {
  return raw.trim().replace(/^webcals?:\/\//i, "https://");
}

function normaliseUrl(raw: string, where: string): string {
  const text = webAddress(raw);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new SettingsError(`${where}: that is not a web address`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SettingsError(`${where}: the address must start with https://`);
  return url.href;
}

function numberIn(raw: unknown, label: string, min: number, max: number, whole = false): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) {
    throw new SettingsError(`${label} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}`);
  }
  return n;
}

function timezoneOf(raw: unknown): string {
  const zone = typeof raw === "string" ? raw.trim() : "";
  try {
    if (!zone) throw new Error("empty");
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    throw new SettingsError(`Time zone "${zone}" is not a known zone (for example America/New_York)`);
  }
  return zone;
}

function unitsOf(raw: unknown): "imperial" | "metric" {
  if (raw !== "imperial" && raw !== "metric") throw new SettingsError("Units must be imperial or metric");
  return raw;
}

function alertZonesOf(raw: unknown): string {
  if (raw !== undefined && raw !== null && typeof raw !== "string") throw new SettingsError("Extra alert zones must be text");
  try {
    return parseZones(raw ?? "").join(" ");
  } catch (err) {
    throw new SettingsError(`Extra alert ${err instanceof Error ? err.message : String(err)}`);
  }
}

function colorOf(raw: unknown, where: string): string {
  const color = typeof raw === "string" ? raw.trim() : "";
  if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) throw new SettingsError(`${where}: the colour must look like #3b82f6`);
  return color;
}

function nameOf(raw: unknown, where: string): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (name.length > 60) throw new SettingsError(`${where}: the name is too long (60 characters at most)`);
  return name;
}

/** One validator per field, used both when saving and when reading the file back. */
const FIELDS: { [K in Exclude<keyof Settings, "calendars">]: (raw: unknown) => Settings[K] } = {
  latitude: (raw) => String(numberIn(raw, "Latitude", -90, 90)),
  longitude: (raw) => String(numberIn(raw, "Longitude", -180, 180)),
  timezone: timezoneOf,
  units: unitsOf,
  alertZones: alertZonesOf,
  calendarDays: (raw) => numberIn(raw, "Days shown", 1, 14, true),
  photoIntervalSeconds: (raw) => numberIn(raw, "Seconds per photo", 5, 86_400, true),
};

/**
 * Read a stored document defensively: keep every field that is valid, drop (and report)
 * every one that is not. The file is shared between server versions and can be edited by
 * hand, and a bad value in it must cost one setting, never the wall.
 */
function sanitise(doc: Record<string, unknown>, problems: string[]): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const key of Object.keys(FIELDS) as (keyof typeof FIELDS)[]) {
    if (doc[key] === undefined) continue;
    try {
      (out as Record<string, unknown>)[key] = FIELDS[key](doc[key]);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : String(err));
    }
  }
  if (doc.calendars !== undefined) {
    if (!Array.isArray(doc.calendars)) {
      problems.push("calendars is not a list");
    } else {
      const seen = new Set<string>();
      out.calendars = [];
      doc.calendars.slice(0, MAX_CALENDARS).forEach((c: unknown, i) => {
        const where = `Calendar ${i + 1}`;
        try {
          if (!c || typeof c !== "object") throw new SettingsError(`${where}: expected an object`);
          const r = c as Record<string, unknown>;
          const url = normaliseUrl(typeof r.url === "string" ? r.url : "", where);
          if (seen.has(url)) throw new SettingsError(`${where}: listed twice`);
          seen.add(url);
          const id = typeof r.id === "string" && /^[\w-]{1,40}$/.test(r.id) ? r.id : stableId(url);
          out.calendars!.push({ id, name: nameOf(r.name, where), url, color: colorOf(r.color, where), enabled: r.enabled !== false });
        } catch (err) {
          problems.push(err instanceof Error ? err.message : String(err));
        }
      });
    }
  }
  return out;
}

/** From the environment, keep the codes that are valid: one typo must not drop the rest. */
function envZones(raw: string | undefined): string {
  const codes = (raw ?? "").split(/[\s,]+/).filter((code) => {
    try {
      return parseZones(code).length > 0;
    } catch {
      return false;
    }
  });
  return parseZones(codes.slice(0, 10)).join(" ");
}

/** Defaults taken from the environment, used for anything not yet saved. */
function fromEnv(env: Env): Settings {
  const num = (v: string | undefined, fallback: number) => (v && Number.isFinite(Number(v)) ? Number(v) : fallback);
  return {
    latitude: env.LATITUDE ?? "",
    longitude: env.LONGITUDE ?? "",
    timezone: env.TIMEZONE || "America/New_York",
    units: env.UNITS === "metric" ? "metric" : "imperial",
    alertZones: envZones(env.ALERT_ZONES),
    calendarDays: num(env.CALENDAR_DAYS, 4),
    photoIntervalSeconds: num(env.PHOTO_INTERVAL_SECONDS, 60),
    calendars: [...new Set((env.CALENDAR_URLS ?? "").split(/[\s,]+/).filter(Boolean).map(webAddress))].map((url) => ({
      id: stableId(url),
      name: "",
      url,
      color: "",
      enabled: true,
    })),
  };
}

export class SettingsStore {
  #file: string;
  #env: Env;
  #stamp = "";
  #saved: Partial<Settings> = {};
  /** The document as last read, including keys this version does not know, so a save keeps them. */
  #document: Record<string, unknown> = {};
  #log: (message: string) => void;

  constructor(file: string, env: Env, log: (message: string) => void = () => {}) {
    this.#file = file;
    this.#env = env;
    this.#log = log;
  }

  /** Changes whenever the file on disk does; cheap enough to call on every request. */
  stamp(): string {
    try {
      const st = statSync(this.#file);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "none";
    }
  }

  #load(): Partial<Settings> {
    const stamp = this.stamp();
    if (stamp === this.#stamp) return this.#saved;
    this.#stamp = stamp;
    if (stamp === "none") {
      this.#saved = {};
      this.#document = {};
      return this.#saved;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      const problems: string[] = [];
      this.#document = parsed as Record<string, unknown>;
      this.#saved = sanitise(this.#document, problems);
      for (const problem of problems) this.#log(`settings file: ignoring a bad value (${problem})`);
    } catch (err) {
      // Unreadable (half-written, hand-edited): keep what was last read successfully
      // rather than snapping every screen back to the environment's defaults.
      this.#log(`settings file is unreadable, keeping the previous settings: ${err instanceof Error ? err.message : err}`);
    }
    return this.#saved;
  }

  /** Saved values over environment defaults. */
  current(): Settings {
    return { ...fromEnv(this.#env), ...this.#load() };
  }

  view(): SettingsView {
    const s = this.current();
    return {
      ...s,
      calendars: s.calendars.map((c) => ({ id: c.id, name: c.name, color: c.color, enabled: c.enabled, urlHint: urlHint(c.url) })),
    };
  }

  /**
   * The variables dashboards interpolate. Strings replace ${NAME} anywhere; CALENDARS is a
   * list and replaces a value that is exactly ${CALENDARS}.
   */
  variables(): Record<string, unknown> {
    const s = this.current();
    return {
      ...this.#env,
      LATITUDE: s.latitude,
      LONGITUDE: s.longitude,
      TIMEZONE: s.timezone,
      UNITS: s.units,
      ALERT_ZONES: s.alertZones,
      CALENDAR_DAYS: String(s.calendarDays),
      PHOTO_INTERVAL_SECONDS: String(s.photoIntervalSeconds),
      CALENDARS: s.calendars
        .filter((c) => c.enabled)
        .map((c) => ({ url: c.url, ...(c.name ? { name: c.name } : {}), ...(c.color ? { color: c.color } : {}) })),
    };
  }

  /** Validate everything the page sent and write it. Throws SettingsError naming the field. */
  save(input: unknown): SettingsView {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new SettingsError("expected a settings object");
    const raw = input as Record<string, unknown>;
    const existing = new Map(this.current().calendars.map((c) => [c.id, c]));

    if (!Array.isArray(raw.calendars)) throw new SettingsError("calendars must be a list");
    if (raw.calendars.length > MAX_CALENDARS) throw new SettingsError(`At most ${MAX_CALENDARS} calendars`);
    const seen = new Set<string>();
    const calendars = (raw.calendars as CalendarInput[]).map((c, i): StoredCalendar => {
      const where = `Calendar ${i + 1}`;
      if (!c || typeof c !== "object") throw new SettingsError(`${where}: expected an object`);
      const kept = typeof c.id === "string" ? existing.get(c.id) : undefined;
      const typed = typeof c.url === "string" ? c.url.trim() : "";
      if (!typed && !kept) throw new SettingsError(`${where}: paste the calendar's iCal address`);
      const url = typed ? normaliseUrl(typed, where) : kept!.url;
      if (seen.has(url)) throw new SettingsError(`${where}: this address is already in the list`);
      seen.add(url);
      const id = kept && !typed ? kept.id : randomUUID().slice(0, 12);
      return { id, name: nameOf(c.name, where), url, color: colorOf(c.color, where), enabled: c.enabled !== false };
    });

    const next: Settings = {
      latitude: FIELDS.latitude(raw.latitude),
      longitude: FIELDS.longitude(raw.longitude),
      timezone: FIELDS.timezone(raw.timezone),
      units: FIELDS.units(raw.units),
      // A page loaded before this field existed does not send it: keep what is saved.
      alertZones: raw.alertZones === undefined ? this.current().alertZones : FIELDS.alertZones(raw.alertZones),
      calendarDays: FIELDS.calendarDays(raw.calendarDays),
      photoIntervalSeconds: FIELDS.photoIntervalSeconds(raw.photoIntervalSeconds),
      calendars,
    };

    // Keys this version does not know (written by a newer server sharing the file) survive.
    const document = { ...this.#document, ...next };
    // Write beside the target, flush, then rename: a reader, a second server sharing the
    // file, or a power cut never sees half a document. The name is unique per write
    // because both servers run as pid 1 in their containers.
    mkdirSync(dirname(this.#file), { recursive: true });
    const temp = `${this.#file}.${randomUUID()}.tmp`;
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(document, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.#file);
    this.#stamp = "";
    return this.view();
  }

  /** The stored address for a calendar id, for the server-side feed check. */
  calendarUrl(id: string): string | undefined {
    return this.current().calendars.find((c) => c.id === id)?.url;
  }
}

export interface FeedCheck {
  ok: boolean;
  /** The feed's own name, when it has one. */
  name?: string;
  events?: number;
  problem?: string;
}

/** The body as text, or undefined when it is larger than `limit` bytes. */
async function readCapped(response: Response, limit: number): Promise<string | undefined> {
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) {
      await response.body.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Fetch a feed and say whether it is a calendar. Never includes the address in the result. */
export async function checkFeed(url: string, userAgent: string): Promise<FeedCheck> {
  try {
    const response = await fetch(url, { headers: { "User-Agent": userAgent }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) return { ok: false, problem: `The calendar's server answered ${response.status}` };
    const text = await readCapped(response, 5_000_000);
    if (text === undefined) return { ok: false, problem: "That file is too large to be a calendar" };
    if (!/^\uFEFF?\s*BEGIN:VCALENDAR/i.test(text)) return { ok: false, problem: "That address does not return a calendar (iCal) file" };
    const name = /^X-WR-CALNAME[^:\r\n]*:(.*)$/im.exec(text)?.[1]?.trim();
    return { ok: true, name: name || undefined, events: (text.match(/^BEGIN:VEVENT/gim) ?? []).length };
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "timed out" : "could not be reached";
    return { ok: false, problem: `The calendar's server ${reason}` };
  }
}
