// @ts-check
// Clock: browser-only widget (no server provider). Settings: hour12 (default true).

import { html, OchreWidget } from "../core/widget.js";

export default class ClockWidget extends OchreWidget {
  static styles = `
    :host { display: flex; flex-direction: column; justify-content: center; padding: 1.4rem 1.6rem; }
    .time { font-size: 7.2rem; line-height: 1; white-space: nowrap; }
    .period { font-size: 1.9rem; margin-left: 0.3rem; }
    .date { font-size: 2.1rem; margin-top: 1rem; color: var(--text); white-space: nowrap; }
  `;

  /** @type {number | undefined} */
  #timer;

  connected() {
    this.setContent(html`
      <div class="time"><span id="time"></span><span class="period" id="period"></span></div>
      <div class="date" id="date"></div>
    `);
    this.#tick();
  }

  disconnected() {
    clearTimeout(this.#timer);
  }

  #tick() {
    const now = new Date();
    // Schedule first: a formatting error must never stop the clock. Wake just after the
    // next minute starts rather than polling every second.
    this.#timer = setTimeout(() => this.#tick(), 60_000 - (now.getTime() % 60_000) + 50);

    const { timezone: timeZone, locale } = this.dashboard;
    const hour12 = this.settings.hour12 !== false;
    const parts = new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit", hour12 }).formatToParts(now);
    const period = parts.find((p) => p.type === "dayPeriod")?.value ?? "";
    const time = parts
      .filter((p) => p.type !== "dayPeriod")
      .map((p) => p.value)
      .join("")
      .trim();
    const date = new Intl.DateTimeFormat(locale, { timeZone, weekday: "long", month: "long", day: "numeric" }).format(now);

    this.#set("time", time);
    this.#set("period", period);
    this.#set("date", date);
  }

  /** @param {string} id @param {string} text */
  #set(id, text) {
    const el = this.root.getElementById(id);
    if (el && el.textContent !== text) el.textContent = text;
  }
}
