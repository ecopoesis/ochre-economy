// Weather: current conditions and a daily forecast from Open-Meteo (free, no key).
// The provider's WMO weather codes never leave this file; the browser gets a small
// condition vocabulary and a display label instead.

import type { WidgetContext, WidgetProvider } from "../types.ts";
import { asRecord, optNumber, optString, reqNumber, SettingsError } from "../types.ts";

export type Units = "imperial" | "metric";

export interface WeatherSettings {
  latitude: number;
  longitude: number;
  units: Units;
  days: number;
}

export const CONDITIONS = [
  "clear",
  "partly-cloudy",
  "cloudy",
  "fog",
  "drizzle",
  "rain",
  "sleet",
  "snow",
  "thunderstorm",
] as const;

export type Condition = (typeof CONDITIONS)[number];

export interface WeatherData {
  units: Units;
  temperatureUnit: "°F" | "°C";
  speedUnit: "mph" | "km/h";
  current: {
    temperature: number;
    condition: Condition;
    label: string;
    isDay: boolean;
    windSpeed: number;
    /** Degrees the wind blows from, 0 to 359. */
    windDirection: number;
    /** 8-point compass name of windDirection, e.g. "NE". */
    windCompass: string;
  };
  daily: Array<{
    /** Local calendar date, YYYY-MM-DD. */
    date: string;
    condition: Condition;
    label: string;
    high: number;
    low: number;
  }>;
}

/** WMO weather interpretation codes, as documented by Open-Meteo. */
const WMO: Record<number, [Condition, string]> = {
  0: ["clear", "Clear"],
  1: ["clear", "Mostly clear"],
  2: ["partly-cloudy", "Partly cloudy"],
  3: ["cloudy", "Cloudy"],
  45: ["fog", "Fog"],
  48: ["fog", "Freezing fog"],
  51: ["drizzle", "Light drizzle"],
  53: ["drizzle", "Drizzle"],
  55: ["drizzle", "Heavy drizzle"],
  56: ["sleet", "Freezing drizzle"],
  57: ["sleet", "Freezing drizzle"],
  61: ["rain", "Light rain"],
  63: ["rain", "Rain"],
  65: ["rain", "Heavy rain"],
  66: ["sleet", "Freezing rain"],
  67: ["sleet", "Freezing rain"],
  71: ["snow", "Light snow"],
  73: ["snow", "Snow"],
  75: ["snow", "Heavy snow"],
  77: ["snow", "Snow grains"],
  80: ["rain", "Light showers"],
  81: ["rain", "Showers"],
  82: ["rain", "Heavy showers"],
  85: ["snow", "Snow showers"],
  86: ["snow", "Heavy snow showers"],
  95: ["thunderstorm", "Thunderstorm"],
  96: ["thunderstorm", "Thunderstorm, hail"],
  99: ["thunderstorm", "Thunderstorm, hail"],
};

/** The nearest condition for a code the table does not list, by WMO range. */
function nearestCondition(code: number): [Condition, string] {
  if (code >= 50 && code < 60) return ["drizzle", "Drizzle"];
  if (code >= 60 && code < 70) return ["rain", "Rain"];
  if (code >= 70 && code < 80) return ["snow", "Snow"];
  if (code >= 80 && code <= 84) return ["rain", "Showers"];
  if (code >= 85 && code <= 86) return ["snow", "Snow showers"];
  if (code >= 95 && code <= 99) return ["thunderstorm", "Thunderstorm"];
  return ["cloudy", "Cloudy"];
}

/** Never throws: a code missing from the table maps by range and is reported through `onUnknown`. */
export function describeCode(code: number, onUnknown?: (code: number) => void): { condition: Condition; label: string } {
  const entry = WMO[code];
  if (entry) return { condition: entry[0], label: entry[1] };
  onUnknown?.(code);
  const [condition, label] = nearestCondition(code);
  return { condition, label };
}

export interface HourSample {
  code: number;
  /** Percent of sky covered, 0 to 100. */
  cloud: number;
  isDay: boolean;
}

