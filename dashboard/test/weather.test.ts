import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import type { WidgetContext } from "../src/types.ts";
import { SettingsError } from "../src/types.ts";
import { CONDITIONS, compass, describeCode, forecastUrl, normalise, parseSettings, provider, summariseDay } from "../src/widgets/weather.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/weather/open-meteo-imperial.json", import.meta.url), "utf8"));

test("settings: defaults and coercion", () => {
  assert.deepEqual(parseSettings({ latitude: "42.36", longitude: -71.06 }), {
    latitude: 42.36,
    longitude: -71.06,
    units: "imperial",
    days: 5,
  });
  assert.equal(parseSettings({ latitude: 1, longitude: 2, units: "metric", days: "7" }).days, 7);
});

test("settings: an unset environment variable reads as a missing value", () => {
  assert.throws(() => parseSettings({ latitude: "", longitude: "-71" }), { message: "latitude is required" });
  assert.throws(() => parseSettings({ latitude: 42 }), { message: "longitude is required" });
  assert.throws(() => parseSettings(undefined), SettingsError);
});

test("settings: range and type checks", () => {
  assert.throws(() => parseSettings({ latitude: 91, longitude: 0 }), /latitude must be at most 90/);
  assert.throws(() => parseSettings({ latitude: 0, longitude: -181 }), /longitude must be at least -180/);
  assert.throws(() => parseSettings({ latitude: "north", longitude: 0 }), /latitude must be a number/);
  assert.throws(() => parseSettings({ latitude: 0, longitude: 0, units: "kelvin" }), /units must be/);
  assert.throws(() => parseSettings({ latitude: 0, longitude: 0, days: 0 }), /days must be at least 1/);
  assert.throws(() => parseSettings({ latitude: 0, longitude: 0, days: 8 }), /days must be at most 7/);
  assert.throws(() => parseSettings({ latitude: 0, longitude: 0, days: 2.5 }), /whole number/);
});

test("condition mapping: every documented WMO code lands in the vocabulary with a label", () => {
  const codes = [0, 1, 2, 3, 45, 48, 51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 71, 73, 75, 77, 80, 81, 82, 85, 86, 95, 96, 99];
  for (const code of codes) {
    const { condition, label } = describeCode(code);
    assert.ok((CONDITIONS as readonly string[]).includes(condition), `code ${code}`);
    assert.ok(label.length > 0);
  }
  assert.deepEqual(describeCode(0), { condition: "clear", label: "Clear" });
  assert.deepEqual(describeCode(3), { condition: "cloudy", label: "Cloudy" });
  assert.equal(describeCode(66).condition, "sleet");
  assert.equal(describeCode(81).condition, "rain");
  assert.equal(describeCode(86).condition, "snow");
  assert.equal(describeCode(99).condition, "thunderstorm");
});

test("condition mapping: an unknown code maps by range, never throws, and is reported", () => {
  const seen: number[] = [];
  const at = (code: number) => describeCode(code, (c) => seen.push(c));
  assert.deepEqual(at(52), { condition: "drizzle", label: "Drizzle" });
  assert.equal(at(64).condition, "rain");
  assert.equal(at(79).condition, "snow");
  assert.equal(at(83).condition, "rain");
  assert.equal(at(84).condition, "rain");
  assert.equal(at(87).condition, "cloudy"); // outside every range
  assert.equal(at(97).condition, "thunderstorm");
  assert.equal(at(4).condition, "cloudy");
  assert.equal(at(1234).condition, "cloudy");
  assert.deepEqual(seen, [52, 64, 79, 83, 84, 87, 97, 4, 1234]);
  seen.length = 0;
  describeCode(63, (c) => seen.push(c));
  assert.deepEqual(seen, []);
});

test("condition mapping: the vocabulary is fully used", () => {
  const used = new Set([0, 2, 3, 45, 51, 61, 66, 71, 95].map((c) => describeCode(c).condition));
  assert.deepEqual([...used].sort(), [...CONDITIONS].sort());
});

test("compass: eight points, wrapping at north", () => {
  assert.equal(compass(0), "N");
  assert.equal(compass(44), "NE");
  assert.equal(compass(318), "NW");
  assert.equal(compass(337), "NW");
  assert.equal(compass(338), "N");
  assert.equal(compass(359), "N");
  assert.equal(compass(180), "S");
  assert.equal(compass(-90), "W");
});

