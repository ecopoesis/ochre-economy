// Calendar: an agenda of the next few days from one or more iCal feeds.
//
// Settings:
//   days       how many calendar days to show, starting today (1-14, default 4)
//   feeds      iCal addresses, as one string separated by spaces/commas or as a list
//   calendars  list of { url, name?, color? } for feeds that need a name or accent colour
// Feed addresses are secrets (Google's "secret address in iCal format"): they never
// reach the browser, a log line or an error message.

import ICAL from "ical.js";
import { asRecord, optNumber, SettingsError } from "../types.ts";
import type { WidgetContext, WidgetProvider } from "../types.ts";

type IcalTime = InstanceType<typeof ICAL.Time>;
type IcalComponent = InstanceType<typeof ICAL.Component>;
type IcalEvent = InstanceType<typeof ICAL.Event>;

export interface CalendarSource {
  url: string;
  name?: string;
  color?: string;
}

export interface CalendarSettings {
  days: number;
  calendars: CalendarSource[];
}

export interface AgendaEvent {
  title: string;
  /** Timed: ISO instant. All-day: the first date, YYYY-MM-DD. */
  start: string;
  /** Timed: ISO instant. All-day: the day after the last date (exclusive), YYYY-MM-DD. */
  end: string;
  allDay: boolean;
  location?: string;
  calendar: string;
  color?: string;
  /** Which of the event's days this row is (1-based); above 1 means it continues from an earlier day. */
  day: number;
  /** How many dashboard-local days the event covers. */
  dayCount: number;
}

export interface AgendaDay {
  /** YYYY-MM-DD in the dashboard's zone. */
  date: string;
  events: AgendaEvent[];
}

export interface AgendaData {
  days: AgendaDay[];
  /** Calendars whose latest fetch failed (shown from an earlier copy, or missing). */
  failedCalendars: string[];
}

export interface FeedText {
  ics: string;
  calendar: string;
  color?: string;
}

// ---------------------------------------------------------------------------
// Settings

const COLOR = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30}|(rgb|rgba|hsl|hsla|oklch|oklab)\([0-9\s.,%/+-]+\))$/;

/** Normalise one feed address, or return null for an empty one. Never echoes the address. */
function feedUrl(raw: unknown, where: string): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new SettingsError(`${where} must be a string`);
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const url = trimmed.replace(/^webcals?:\/\//i, "https://");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SettingsError(`${where} is not a valid address`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SettingsError(`${where} must be an http, https or webcal address`);
  }
  return parsed.href;
}

function parseSettings(raw: unknown): CalendarSettings {
  const rec = asRecord(raw);
  const days = optNumber(rec, "days", 4, { min: 1, max: 14 });
  if (!Number.isInteger(days)) throw new SettingsError("days must be a whole number");

  const calendars: CalendarSource[] = [];
  const seen = new Set<string>();
  const add = (source: CalendarSource) => {
    if (seen.has(source.url)) return;
    seen.add(source.url);
    calendars.push(source);
  };

  const listed = rec.calendars;
  if (listed !== undefined && listed !== null && listed !== "") {
    if (!Array.isArray(listed)) throw new SettingsError("calendars must be a list");
    listed.forEach((item: unknown, i) => {
      const where = `calendars[${i}]`;
      const entry = typeof item === "string" ? { url: item } : asRecord(item, where);
      const url = feedUrl(entry.url, `${where}.url`);
      if (!url) return;
      const source: CalendarSource = { url };
      if (entry.name !== undefined && entry.name !== null && entry.name !== "") {
        if (typeof entry.name !== "string") throw new SettingsError(`${where}.name must be a string`);
        source.name = entry.name.trim();
      }
      if (entry.color !== undefined && entry.color !== null && entry.color !== "") {
        if (typeof entry.color !== "string" || !COLOR.test(entry.color.trim())) {
          throw new SettingsError(`${where}.color must be a CSS colour such as #3a7bd5 or teal`);
        }
        source.color = entry.color.trim();
      }
      add(source);
    });
  }

  const feeds = rec.feeds;
  if (feeds !== undefined && feeds !== null) {
    let items: unknown[];
    if (typeof feeds === "string") items = feeds.split(/[\s,]+/);
    else if (Array.isArray(feeds)) items = feeds;
    else throw new SettingsError("feeds must be a string or a list of addresses");
    items.forEach((item, i) => {
      const url = feedUrl(item, `feeds entry ${i + 1}`);
      if (url) add({ url });
    });
  }

  return { days, calendars };
}