/**
 * One condition for a whole day, the way a person would describe it.
 *  - A thunderstorm at any hour is the headline.
 *  - Rain, snow and the like count at any hour (overnight snow matters in the morning) once
 *    they last two hours; the kind that lasts longest wins, the heavier on a tie.
 *  - Fog is the headline only when it covers at least half the daylight.
 *  - Otherwise the sky during daylight decides: under 30% cloud is clear, under 70% partly
 *    cloudy, above that cloudy.
 * Returns undefined when there are no hours to judge by.
 */
export function summariseDay(hours: HourSample[], onUnknownCode?: (code: number) => void): { condition: Condition; label: string } | undefined {
  if (hours.length === 0) return undefined;
  const described = hours.map((h) => ({ ...h, ...describeCode(h.code, onUnknownCode) }));

  const storm = described.filter((h) => h.condition === "thunderstorm");
  if (storm.length > 0) return pick(storm);

  const wet = described.filter((h) => !["clear", "partly-cloudy", "cloudy", "fog", "thunderstorm"].includes(h.condition));
  if (wet.length >= 2) {
    const byKind = Map.groupBy(wet, (h) => h.condition);
    const longest = [...byKind.values()].sort((a, b) => b.length - a.length || Math.max(...b.map((h) => h.code)) - Math.max(...a.map((h) => h.code)))[0]!;
    return pick(longest);
  }

  const daylight = described.some((h) => h.isDay) ? described.filter((h) => h.isDay) : described;
  const fog = daylight.filter((h) => h.condition === "fog");
  if (fog.length * 2 >= daylight.length) return pick(fog);

  const cloud = daylight.reduce((sum, h) => sum + h.cloud, 0) / daylight.length;
  if (cloud < 30) return { condition: "clear", label: "Clear" };
  if (cloud < 70) return { condition: "partly-cloudy", label: "Partly cloudy" };
  return { condition: "cloudy", label: "Cloudy" };
}

/** The most frequent code among hours of one condition (the higher on a tie), described. */
function pick(hours: { code: number; condition: Condition; label: string }[]): { condition: Condition; label: string } {
  const counts = new Map<number, number>();
  for (const h of hours) counts.set(h.code, (counts.get(h.code) ?? 0) + 1);
  const code = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
  const chosen = hours.find((h) => h.code === code)!;
  return { condition: chosen.condition, label: chosen.label };
}

/** Group an Open-Meteo `hourly` block by local date. Hours with a missing value are skipped. */
function hoursByDate(hourly: unknown): Map<string, HourSample[]> {
  const out = new Map<string, HourSample[]>();
  if (!hourly || typeof hourly !== "object") return out;
  const h = hourly as Record<string, unknown>;
  const times = Array.isArray(h.time) ? h.time : [];
  const codes = Array.isArray(h.weather_code) ? h.weather_code : [];
  const clouds = Array.isArray(h.cloud_cover) ? h.cloud_cover : [];
  const isDay = Array.isArray(h.is_day) ? h.is_day : [];
  times.forEach((time: unknown, i) => {
    const code: unknown = codes[i];
    const cloud: unknown = clouds[i];
    if (typeof time !== "string" || !isNumber(code) || !isNumber(cloud)) return;
    const date = time.slice(0, 10);
    const list = out.get(date) ?? [];
    list.push({ code, cloud, isDay: isDay[i] === 1 });
    out.set(date, list);
  });
  return out;
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

export function compass(degrees: number): string {
  const d = ((degrees % 360) + 360) % 360;
  return COMPASS[Math.round(d / 45) % 8]!;
}

export function parseSettings(raw: unknown): WeatherSettings {
  const rec = asRecord(raw);
  const units = optString(rec, "units", "imperial");
  if (units !== "imperial" && units !== "metric") throw new SettingsError(`units must be "imperial" or "metric"`);
  const days = optNumber(rec, "days", 5, { min: 1, max: 7 });
  if (!Number.isInteger(days)) throw new SettingsError("days must be a whole number");
  return {
    latitude: reqNumber(rec, "latitude", { min: -90, max: 90 }),
    longitude: reqNumber(rec, "longitude", { min: -180, max: 180 }),
    units,
    days,
  };
}

export function forecastUrl(settings: WeatherSettings, timezone: string): string {
  const imperial = settings.units === "imperial";
  const params = new URLSearchParams({
    latitude: String(settings.latitude),
    longitude: String(settings.longitude),
    current: "temperature_2m,weather_code,is_day,wind_speed_10m,wind_direction_10m",
    daily: "weather_code,temperature_2m_max,temperature_2m_min",
    // The daily weather_code is the worst single hour of the 24, night included, so a day
    // of sunshine after an overcast 3 a.m. comes back "overcast". Days are summarised from
    // these hours instead (see summariseDay).
    hourly: "weather_code,cloud_cover,is_day",
    temperature_unit: imperial ? "fahrenheit" : "celsius",
    wind_speed_unit: imperial ? "mph" : "kmh",
    timezone,
    // One more than is shown, so the row stays full once today's date has rolled past the first entry.
    forecast_days: String(settings.days + 1),
  });
  return `https://api.open-meteo.com/v1/forecast?${params}`;
}

function num(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`weather service response has no ${what}`);
  return value;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Math.round, but never -0 (which would print as "-0"). */
function round(value: number): number {
  return Math.round(value) || 0;
}

function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`weather service response has no ${what}`);
  return value;
}