test("forecastUrl: units and timezone reach the query", () => {
  const imperial = new URL(forecastUrl({ latitude: 42.36, longitude: -71.06, units: "imperial", days: 5 }, "America/New_York"));
  assert.equal(imperial.origin + imperial.pathname, "https://api.open-meteo.com/v1/forecast");
  assert.equal(imperial.searchParams.get("temperature_unit"), "fahrenheit");
  assert.equal(imperial.searchParams.get("wind_speed_unit"), "mph");
  assert.equal(imperial.searchParams.get("timezone"), "America/New_York");
  assert.equal(imperial.searchParams.get("forecast_days"), "6"); // one more than shown
  const metric = new URL(forecastUrl({ latitude: 1, longitude: 2, units: "metric", days: 3 }, "UTC"));
  assert.equal(metric.searchParams.get("temperature_unit"), "celsius");
  assert.equal(metric.searchParams.get("wind_speed_unit"), "kmh");
});

test("normalise: captured Open-Meteo response", () => {
  const data = normalise(fixture, { units: "imperial", days: 5 });
  assert.equal(data.units, "imperial");
  assert.equal(data.temperatureUnit, "°F");
  assert.equal(data.speedUnit, "mph");
  assert.equal(data.daily.length, 5);
  assert.equal(data.current.temperature, Math.round(fixture.current.temperature_2m));
  assert.equal(data.current.isDay, fixture.current.is_day === 1);
  assert.equal(data.current.windCompass, compass(fixture.current.wind_direction_10m));
  assert.equal(data.daily[0]?.date, fixture.daily.time[0]);
  assert.equal(data.daily[0]?.high, Math.round(fixture.daily.temperature_2m_max[0]));
  assert.equal(data.daily[0]?.low, Math.round(fixture.daily.temperature_2m_min[0]));
  assert.doesNotMatch(JSON.stringify(data), /weather_code|wmo/i);
  assert.equal(normalise(fixture, { units: "imperial", days: 7 }).daily.length, 7);
});

test("normalise: values from a hand-written response", () => {
  const raw = {
    current: { temperature_2m: -0.4, weather_code: 73, is_day: 0, wind_speed_10m: 12.6, wind_direction_10m: 359.6 },
    daily: {
      time: ["2026-12-17", "2026-12-18"],
      weather_code: [71, 2],
      temperature_2m_max: [-1.2, 4.5],
      temperature_2m_min: [-6.7, 0.4],
    },
  };
  const data = normalise(raw, { units: "metric", days: 2 });
  assert.equal(data.temperatureUnit, "°C");
  assert.equal(data.speedUnit, "km/h");
  assert.deepEqual(data.current, {
    temperature: 0,
    condition: "snow",
    label: "Snow",
    isDay: false,
    windSpeed: 13,
    windDirection: 0,
    windCompass: "N",
  });
  assert.deepEqual(data.daily, [
    { date: "2026-12-17", condition: "snow", label: "Light snow", high: -1, low: -7 },
    { date: "2026-12-18", condition: "partly-cloudy", label: "Partly cloudy", high: 5, low: 0 },
  ]);
});

test("normalise: malformed responses fail readably", () => {
  assert.throws(() => normalise({}, { units: "imperial", days: 5 }), /no current weather_code/);
  assert.throws(() => normalise({ error: true, reason: "x" }, { units: "imperial", days: 5 }), /weather service response/);
  const noDaily = { ...fixture, daily: { ...fixture.daily, time: [] } };
  assert.throws(() => normalise(noDaily, { units: "imperial", days: 5 }), /no daily forecast/);
  const badDate = { ...fixture, daily: { ...fixture.daily, time: ["soon", ...fixture.daily.time.slice(1)] } };
  assert.throws(() => normalise(badDate, { units: "imperial", days: 5 }), /bad daily date/);
  assert.throws(() => normalise({ ...fixture, daily: { ...fixture.daily, weather_code: "x" } }, { units: "imperial", days: 5 }), /no daily weather_code/);
});

test("normalise: an unknown code anywhere still loads, and is reported", () => {
  const seen: number[] = [];
  const raw = {
    ...fixture,
    current: { ...fixture.current, weather_code: 1234 },
    daily: { ...fixture.daily, weather_code: [3, 62, 3, 3, 3, 3, 3] },
  };
  const data = normalise(raw, { units: "imperial", days: 5 }, (c) => seen.push(c));
  assert.equal(data.current.condition, "cloudy");
  assert.equal(data.daily[1]?.condition, "rain");
  assert.deepEqual(seen, [1234, 62]);
});

