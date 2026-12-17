// @ts-check
// Calendar: the agenda of the next few days. Data comes from src/widgets/calendar.ts.
// Decided here, so it stays right between fetches: which of today's events are over,
// which day is today (rollover at local midnight), and how much of the agenda fits.

import { dateInZone, html, OchreWidget } from "../core/widget.js";

/**
 * @typedef {object} AgendaEvent
 * @property {string} title
 * @property {string} start ISO instant, or YYYY-MM-DD when allDay
 * @property {string} end ISO instant, or the exclusive end date when allDay
 * @property {boolean} allDay
 * @property {string} [location]
 * @property {string} calendar
 * @property {string} [color]
 * @property {number} day which of the event's days this row is, from 1
 * @property {number} dayCount
 *
 * @typedef {{ date: string, events: AgendaEvent[] }} AgendaDay
 * @typedef {{ days: AgendaDay[], failedCalendars?: string[] }} AgendaData
 */

const PIN = html`<svg class="pin" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm-1.2 15.6-.9-5.5-5.5-.9 12.4-4.9-6 11.3Z"/></svg>`;

export default class CalendarWidget extends OchreWidget {
  static styles = `
    :host { display: block; height: 100%; }
    .agenda { height: 100%; overflow: hidden; }
    .day + .day { margin-top: 2.6rem; }
    .day-head { display: flex; align-items: baseline; gap: 0.7rem; padding: 0 0.3rem; margin-bottom: 0.5rem; }
    .num { font-size: 2.6rem; line-height: 1; }
    .label { font-size: 1.6rem; }
    .event {
      display: flex; gap: 1.2rem; margin-bottom: 0.35rem;
      padding: 0.35rem 1rem 0.35rem 0.9rem;
      background: var(--panel);
      border-left: 0.4rem solid var(--accent, var(--panel-strong));
      font-size: 1.5rem; line-height: 1.3;
    }
    .time { flex: none; width: 8.4rem; color: var(--text-dim); white-space: nowrap; font-variant-numeric: tabular-nums; }
    .body { flex: 1; min-width: 0; }
    .title { overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; }
    .part { color: var(--text-faint); white-space: nowrap; }
    .where {
      margin-top: 0.3rem; font-size: 1.35rem; color: var(--text-dim);
      overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere;
    }
    .pin { width: 1.1rem; height: 1.1rem; vertical-align: -0.1rem; margin-right: 0.35rem; }
    .none { font-size: 1.4rem; color: var(--text-faint); padding: 0.4rem 0.3rem; }
    .more { font-size: 1.4rem; color: var(--text-dim); padding: 0.2rem 0.3rem; }
    .note { font-size: 1.1rem; color: var(--text-faint); padding: 0.6rem 0.3rem 0; }
  `;

  /** @type {number | undefined} */
  #timer;
  /** @type {ResizeObserver | undefined} */
  #resize;
  /** What is on screen, so the minute tick only redraws when something changed. */
  #shown = "";
  /** The date last drawn as today, to notice midnight. */
  #today = "";