// ---------------------------------------------------------------------------
// Time helpers (all in the dashboard's zone)

const formatters = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock fields of an instant in a zone. */
function wallClock(ms: number, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const p: Record<string, number> = {};
  for (const part of partsFormatter(timeZone).formatToParts(ms)) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { y: p.year!, mo: p.month!, d: p.day!, h: p.hour! % 24, mi: p.minute!, s: p.second! };
}

function offsetMs(ms: number, timeZone: string): number {
  const w = wallClock(ms, timeZone);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/** The instant a wall-clock time names in a zone (a skipped time resolves forward, a repeated one to the first). */
export function wallToInstant(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  // The offsets a day either side bracket any transition near this wall time.
  const before = guess - offsetMs(guess - 86_400_000, timeZone);
  const after = guess - offsetMs(guess + 86_400_000, timeZone);
  const roundTrips = (t: number) => {
    const w = wallClock(t, timeZone);
    return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s) === guess;
  };
  const candidates = [Math.min(before, after), Math.max(before, after)].filter(roundTrips);
  // Repeated hour: the first. Skipped hour: read with the earlier offset, which lands after the gap.
  return candidates[0] ?? before;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function ymd(y: number, mo: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${pad(mo)}-${pad(d)}`;
}

export function dateInZone(ms: number, timeZone: string): string {
  const w = wallClock(ms, timeZone);
  return ymd(w.y, w.mo, w.d);
}

function addDays(date: string, n: number): string {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function midnight(date: string, timeZone: string): number {
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  return wallToInstant(y, mo, d, 0, 0, 0, timeZone);
}

function isKnownZone(tzid: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tzid });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Expansion

/** A resolved occurrence before it is split into days. */
interface Occurrence {
  uid: string;
  title: string;
  location?: string;
  allDay: boolean;
  /** Timed: ms instants. All-day: dates. */
  startMs: number;
  endMs: number;
  startDate: string;
  endDate: string;
  calendar: string;
  color?: string;
}

type IcalProperty = InstanceType<typeof ICAL.Property>;
type IcalExpansion = InstanceType<typeof ICAL.RecurExpansion>;

/**
 * Where a recurring series' expansion stands. ical.js 2.2.1 can only start a series at its
 * DTSTART (`Event.iterator(t)` treats `t` as a new DTSTART, which shifts COUNT, the INTERVAL
 * phase and the BYDAY/BYMONTHDAY defaults), so a series is walked from DTSTART once and the
 * live expansion is kept here and resumed on later loads, carrying its own COUNT, BYSETPOS
 * and RDATE state with it.
 */
interface SeriesCursor {
  expansion: IcalExpansion;
  /** Occurrences taken from the expansion and not yet passed by any window, in order. */
  pending: IcalTime[];
  /** Every occurrence already discarded has a wall-clock start (as if UTC) before this. */
  discardedBefore: number;
  done: boolean;
}

/** By the series' recurrence content (DTSTART, RRULE, RDATE, their VTIMEZONEs) and the dashboard zone. */
const cursors = new Map<string, SeriesCursor>();
const MAX_CURSORS = 5_000;
/**
 * Steps one load may advance one series. A daily series from 1960 needs about 24,500 on its
 * first load and a handful afterwards; this bounds a pathological rule (FREQ=SECONDLY since
 * 1970), which then advances this far per load and is reported each time.
 */
const MAX_STEPS = 50_000;
const DAY_MS = 86_400_000;

/** Wall-clock fields read as if UTC: within 14 hours of the real instant whatever the zone. */
function wallMs(t: IcalTime): number {
  return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
}

function tzidOf(prop: IcalProperty | null | undefined): string | undefined {
  const tzParam = prop?.getParameter("tzid");
  return typeof tzParam === "string" ? tzParam : undefined;
}

/**
 * How to turn an ical.js time into an instant. Times tied to a VTIMEZONE in the file or
 * to UTC are exact; a TZID without a definition falls back to the IANA zone of that
 * name if there is one; floating times (and unknown TZIDs) are read in the dashboard zone.
 */
function makeResolver(component: IcalComponent, timeZone: string, property = "dtstart"): (t: IcalTime) => number {
  return propertyResolver(component.getFirstProperty(property), timeZone);
}

function propertyResolver(prop: IcalProperty | null | undefined, timeZone: string): (t: IcalTime) => number {
  const tzid = tzidOf(prop);
  return (t) => {
    if (t.zone && t.zone.tzid !== "floating") return t.toUnixTime() * 1000;
    const zone = tzid && isKnownZone(tzid) ? tzid : timeZone;
    return wallToInstant(t.year, t.month, t.day, t.hour, t.minute, t.second, zone);
  };
}

function timeKey(t: IcalTime, resolve: (t: IcalTime) => number): string {
  return t.isDate ? `D${ymd(t.year, t.month, t.day)}` : `T${resolve(t)}`;
}

function cleanText(v: unknown): string {
  return typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
}

function isCancelled(component: IcalComponent): boolean {
  return cleanText(component.getFirstPropertyValue("status")).toUpperCase() === "CANCELLED";
}

function occurrence(
  event: IcalEvent,
  start: IcalTime,
  end: IcalTime,
  resolve: (t: IcalTime) => number,
  feed: FeedText,
  resolveEnd: (t: IcalTime) => number = resolve,
): Occurrence {
  const allDay = start.isDate;
  const startDate = ymd(start.year, start.month, start.day);
  let endDate = ymd(end.year, end.month, end.day);
  if (allDay && endDate <= startDate) endDate = addDays(startDate, 1);
  const startMs = allDay ? 0 : resolve(start);
  const endMs = allDay ? 0 : Math.max(startMs, resolveEnd(end));
  const location = cleanText(event.location);
  return {
    uid: event.uid ?? "",
    title: cleanText(event.summary) || "(No title)",
    location: location || undefined,
    allDay,
    startMs,
    endMs,
    startDate,
    endDate,
    calendar: feed.calendar,
    color: feed.color,
  };
}

/** The end resolver for a component: DTEND's own TZID when it has a DTEND, else DTSTART's (DURATION). */
function endResolver(component: IcalComponent, timeZone: string, resolve: (t: IcalTime) => number): (t: IcalTime) => number {
  return component.hasProperty("dtend") ? makeResolver(component, timeZone, "dtend") : resolve;
}

/** What a series' expansion depends on, so a cursor survives refetches (Google rewrites DTSTAMP every time). */
function seriesKey(root: IcalComponent, master: IcalComponent, timeZone: string): string {
  const props = ["dtstart", "rrule", "rdate"].flatMap((name) => master.getAllProperties(name));
  const tzids = new Set(props.map(tzidOf).filter((t) => t !== undefined));
  const zones = root.getAllSubcomponents("vtimezone").filter((z) => tzids.has(cleanText(z.getFirstPropertyValue("tzid"))));
  return [timeZone, ...props.map((p) => p.toICALString()), ...zones.map((z) => z.toString())].join("\n");
}

/** Remember a cursor as most recently used, dropping the least recently used past the limit. */
function keepCursor(key: string, cursor: SeriesCursor): void {
  cursors.delete(key);
  cursors.set(key, cursor);
  if (cursors.size > MAX_CURSORS) cursors.delete(cursors.keys().next().value!);
}

/** Every occurrence in one feed that overlaps [windowStart, windowEnd). Throws if the text is not iCalendar. */
function expandFeed(
  feed: FeedText,
  timeZone: string,
  firstDate: string,
  lastDateExclusive: string,
  log?: (message: string) => void,
): Occurrence[] {
  const root = new ICAL.Component(ICAL.parse(feed.ics));
  if (root.name !== "vcalendar") throw new Error("not an iCalendar feed");
  const windowStart = midnight(firstDate, timeZone);
  const windowEnd = midnight(lastDateExclusive, timeZone);

  const overlaps = (o: Occurrence) =>
    o.allDay ? o.startDate < lastDateExclusive && o.endDate > firstDate : o.startMs < windowEnd && (o.endMs > windowStart || (o.endMs === o.startMs && o.startMs >= windowStart));

  // Group by UID: one master (no RECURRENCE-ID) plus any overrides of single instances.
  const groups = new Map<string, { master?: IcalComponent; overrides: IcalComponent[] }>();
  let anonymous = 0;
  for (const vevent of root.getAllSubcomponents("vevent")) {
    const uid = cleanText(vevent.getFirstPropertyValue("uid")) || `anonymous-${anonymous++}`;
    let group = groups.get(uid);
    if (!group) {
      group = { overrides: [] };
      groups.set(uid, group);
    }
    if (vevent.hasProperty("recurrence-id")) group.overrides.push(vevent);
    else if (!group.master) group.master = vevent;
  }

  const out: Occurrence[] = [];
  for (const group of groups.values()) {
    try {
      // Overrides stand on their own dates: one moved into the window from outside it shows,
      // one moved out of the window does not, whatever its RECURRENCE-ID says.
      const replaced = new Set<string>();
      for (const component of group.overrides) {
        const ev = new ICAL.Event(component);
        const resolve = makeResolver(component, timeZone);
        replaced.add(timeKey(ev.recurrenceId, makeResolver(component, timeZone, "recurrence-id")));
        if (isCancelled(component)) continue;
        const o = occurrence(ev, ev.startDate, ev.endDate, resolve, feed, endResolver(component, timeZone, resolve));
        if (overlaps(o)) out.push(o);
      }

      const master = group.master;
      if (!master || isCancelled(master)) continue;
      // EXDATEs are matched here as instants, like overrides: ical.js compares wall clocks, so an
      // EXDATE in UTC misses (or wrongly hits) an occurrence whose TZID has no VTIMEZONE.
      const excluded = new Set<string>();
      const excludedDays = new Set<string>();
      for (const prop of master.getAllProperties("exdate")) {
        const resolveEx = propertyResolver(prop, timeZone);
        for (const value of prop.getValues() as IcalTime[]) {
          if (value.isDate) excludedDays.add(ymd(value.year, value.month, value.day));
          else excluded.add(timeKey(value, resolveEx));
        }
      }
      master.removeAllProperties("exdate");
      // Exceptions are matched above, so relate none here (ical.js would otherwise relate every
      // RECURRENCE-ID in the file, whatever its UID).
      const event = new ICAL.Event(master, { exceptions: [] });
      const resolve = makeResolver(master, timeZone);
      const resolveEnd = endResolver(master, timeZone, resolve);
      if (!event.isRecurring()) {
        if (replaced.has(timeKey(event.startDate, resolve))) continue;
        const o = occurrence(event, event.startDate, event.endDate, resolve, feed, resolveEnd);
        if (overlaps(o)) out.push(o);
        continue;
      }

      const duration = event.duration;
      // A DTEND in another zone than DTSTART (a flight) keeps its real length; ical.js's
      // duration between two zones it does not know is a wall-clock difference.
      const crossZone = master.hasProperty("dtend") && tzidOf(master.getFirstProperty("dtend")) !== tzidOf(master.getFirstProperty("dtstart"));
      const spanMs = event.startDate.isDate ? 0 : resolveEnd(event.endDate) - resolve(event.startDate);
      // An occurrence whose wall-clock start is before this ends before the window opens.
      const keepFrom = windowStart - Math.max(0, spanMs, duration.toSeconds() * 1000) - 2 * DAY_MS;

      const key = seriesKey(root, master, timeZone);
      let cursor = cursors.get(key);
      if (!cursor || cursor.discardedBefore > keepFrom) {
        cursor = { expansion: event.iterator(), pending: [], discardedBefore: -Infinity, done: false };
      }
      keepCursor(key, cursor);
      while (cursor.pending.length > 0 && wallMs(cursor.pending[0]!) < keepFrom) cursor.pending.shift();
      let steps = 0;
      while (!cursor.done && (cursor.pending.length === 0 || wallMs(cursor.pending.at(-1)!) < windowEnd + DAY_MS)) {
        if (steps++ >= MAX_STEPS) {
          log?.(`${feed.calendar}: a repeating event needs more than ${MAX_STEPS} steps to reach this window and is left out for now`);
          break;
        }
        const next = cursor.expansion.next();
        if (!next) cursor.done = true;
        else if (wallMs(next) >= keepFrom) cursor.pending.push(next.clone());
      }
      cursor.discardedBefore = keepFrom;

      for (const next of cursor.pending) {
        if (next.isDate ? ymd(next.year, next.month, next.day) >= lastDateExclusive : resolve(next) >= windowEnd) break;
        const startKey = timeKey(next, resolve);
        if (replaced.has(startKey) || excluded.has(startKey) || excludedDays.has(ymd(next.year, next.month, next.day))) continue;
        const end = next.clone();
        end.addDuration(duration);
        const startMs = next.isDate ? 0 : resolve(next);
        const o = occurrence(event, next, end, resolve, feed, crossZone ? () => startMs + spanMs : resolve);
        if (overlaps(o)) out.push(o);
      }
    } catch {
      // One malformed event (an impossible RRULE, a broken date) must not cost the whole feed.
    }
  }
  return out;
}

function normalise(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Build the agenda from feed texts: the `dayCount` dashboard-local days starting with the
 * day that contains `start`. No network, no clock; the only state kept is where each
 * recurring series' expansion stands, which changes cost, not results. Throws if any feed is
 * not iCalendar. `log` hears of a series too long to expand in one call.
 *
 * The same event on two calendars (one invitation seen by two family members) is shown
 * once, from the first calendar in settings order: two occurrences are the same when they
 * share a UID and start, or when they have the same title, start and end.
 */
export function buildAgenda(
  feeds: FeedText[],
  timeZone: string,
  start: Date,
  dayCount: number,
  log?: (message: string) => void,
): AgendaData {
  const firstDate = dateInZone(start.getTime(), timeZone);
  const dates = Array.from({ length: dayCount }, (_, i) => addDays(firstDate, i));
  const afterLast = addDays(firstDate, dayCount);

  const seen = new Set<string>();
  const all: Occurrence[] = [];
  for (const feed of feeds) {
    for (const o of expandFeed(feed, timeZone, firstDate, afterLast, log)) {
      const when = o.allDay ? `${o.startDate}/${o.endDate}` : `${o.startMs}/${o.endMs}`;
      const startKey = o.allDay ? o.startDate : String(o.startMs);
      const keys = [`title:${normalise(o.title)}|${when}`];
      if (o.uid && !o.uid.startsWith("anonymous-")) keys.push(`uid:${o.uid}|${startKey}`);
      if (keys.some((k) => seen.has(k))) continue;
      keys.forEach((k) => seen.add(k));
      all.push(o);
    }
  }

  const days: AgendaDay[] = dates.map((date) => ({ date, events: [] }));
  for (const o of all) {
    let first: string;
    let last: string; // inclusive
    if (o.allDay) {
      first = o.startDate;
      last = addDays(o.endDate, -1);
    } else {
      first = dateInZone(o.startMs, timeZone);
      // An event ending exactly at midnight does not spill into the next day.
      last = o.endMs > o.startMs ? dateInZone(o.endMs - 1, timeZone) : first;
    }
    const span = daysBetween(first, last) + 1;
    for (const day of days) {
      if (day.date < first || day.date > last) continue;
      const event: AgendaEvent = {
        title: o.title,
        start: o.allDay ? o.startDate : new Date(o.startMs).toISOString(),
        end: o.allDay ? o.endDate : new Date(o.endMs).toISOString(),
        allDay: o.allDay,
        calendar: o.calendar,
        day: daysBetween(first, day.date) + 1,
        dayCount: span,
      };
      if (o.location) event.location = o.location;
      if (o.color) event.color = o.color;
      day.events.push(event);
    }
  }

  for (const day of days) {
    day.events.sort((a, b) => {
      if (a.allDay !== b.allDay) return a.allDay ? -1 : 1;
      if (a.start !== b.start) return a.allDay ? (a.start < b.start ? -1 : 1) : Date.parse(a.start) - Date.parse(b.start);
      return a.title.localeCompare(b.title);
    });
  }
  return { days, failedCalendars: [] };
}

// ---------------------------------------------------------------------------
// Provider

interface GoodCopy {
  ics: string;
  /** X-WR-CALNAME from the feed, used when settings give no name. */
  name?: string;
  fetchedAt: number;
}

/** Last good text of each feed, by address, so one failing feed falls back instead of vanishing. */
const lastGood = new Map<string, GoodCopy>();

/** Remove anything that looks like an address from a message before it is logged or shown. */
function scrub(message: string, url: string): string {
  return message.split(url).join("<feed>").replace(/\b(?:https?|webcals?):\/\/\S+/gi, "<address>");
}

function validate(ics: string): string | undefined {
  const root = new ICAL.Component(ICAL.parse(ics));
  if (root.name !== "vcalendar") throw new Error("response is not an iCalendar feed");
  const name = cleanText(root.getFirstPropertyValue("x-wr-calname"));
  return name || undefined;
}

export const provider: WidgetProvider<CalendarSettings, AgendaData> = {
  type: "calendar",
  ttlSeconds: 300,
  parseSettings,

  clientSettings(settings) {
    return { days: settings.days };
  },

  async load(settings, ctx: WidgetContext) {
    const results = await Promise.all(
      settings.calendars.map(async (source, i) => {
        const label = source.name ? `calendar ${i + 1} (${source.name})` : `calendar ${i + 1}`;
        try {
          const response = await ctx.fetch(source.url, { headers: { Accept: "text/calendar" }, timeoutMs: 20_000 });
          const ics = await response.text();
          const name = validate(ics);
          lastGood.set(source.url, { ics, name, fetchedAt: Date.now() });
          return { source, ok: true };
        } catch (err) {
          const message = scrub(err instanceof Error ? err.message : String(err), source.url);
          const copy = lastGood.get(source.url);
          const fallback = copy ? `; showing the copy from ${new Date(copy.fetchedAt).toISOString()}` : "; nothing loaded yet";
          ctx.log(`${label} failed: ${message}${fallback}`);
          return { source, ok: false };
        }
      }),
    );

    const anyFresh = results.some((r) => r.ok);
    const neverLoaded = results.filter((r) => !r.ok && !lastGood.has(r.source.url));
    if (!anyFresh && neverLoaded.length > 0) {
      throw new Error(`no calendar could be loaded (${neverLoaded.length} of ${results.length} never loaded)`);
    }

    const feeds: FeedText[] = [];
    const failedCalendars: string[] = [];
    results.forEach(({ source, ok }, i) => {
      const copy = lastGood.get(source.url);
      const calendar = source.name || copy?.name || `Calendar ${i + 1}`;
      if (!ok) failedCalendars.push(calendar);
      if (copy) feeds.push({ ics: copy.ics, calendar, color: source.color });
    });

    const agenda = buildAgenda(feeds, ctx.dashboard.timezone, new Date(), settings.days, ctx.log);
    agenda.failedCalendars = failedCalendars;
    return agenda;
  },
};