test("normalise: a day with a missing value is dropped, the rest stay", () => {
  const daily = { ...fixture.daily };
  daily.temperature_2m_max = [...daily.temperature_2m_max];
  daily.temperature_2m_max[6] = null;
  daily.weather_code = [...daily.weather_code];
  daily.weather_code[1] = null;
  const data = normalise({ ...fixture, daily }, { units: "imperial", days: 7 });
  assert.deepEqual(
    data.daily.map((d) => d.date),
    ["2026-12-17", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"],
  );
  // A shorter array than the dates counts as missing too, and later days fill the row.
  const short = { ...fixture, daily: { ...fixture.daily, temperature_2m_min: fixture.daily.temperature_2m_min.slice(0, 3) } };
  assert.equal(normalise(short, { units: "imperial", days: 5 }).daily.length, 3);
  const nulls = { ...fixture, daily: { ...fixture.daily, temperature_2m_min: fixture.daily.temperature_2m_min.map(() => null) } };
  assert.throws(() => normalise(nulls, { units: "imperial", days: 5 }), /no daily forecast/);
});

test("normalise: unusable current conditions still fail", () => {
  const raw = { ...fixture, current: { ...fixture.current, temperature_2m: null } };
  assert.throws(() => normalise(raw, { units: "imperial", days: 5 }), /no current temperature/);
});

test("provider: asks for the dashboard timezone and exposes units only", async () => {
  let requested = "";
  const logs: string[] = [];
  const ctx = {
    dashboard: { name: "t", timezone: "Europe/Paris", locale: "fr-FR" },
    log: (message: string) => logs.push(message),
    fetch: async (url: string) => {
      requested = url;
      return new Response(JSON.stringify(fixture));
    },
  } as unknown as WidgetContext;
  const settings = provider.parseSettings({ latitude: 42.36, longitude: -71.06, days: 3 });
  const data = await provider.load!(settings, ctx);
  assert.equal(new URL(requested).searchParams.get("timezone"), "Europe/Paris");
  assert.equal(data.daily.length, 4); // 3 shown plus the spare for after midnight
  assert.deepEqual(provider.clientSettings!(settings), { units: "imperial", days: 3 });
  assert.equal(provider.ttlSeconds, 600);
});

test("provider: an unknown code is logged once per code across loads", async () => {
  const logs: string[] = [];
  const odd = { ...fixture, current: { ...fixture.current, weather_code: 88 } };
  const ctx = {
    dashboard: { name: "t", timezone: "UTC", locale: "en-US" },
    log: (message: string) => logs.push(message),
    fetch: async () => new Response(JSON.stringify(odd)),
  } as unknown as WidgetContext;
  const settings = provider.parseSettings({ latitude: 1, longitude: 2 });
  assert.equal((await provider.load!(settings, ctx)).current.condition, "cloudy");
  await provider.load!(settings, ctx);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /88/);
});

// The browser modules are plain ES modules that touch DOM globals at load; stub just enough to import them.
async function browserModule(name: string): Promise<any> {
  const g = globalThis as any;
  g.HTMLElement ??= class {};
  g.CSSStyleSheet ??= class {
    replaceSync() {}
  };
  return import(new URL(`../web/widgets/${name}.js`, import.meta.url).href);
}

test("browser: a reading is old after two hours, an unreadable time is not", async () => {
  const { isOldReading } = await browserModule("weather");
  const now = Date.parse("2026-12-17T12:00:00Z");
  assert.equal(isOldReading("2026-12-17T10:00:01Z", now), false);
  assert.equal(isOldReading("2026-12-17T09:59:59Z", now), true);
  assert.equal(isOldReading(undefined, now), false);
  assert.equal(isOldReading("garbage", now), false);
});

test("browser: past days drop out and the row stays as long as the spare day allows", async () => {
  const { upcomingDays } = await browserModule("weather");
  const daily = ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"].map((date) => ({ date }));
  assert.deepEqual(upcomingDays(daily, "2026-12-17", 3).map((d: any) => d.date), ["2026-12-17", "2026-12-18", "2026-12-19"]);
  assert.deepEqual(upcomingDays(daily, "2026-12-18", 3).map((d: any) => d.date), ["2026-12-18", "2026-12-19", "2026-12-20"]);
  assert.equal(upcomingDays(daily, "2026-12-18", undefined).length, 3);
});

