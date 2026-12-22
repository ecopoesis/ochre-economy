// @ts-check
// Alerts: a translucent red box showing one active alert at a time: its name large and
// fixed at the top, and under it what the National Weather Service says (what, where,
// when, impacts, what to do). With no alerts it takes no space at all.
//
// The box shows each alert's name and the first few lines of its text (`lines`, four by
// default; never taller than `maxHeight`). The rest waits below: the text rests for a
// moment, slide up until their end is in view, rest again, and then the box fades to the
// next alert (or back to the top when there is only one). The name never scrolls, so a
// glance always says which alert this is.
// Every alert is laid out in the same grid cell and only one is opaque, so the box is as
// tall as the tallest alert and the rest of the screen does not move when they change.
// Only `transform` and `opacity` are animated, so the Raspberry Pi's GPU does the work.

import { html, OchreWidget } from "../core/widget.js";

/** Scroll speed, in rem per second (rem is a fixed fraction of the screen): about a line every three seconds. */
const SPEED_REM_PER_SECOND = 0.6;
/** Rest at the top and at the bottom of text that scrolls. */
const HOLD_MS = 5_000;
/** How long an alert that fits without scrolling stays up when others are waiting. */
const DWELL_MS = 20_000;
/** Must match the opacity transition below. */
const FADE_MS = 600;