  connected() {
    // Redraw rather than refit: rows dropped for a smaller size must come back for a larger one.
    this.#resize = new ResizeObserver(() => this.#draw(true));
    this.#resize.observe(this);
    // Varela Round changes line heights once it arrives.
    void document.fonts?.ready.then(() => this.#draw(true));
    this.#tick();
  }

  disconnected() {
    clearTimeout(this.#timer);
    this.#resize?.disconnect();
  }

  /** @param {AgendaData} _data */
  render(_data) {
    this.#draw(true);
  }

  #tick() {
    const now = new Date();
    const today = dateInZone(this.dashboard.timezone, now);
    if (this.#today && today !== this.#today && this.config.hasData) {
      // A new day: redraw now from what we have, and fetch the day that just came into range.
      void this.refresh();
    }
    this.#draw(false);
    this.#timer = setTimeout(() => this.#tick(), 60_000 - (now.getTime() % 60_000) + 50);
  }

  /** @param {boolean} force redraw even if the visible events are unchanged */
  #draw(force) {
    /** @type {AgendaData | null} */
    const data = this.data;
    if (!data) return;
    const now = new Date();
    const today = dateInZone(this.dashboard.timezone, now);
    const days = data.days
      .filter((d) => d.date >= today)
      .map((d) => ({ date: d.date, events: d.events.filter((e) => !this.#over(e, now, today)) }));
    const key = JSON.stringify([today, days.map((d) => d.events.length)]);
    if (!force && key === this.#shown) return;
    this.#shown = key;
    this.#today = today;

    const failed = data.failedCalendars ?? [];
    this.setContent(html`
      <div class="agenda" id="agenda">
        ${days.map((d) => this.#day(d, today))}
        ${failed.length ? html`<div class="note">Not updating: ${failed.join(", ")}</div>` : null}
      </div>
    `);
    this.#fit();
  }

  /**
   * @param {AgendaEvent} e
   * @param {Date} now
   * @param {string} today
   */
  #over(e, now, today) {
    return e.allDay ? e.end <= today : Date.parse(e.end) <= now.getTime();
  }

  /**
   * @param {{ date: string, events: AgendaEvent[] }} day
   * @param {string} today
   */
  #day(day, today) {
    const { locale } = this.dashboard;
    const [y, m, d] = day.date.split("-").map(Number);
    // Noon UTC names the same calendar date in every zone, so format it as UTC.
    const noon = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12));
    const label =
      day.date === today ? capitalise(new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "day"), locale)
      : new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" }).format(noon);
    return html`
      <section class="day">
        <div class="day-head"><span class="num">${d}</span><span class="label">${label}</span></div>
        ${day.events.length ? day.events.map((e) => this.#event(e)) : html`<div class="none">No events</div>`}
      </section>
    `;
  }

  /** @param {AgendaEvent} e */
  #event(e) {
    const { timezone: timeZone, locale } = this.dashboard;
    const fmt = new Intl.DateTimeFormat(locale, { timeZone, hour: "numeric", minute: "2-digit" });
    let time;
    if (e.allDay || (e.day > 1 && e.day < e.dayCount)) time = "All day";
    else if (e.day > 1) time = `→ ${fmt.format(new Date(e.end))}`;
    else time = fmt.format(new Date(e.start));
    const part = e.allDay && e.dayCount > 1 ? html` <span class="part">${e.day}/${e.dayCount}</span>` : null;
    const style = e.color ? `--accent: ${e.color}` : null;
    return html`
      <div class="event" style="${style}">
        <div class="time">${time}</div>
        <div class="body">
          <div class="title">${e.title}${part}</div>
          ${e.location ? html`<div class="where">${PIN}${e.location}</div>` : null}
        </div>
      </div>
    `;
  }

  /**
   * Drop whole rows from the end until the agenda fits its fixed height, then say how
   * many events were left out. A row is never shown cut off.
   */
  #fit() {
    const agenda = this.root.getElementById("agenda");
    if (!agenda) return;
    agenda.querySelector(".more")?.remove();
    const fits = () => agenda.scrollHeight <= agenda.clientHeight + 1;
    if (fits()) return;

    let hidden = 0;
    const more = document.createElement("div");
    more.className = "more";
    for (;;) {
      const sections = agenda.querySelectorAll(".day");
      const last = sections[sections.length - 1];
      if (!last) break;
      const rows = last.querySelectorAll(".event, .none");
      const row = rows[rows.length - 1];
      if (row) {
        if (row.classList.contains("event")) hidden += 1;
        row.remove();
      }
      // A day header with nothing under it would read as an empty day: take it too.
      if (!last.querySelector(".event, .none")) last.remove();
      more.textContent = `+${hidden} more`;
      if (hidden > 0) agenda.insertBefore(more, agenda.querySelector(".note"));
      if (fits()) break;
    }
  }
}

/**
 * @param {string} s
 * @param {string} locale
 */
function capitalise(s, locale) {
  return s.charAt(0).toLocaleUpperCase(locale) + s.slice(1);
}