describe("summariseDay", () => {
  type Hour = { code: number; cloud: number; isDay: boolean };
  /** 24 hours: night 0-6 and 17-23, daylight 7-16. */
  const day = (at: (hour: number) => Partial<Hour>): Hour[] =>
    Array.from({ length: 24 }, (_, hour) => ({ code: 0, cloud: 0, isDay: hour >= 7 && hour < 17, ...at(hour) }));

  test("an overcast hour at night does not make a sunny day cloudy", () => {
    const hours = day((h) => (h === 3 ? { code: 3, cloud: 100 } : {}));
    assert.deepEqual(summariseDay(hours), { condition: "clear", label: "Clear" });
  });

  test("the sky is judged over daylight hours", () => {
    assert.equal(summariseDay(day((h) => ({ code: 2, cloud: h >= 7 && h < 17 ? 50 : 100 })))?.condition, "partly-cloudy");
    assert.equal(summariseDay(day((h) => ({ code: 3, cloud: h >= 7 && h < 17 ? 90 : 0 })))?.condition, "cloudy");
    assert.equal(summariseDay(day(() => ({ code: 1, cloud: 29 })))?.condition, "clear");
    assert.equal(summariseDay(day(() => ({ code: 2, cloud: 30 })))?.condition, "partly-cloudy");
    assert.equal(summariseDay(day(() => ({ code: 3, cloud: 70 })))?.condition, "cloudy");
  });

  test("snow overnight is the headline even when the day is clear", () => {
    const hours = day((h) => (h < 4 ? { code: 73, cloud: 100 } : {}));
    assert.deepEqual(summariseDay(hours), { condition: "snow", label: "Snow" });
  });

  test("a single stray hour of drizzle is not", () => {
    assert.equal(summariseDay(day((h) => (h === 12 ? { code: 51, cloud: 60 } : {})))?.condition, "clear");
  });

  test("the precipitation that lasts longest wins, the heavier on a tie", () => {
    const mostlyRain = day((h) => (h < 6 ? { code: 61 } : h < 8 ? { code: 71 } : {}));
    assert.deepEqual(summariseDay(mostlyRain), { condition: "rain", label: "Light rain" });
    const tie = day((h) => (h < 2 ? { code: 61 } : h < 4 ? { code: 71 } : {}));
    assert.equal(summariseDay(tie)?.condition, "snow");
  });

  test("a thunderstorm at any hour is the headline", () => {
    const hours = day((h) => (h === 22 ? { code: 95 } : h < 10 ? { code: 63 } : {}));
    assert.deepEqual(summariseDay(hours), { condition: "thunderstorm", label: "Thunderstorm" });
  });

  test("fog counts only when it covers half the daylight", () => {
    assert.equal(summariseDay(day((h) => (h >= 7 && h < 12 ? { code: 45, cloud: 100 } : {})))?.condition, "fog");
    assert.equal(summariseDay(day((h) => (h >= 7 && h < 9 ? { code: 45, cloud: 100 } : {})))?.condition, "clear");
  });

  test("with no daylight at all (polar night) every hour counts; with no hours there is no summary", () => {
    assert.equal(summariseDay(day(() => ({ isDay: false, code: 3, cloud: 95 })))?.condition, "cloudy");
    assert.equal(summariseDay([]), undefined);
  });

  test("normalise uses the hours when present and the daily code when not", () => {
    const hourly = {
      time: Array.from({ length: 24 }, (_, h) => `2026-12-18T${String(h).padStart(2, "0")}:00`),
      weather_code: Array.from({ length: 24 }, (_, h) => (h === 2 ? 3 : 0)),
      cloud_cover: Array.from({ length: 24 }, (_, h) => (h === 2 ? 100 : 1)),
      is_day: Array.from({ length: 24 }, (_, h) => (h >= 7 && h < 17 ? 1 : 0)),
    };
    const raw = {
      current: { temperature_2m: 33, weather_code: 0, is_day: 0, wind_speed_10m: 2, wind_direction_10m: 315 },
      daily: { time: ["2026-12-18", "2026-12-19"], weather_code: [3, 3], temperature_2m_max: [42, 40], temperature_2m_min: [32, 31] },
      hourly,
    };
    const data = normalise(raw, { units: "imperial", days: 2 });
    assert.deepEqual(data.daily.map((d) => d.condition), ["clear", "cloudy"]);
  });
});
