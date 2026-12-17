// @ts-check
// Alerts: a red box above the weather with the active alerts scrolling right to
// left in a seamless loop. With no alerts it takes no space at all.
//
// The text is laid out as one "unit" (every alert plus a trailing gap) repeated
// enough times to cover the box twice over, and the whole track slides left by
// exactly one unit's width. Because the loop point is a whole unit, it is
// invisible, and because the speed is a fixed distance per second the duration
// is the unit's width divided by that speed, so long and short text scroll alike.
// `contain: inline-size` keeps the (very wide) track from widening the grid column
// the box shares with the weather widget.
// Only `transform` is animated, so the Raspberry Pi's GPU does the work.

import { html, OchreWidget } from "../core/widget.js";

/** Scroll speed, in rem per second (rem is a fixed fraction of the screen). */
const SPEED_REM_PER_SECOND = 5;

/**
 * @typedef {object} Alert
 * @property {string} id
 * @property {string} event
 * @property {string} headline
 * @property {string} severity
 * @property {string | null} ends ISO time
 * @property {string} area
 */

/**
 * The alerts that have not ended yet. An alert with no (or an unreadable) end time stays:
 * better a stale warning than a missing one.
 * @param {Alert[]} alerts
 * @param {number} nowMs
 */
export function activeAlerts(alerts, nowMs) {
  return alerts.filter((a) => {
    const end = a.ends ? Date.parse(a.ends) : NaN;
    return Number.isNaN(end) || end > nowMs;
  });
}

export default class AlertsWidget extends OchreWidget {
  static styles = `
    :host { display: block; contain: inline-size; background: var(--alert); font-size: 1.6rem; line-height: 1; }
    :host(:not([active])) { display: none; }
    .track { display: flex; width: max-content; padding: 0.7rem 0; white-space: nowrap; will-change: transform; animation: scroll var(--duration, 30s) linear infinite; }
    .unit { display: flex; flex: none; align-items: center; }
    .item { flex: none; }
    .event { font-weight: bold; }
    .sep { flex: none; width: 0.55rem; height: 0.55rem; margin: 0 2.2rem; border-radius: 50%; background: currentColor; }
    @keyframes scroll { to { transform: translateX(var(--shift, -50%)); } }
    @media (prefers-reduced-motion: reduce) { .track { animation: none; } }
  `;

  /** What is on screen, as text; a refresh with the same text leaves the animation alone. */
  #shown = "";
  /** @type {ResizeObserver | undefined} */
  #resize;
  /** @type {Alert[]} */
  #alerts = [];
  /** Repetitions of the unit currently in the track, and the unit width the loop was last set for. */
  #copies = 0;
  #unitWidth = 0;
  /** @type {number | undefined} */
  #timer;

  connected() {
    // The box has no size until it has alerts, so watch it for the moment it gets one (and for font loading).
    this.#resize = new ResizeObserver(() => this.#fit());
    this.#resize.observe(this);
    void document.fonts?.ready.then(() => this.#fit());
    // The server only drops ended alerts when it loads; between loads (or while the NWS is
    // unreachable and the last data is served) the clock decides.
    this.#timer = setInterval(() => this.#update(), 60_000);
  }

  disconnected() {
    clearInterval(this.#timer);
    this.#resize?.disconnect();
  }

  /** @param {{alerts: Alert[]}} _data */
  render(_data) {
    this.#update();
  }

  #update() {
    /** @type {{alerts?: Alert[]} | null} */
    const data = this.data;
    if (!data) return;
    const alerts = activeAlerts(data.alerts ?? [], Date.now());
    const key = JSON.stringify(alerts.map((a) => this.#text(a)));
    this.toggleAttribute("active", alerts.length > 0);
    if (key === this.#shown) return;
    this.#shown = key;
    this.#alerts = alerts;
    this.#copies = 0;
    this.#unitWidth = 0;
    if (alerts.length === 0) {
      this.setContent(html``);
      return;
    }
    this.#build(1);
    this.#fit();
  }

  /**
   * What one alert says: its name, and when it stops if the NWS says.
   * @param {Alert} alert
   * @returns {{event: string, until: string}}
   */
  #text(alert) {
    if (!alert.ends) return { event: alert.event, until: "" };
    const { locale, timezone } = this.dashboard;
    const end = new Date(alert.ends);
    const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, dateStyle: "short" });
    const clock = new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: "numeric", minute: "2-digit" }).format(end);
    const weekday =
      dayKey.format(end) === dayKey.format(new Date())
        ? ""
        : `${new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: "short" }).format(end)} `;
    return { event: alert.event, until: ` until ${weekday}${clock}` };
  }

  /**
   * Lay the track out with `copies` repetitions of the unit.
   * @param {number} copies
   */
  #build(copies) {
    const unit = html`<div class="unit">${this.#alerts.map((a) => {
      const { event, until } = this.#text(a);
      return html`<span class="item"><span class="event">${event}</span>${until}</span><span class="sep"></span>`;
    })}</div>`;
    this.setContent(html`<div class="track">${Array.from({ length: copies }, () => unit)}</div>`);
    this.#copies = copies;
  }

  /** Measure one unit, repeat it enough to cover the box, and set the loop distance and duration. */
  #fit() {
    if (this.#alerts.length === 0) return;
    const width = this.clientWidth;
    let unit = /** @type {HTMLElement | null} */ (this.root.querySelector(".unit"));
    if (!unit || width === 0) return;
    let unitWidth = unit.getBoundingClientRect().width;
    if (unitWidth === 0) return;
    // One unit more than the box is wide, so the slide never exposes an empty end.
    const copies = Math.max(2, Math.ceil(width / unitWidth) + 1);
    if (copies !== this.#copies) {
      this.#build(copies);
      unit = /** @type {HTMLElement} */ (this.root.querySelector(".unit"));
      unitWidth = unit.getBoundingClientRect().width;
    }
    if (unitWidth === this.#unitWidth) return;
    this.#unitWidth = unitWidth;
    const track = /** @type {HTMLElement} */ (this.root.querySelector(".track"));
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    track.style.setProperty("--shift", `${-unitWidth}px`);
    track.style.setProperty("--duration", `${unitWidth / (SPEED_REM_PER_SECOND * rem)}s`);
  }
}