/**
 * @typedef {object} Section
 * @property {string} label "What", "Where", ...; empty for plain text
 * @property {string} text paragraphs, one per line
 *
 * @typedef {object} Alert
 * @property {string} id
 * @property {string} event
 * @property {string} headline
 * @property {string} severity
 * @property {string | null} ends ISO time
 * @property {string} area
 * @property {Section[]} [sections]
 * @property {string} [instruction]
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
    :host { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); background: var(--alert); max-height: var(--max-height, 20rem); font-size: 1.25rem; line-height: 1.4; }
    :host(:not([active])) { display: none; }
    .alert { grid-area: 1 / 1; display: flex; flex-direction: column; min-height: 0; padding: 0.9rem 1.4rem 1rem; opacity: 0; transition: opacity 0.6s; }
    .alert.on { opacity: 1; }
    .title { flex: none; display: flex; align-items: baseline; gap: 1.2rem; padding-bottom: 0.6rem; line-height: 1.15; }
    .event { margin: 0; font-size: 2.3rem; font-weight: bold; }
    .until { flex: 1; font-size: 1.25rem; color: var(--text-dim); }
    .count { font-size: 1rem; color: var(--text-dim); }
    .body { flex: 1; min-height: 0; overflow: hidden; }
    .track { will-change: transform; }
    .area { margin: 0 0 0.6rem; color: var(--text-dim); }
    .parts { display: grid; grid-template-columns: min-content 1fr; gap: 0.55rem 1.2rem; }
    .label { margin: 0; padding-top: 0.28em; font-size: 0.78em; letter-spacing: 0.08em; text-transform: uppercase; line-height: 1.3; color: var(--text-dim); }
    .text { margin: 0; min-width: 0; white-space: pre-line; overflow-wrap: break-word; }
    .text.wide { grid-column: 1 / -1; }
  `;

  /** What is on screen, as text; a refresh with the same text leaves the animation alone. */
  #shown = "";
  /** @type {ResizeObserver | undefined} */
  #resize;
  /** Watches the text itself: it rewraps when the font arrives, which does not change the box's own size. */
  /** @type {ResizeObserver | undefined} */
  #rewrap;
  /** @type {Alert[]} */
  #alerts = [];
  /** Index of the alert on show, and the box size its scrolling was worked out for. */
  #current = 0;
  #size = "";
  /** @type {number | undefined} */
  #clock;
  /** The step waiting to happen: a rest that ends, or a fade that finishes. */
  /** @type {number | undefined} */
  #pending;
  /** @type {Animation | undefined} */
  #animation;

  connected() {
    const max = Number(this.settings.maxHeight);
    if (Number.isFinite(max) && max > 0) this.style.setProperty("--max-height", `${max}rem`);
    // The box has no size until it has alerts, and its text rewraps when its width changes or the font loads.
    this.#resize = new ResizeObserver(() => this.#fit());
    this.#resize.observe(this);
    this.#rewrap = new ResizeObserver(() => this.#fit(true));
    void document.fonts?.ready.then(() => this.#fit(true));
    // The server only drops ended alerts when it loads; between loads (or while the NWS is
    // unreachable and the last data is served) the clock decides.
    this.#clock = setInterval(() => this.#update(), 60_000);
  }

  disconnected() {
    clearInterval(this.#clock);
    this.#stop();
    this.#resize?.disconnect();
    this.#rewrap?.disconnect();
  }

  /** @param {{alerts: Alert[]}} _data */
  render(_data) {
    this.#update();
  }

  #stop() {
    clearTimeout(this.#pending);
    this.#pending = undefined;
    this.#animation?.cancel();
    this.#animation = undefined;
  }

  #update() {
    /** @type {{alerts?: Alert[]} | null} */
    const data = this.data;
    if (!data) return;
    const alerts = activeAlerts(data.alerts ?? [], Date.now());
    const key = JSON.stringify(alerts.map((a) => [a.event, this.#until(a), a.area, a.sections, a.instruction]));
    this.toggleAttribute("active", alerts.length > 0);
    if (key === this.#shown) return;
    this.#shown = key;
    this.#alerts = alerts;
    this.#stop();
    this.#current = 0;
    this.setContent(html`${alerts.map((a, i) => this.#alert(a, i))}`);
    this.#rewrap?.disconnect();
    for (const track of this.root.querySelectorAll(".track")) this.#rewrap?.observe(track);
    this.#fit(true);
  }

  /**
   * When the alert stops, if the NWS says: "until 7:00 PM", or "until Fri 7:00 AM" on another day.
   * @param {Alert} alert
   */
  #until(alert) {
    if (!alert.ends) return "";
    const { locale, timezone } = this.dashboard;
    const end = new Date(alert.ends);
    const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, dateStyle: "short" });
    const clock = new Intl.DateTimeFormat(locale, { timeZone: timezone, hour: "numeric", minute: "2-digit" }).format(end);
    const weekday =
      dayKey.format(end) === dayKey.format(new Date())
        ? ""
        : `${new Intl.DateTimeFormat(locale, { timeZone: timezone, weekday: "short" }).format(end)} `;
    return `until ${weekday}${clock}`;
  }

  /**
   * @param {Alert} alert
   * @param {number} index
   */
  #alert(alert, index) {
    const sections = [...(alert.sections ?? [])];
    if (alert.instruction) sections.push({ label: "", text: alert.instruction });
    // The NWS's own "Where" is clearer than its list of zone names; show that list only without one.
    const hasWhere = sections.some((s) => s.label.toLowerCase() === "where");
    const total = this.#alerts.length;
    return html`<section class="alert">
      <div class="title">
        <h2 class="event">${alert.event}</h2>
        <span class="until">${this.#until(alert)}</span>
        ${total > 1 && html`<span class="count">${index + 1} of ${total}</span>`}
      </div>
      <div class="body">
        <div class="track">
          ${!hasWhere && alert.area && html`<p class="area">${alert.area}</p>`}
          <div class="parts">
            ${sections.map((s) =>
              s.label
                ? html`<p class="label">${s.label}</p>
                    <p class="text">${s.text}</p>`
                : html`<p class="text wide">${s.text}</p>`,
            )}
          </div>
        </div>
      </div>
    </section>`;
  }

  /**
   * Start the current alert again if the box changed size (its text rewrapped), or regardless.
   * @param {boolean} [force]
   */
  #fit(force = false) {
    if (this.#alerts.length === 0) return;
    if (this.clientWidth === 0 || (!force && `${this.clientWidth}x${this.clientHeight}` === this.#size)) return;
    this.#stop();
    this.#measure();
    // Recorded after measuring, which changes the box's height: that change must not start this again.
    this.#size = `${this.clientWidth}x${this.clientHeight}`;
    this.#show(this.#current);
  }

  /**
   * Give each alert's details a window that ends exactly under its first few lines of
   * text. The parts have gaps between them, so a fixed height would cut a line in half.
   * Call with nothing moving: positions are read from the text at rest.
   */
  #measure() {
    const wanted = Number(this.settings.lines) > 0 ? Number(this.settings.lines) : 4;
    for (const section of this.root.querySelectorAll(".alert")) {
      const body = /** @type {HTMLElement} */ (section.querySelector(".body"));
      const track = /** @type {HTMLElement} */ (section.querySelector(".track"));
      let lines = 0;
      let bottom = NaN;
      for (const text of section.querySelectorAll(".area, .text")) {
        const rect = text.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(text).lineHeight);
        const count = Math.max(1, Math.round(rect.height / lineHeight));
        if (!(lineHeight > 0) || lines + count < wanted) {
          lines += count;
          bottom = rect.bottom;
          continue;
        }
        bottom = rect.top + (wanted - lines) * lineHeight;
        break;
      }
      body.style.maxHeight = Number.isNaN(bottom) ? "" : `${bottom - track.getBoundingClientRect().top}px`;
    }
  }

  /**
   * Bring one alert up and set its details moving if they do not fit.
   * @param {number} index
   */
  #show(index) {
    this.#stop();
    const sections = /** @type {HTMLElement[]} */ ([...this.root.querySelectorAll(".alert")]);
    const section = sections[index];
    if (!section) return;
    this.#current = index;
    sections.forEach((s, i) => s.classList.toggle("on", i === index));
    const body = /** @type {HTMLElement} */ (section.querySelector(".body"));
    const track = /** @type {HTMLElement} */ (section.querySelector(".track"));
    const overflow = track.getBoundingClientRect().height - body.getBoundingClientRect().height;
    const more = this.#alerts.length > 1;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    // Half a pixel of slack: fractional heights must not set text that fits moving.
    if (overflow <= 0.5 || still) {
      if (more) this.#pending = setTimeout(() => this.#next(), DWELL_MS);
      return;
    }
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    this.#animation = track.animate([{ transform: "translateY(0)" }, { transform: `translateY(${-overflow}px)` }], {
      duration: (overflow / (SPEED_REM_PER_SECOND * rem)) * 1000,
      delay: HOLD_MS,
      endDelay: HOLD_MS,
      fill: "both",
    });
    this.#animation.onfinish = () => this.#next();
  }

  /** Fade the current alert out, then bring up the one after it (itself, from the top, when it is the only one). */
  #next() {
    const index = this.#current;
    this.root.querySelectorAll(".alert")[index]?.classList.remove("on");
    this.#pending = setTimeout(() => this.#show((index + 1) % this.#alerts.length), FADE_MS);
  }
}
