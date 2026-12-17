// @ts-check
// Weather: current conditions and a short daily forecast. Data comes from
// src/widgets/weather.ts; settings the browser sees: units.

import { dateInZone, html, OchreWidget } from "../core/widget.js";
import { weatherIcon, windIcon } from "./weather-icons.js";

/**
 * @typedef {object} WeatherData
 * @property {string} temperatureUnit
 * @property {string} speedUnit
 * @property {{temperature: number, condition: string, label: string, isDay: boolean, windSpeed: number, windCompass: string}} current
 * @property {Array<{date: string, condition: string, label: string, high: number, low: number}>} daily
 */

/** Readings older than this stop passing as current. */
const OLD_READING_MS = 2 * 60 * 60 * 1000;

/**
 * Whether data fetched at `fetchedAt` is too old to call current. An unreadable time is not old.
 * @param {string | undefined} fetchedAt ISO time
 * @param {number} nowMs
 */
export function isOldReading(fetchedAt, nowMs) {
  const at = fetchedAt ? Date.parse(fetchedAt) : NaN;
  return nowMs - at > OLD_READING_MS;
}

/**
 * The forecast days still to show: today onward, at most `count` of them (all when unknown).
 * @template {{date: string}} T
 * @param {T[]} daily
 * @param {string} today YYYY-MM-DD in the dashboard's zone
 * @param {number | undefined} count
 */
export function upcomingDays(daily, today, count) {
  const days = daily.filter((d) => d.date >= today);
  return typeof count === "number" && count > 0 ? days.slice(0, count) : days;
}

export default class WeatherWidget extends OchreWidget {
  static styles = `
    :host { display: flex; flex-direction: column; align-items: stretch; padding: 1rem 1.2rem 1.1rem; }
    .icon { display: block; width: 100%; height: 100%; }
    .now.old .headline, .now.old .wind, .now.old .label { opacity: 0.45; }
    .asof { margin-top: 0.3rem; font-size: 0.85rem; color: var(--text-faint); }
    .now { display: flex; flex-direction: column; align-items: flex-end; }
    .headline { display: flex; align-items: center; gap: 0.9rem; }
    .temp { font-size: 4.6rem; line-height: 1; white-space: nowrap; }
    .deg { font-size: 0.5em; vertical-align: top; position: relative; top: 0.12em; margin-left: 0.04em; }
    .headline .icon { width: 4.4rem; height: 4.4rem; }
    .wind { display: flex; align-items: center; gap: 0.35rem; margin-top: 0.3rem; font-size: 0.85rem; color: var(--text-dim); }
    .wind .icon { width: 1.1rem; height: 1.1rem; }
    .label { margin-top: 0.5rem; font-size: 1.05rem; color: var(--text-dim); }
    .days { display: flex; justify-content: space-between; gap: 0.4rem; margin-top: 1rem; }
    .day { display: flex; flex-direction: column; align-items: center; flex: 1; min-width: 4rem; font-size: 1rem; }
    .day .name { color: var(--text-dim); white-space: nowrap; }
    .day .icon { width: 2.5rem; height: 2.5rem; margin: 0.35rem 0; }
    .day .range { font-size: 0.9rem; white-space: nowrap; }
    .day .low { margin-left: 0.5rem; color: var(--text-faint); }
  `;

  /** @type {number | undefined} */
  #timer;
  /** When the data on screen was fetched, and what the last draw was based on, so a tick redraws only on change. */
  #fetchedAt = "";
  #shown = "";

  connected() {
    this.#tick();
  }

  disconnected() {
    clearTimeout(this.#timer);
  }

  /**
   * @param {WeatherData} data
   * @param {{fetchedAt?: string}} [envelope]
   */
  render(data, envelope) {
    this.#fetchedAt = envelope?.fetchedAt ?? this.#fetchedAt;
    this.#draw(true);
  }

  /** Once a minute, redraw if the local date rolled over or the reading just became old. */
  #tick() {
    this.#draw(false);
    this.#timer = setTimeout(() => this.#tick(), 60_000 - (Date.now() % 60_000) + 50);
  }

  /** @param {boolean} force */
  #draw(force) {
    /** @type {WeatherData | null} */
    const data = this.data;
    if (!data) return;
    const { locale, timezone } = this.dashboard;
    const nowMs = Date.now();
    const today = dateInZone(timezone, new Date(nowMs));
    const old = isOldReading(this.#fetchedAt, nowMs);
    const key = `${today}|${old}`;
    if (!force && key === this.#shown) return;
    this.#shown = key;
    // The data can outlive midnight; never show days that are over.
    const days = upcomingDays(data.daily, today, this.settings.days);
    const now = data.current;
    const asOf = old
      ? new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(this.#fetchedAt))
      : "";
    this.setContent(html`
      <div class="now ${old ? "old" : ""}">
        <div class="headline">
          <div class="temp">${now.temperature}<span class="deg">°</span></div>
          ${weatherIcon(now.condition, now.isDay)}
        </div>
        <div class="wind">${now.windSpeed} ${data.speedUnit} ${now.windCompass} ${windIcon()}</div>
        <div class="label">${now.label}</div>
        ${old ? html`<div class="asof">As of ${asOf}</div>` : null}
      </div>
      <div class="days">
        ${days.map(
          (d) => html`
            <div class="day">
              <span class="name">${dayName(d.date, today, locale)}</span>
              ${weatherIcon(d.condition)}
              <span class="range">${d.high}<span class="low">${d.low}</span></span>
            </div>
          `,
        )}
      </div>
    `);
  }
}

/**
 * "Today" for the current local day, otherwise the short weekday, in the dashboard's locale.
 * Dates are plain calendar dates, so format them at noon UTC to dodge any zone shift.
 * @param {string} date YYYY-MM-DD
 * @param {string} today YYYY-MM-DD in the dashboard's zone
 * @param {string} locale
 */
function dayName(date, today, locale) {
  if (date === today) {
    const word = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "day");
    return word.charAt(0).toLocaleUpperCase(locale) + word.slice(1);
  }
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`));
}