/**
 * Shape an Open-Meteo forecast response into WeatherData, keeping up to `settings.days` days.
 * Throws if the response is structurally wrong or the current conditions are unusable; a forecast
 * day with a missing value is dropped instead. `onUnknownCode` hears about codes not in the table.
 */
export function normalise(
  raw: unknown,
  settings: Pick<WeatherSettings, "units" | "days">,
  onUnknownCode?: (code: number) => void,
): WeatherData {
  const body = asRecord(raw, "weather response");
  const cur = asRecord(body.current, "weather response current");
  const daily = asRecord(body.daily, "weather response daily");

  const now = describeCode(num(cur.weather_code, "current weather_code"), onUnknownCode);
  const windDirection = ((round(num(cur.wind_direction_10m, "wind direction")) % 360) + 360) % 360;

  const dates = list(daily.time, "daily time");
  const codes = list(daily.weather_code, "daily weather_code");
  const highs = list(daily.temperature_2m_max, "daily highs");
  const lows = list(daily.temperature_2m_min, "daily lows");

  const hours = hoursByDate(body.hourly);
  const days: WeatherData["daily"] = [];
  for (let i = 0; i < dates.length && days.length < settings.days; i++) {
    const date = dates[i];
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("weather service response has a bad daily date");
    // Open-Meteo can return null for the last day; show the days that are complete.
    const code = codes[i];
    const high = highs[i];
    const low = lows[i];
    if (!isNumber(code) || !isNumber(high) || !isNumber(low)) continue;
    // Judge the day by its hours; the daily code stands in only when the service sent none.
    const summary = summariseDay(hours.get(date) ?? [], onUnknownCode) ?? describeCode(code, onUnknownCode);
    days.push({ date, ...summary, high: round(high), low: round(low) });
  }
  if (days.length === 0) throw new Error("weather service response has no daily forecast");

  const imperial = settings.units === "imperial";
  return {
    units: settings.units,
    temperatureUnit: imperial ? "°F" : "°C",
    speedUnit: imperial ? "mph" : "km/h",
    current: {
      temperature: round(num(cur.temperature_2m, "current temperature")),
      ...now,
      isDay: num(cur.is_day, "is_day") === 1,
      windSpeed: round(num(cur.wind_speed_10m, "wind speed")),
      windDirection,
      windCompass: compass(windDirection),
    },
    daily: days,
  };
}

/** Unknown codes already logged, so a code that stays in the forecast is reported once. */
const reportedCodes = new Set<number>();

export const provider: WidgetProvider<WeatherSettings, WeatherData> = {
  type: "weather",
  ttlSeconds: 600,
  parseSettings,
  clientSettings: (settings) => ({ units: settings.units, days: settings.days }),
  async load(settings: WeatherSettings, ctx: WidgetContext): Promise<WeatherData> {
    const response = await ctx.fetch(forecastUrl(settings, ctx.dashboard.timezone));
    // The response carries one day more than is displayed (see forecastUrl).
    return normalise(await response.json(), { ...settings, days: settings.days + 1 }, (code) => {
      if (reportedCodes.has(code)) return;
      reportedCodes.add(code);
      ctx.log(`weather: unknown condition code ${code}, showing the nearest condition`);
    });
  },
};
