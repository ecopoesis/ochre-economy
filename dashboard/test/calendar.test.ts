import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildAgenda, provider, wallToInstant } from "../src/widgets/calendar.ts";
import type { AgendaData, AgendaEvent, CalendarSettings } from "../src/widgets/calendar.ts";
import type { WidgetContext } from "../src/types.ts";

const fixtures = join(import.meta.dirname, "fixtures", "calendar");
const NY_VTIMEZONE = readFileSync(join(fixtures, "new-york.vtimezone"), "utf8").trim();
const NY = "America/New_York";
/** Thursday 17 December 2026, 10:00 in New York. */
const NOW = new Date("2026-12-17T15:00:00Z");

function cal(...events: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", NY_VTIMEZONE, ...events, "END:VCALENDAR"].join("\r\n");
}

function vevent(...lines: string[]): string {
  return ["BEGIN:VEVENT", ...lines, "END:VEVENT"].join("\r\n");
}

/** A calendar with no VTIMEZONE blocks, so every TZID is resolved by name. */
function bare(...events: string[]): string {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", ...events, "END:VCALENDAR"].join("\r\n");
}

function agenda(ics: string | string[], opts: { tz?: string; start?: Date; days?: number } = {}): AgendaData {
  const texts = Array.isArray(ics) ? ics : [ics];
  return buildAgenda(
    texts.map((t, i) => ({ ics: t, calendar: `Cal ${i + 1}` })),
    opts.tz ?? NY,
    opts.start ?? NOW,
    opts.days ?? 4,
  );
}

/** date -> titles, for compact assertions. */
function titles(data: AgendaData): Record<string, string[]> {
  return Object.fromEntries(data.days.map((d) => [d.date, d.events.map((e) => e.title)]));
}

function find(data: AgendaData, date: string, title: string): AgendaEvent {
  const ev = data.days.find((d) => d.date === date)?.events.find((e) => e.title === title);
  assert.ok(ev, `${title} on ${date}`);
  return ev;
}

function localTime(iso: string, tz = NY): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
}

describe("buildAgenda: window and days", () => {
  test("returns `days` consecutive dates starting today in the dashboard zone", () => {
    const data = agenda(cal());
    assert.deepEqual(
      data.days.map((d) => d.date),
      ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"],
    );
    assert.ok(data.days.every((d) => d.events.length === 0));
  });

  test("today is decided in the dashboard zone, not UTC", () => {
    // 03:00 UTC on the 18th is still the 17th in New York.
    const data = agenda(cal(), { start: new Date("2026-12-18T03:00:00Z"), days: 1 });
    assert.equal(data.days[0]!.date, "2026-12-17");
  });

  test("zero feeds yields empty days", () => {
    const data = buildAgenda([], NY, NOW, 3);
    assert.equal(data.days.length, 3);
    assert.ok(data.days.every((d) => d.events.length === 0));
  });

  test("events outside the window are left out, and today's earlier events are kept for the browser to hide", () => {
    const data = agenda(
      cal(
        vevent("UID:a", "DTSTART;TZID=America/New_York:20261217T070000", "DTEND;TZID=America/New_York:20261217T080000", "SUMMARY:Earlier today"),
        vevent("UID:b", "DTSTART;TZID=America/New_York:20261216T230000", "DTEND;TZID=America/New_York:20261216T233000", "SUMMARY:Yesterday"),
        vevent("UID:c", "DTSTART;TZID=America/New_York:20261221T000000", "DTEND;TZID=America/New_York:20261221T010000", "SUMMARY:Day after window"),
      ),
    );
    assert.deepEqual(titles(data), { "2026-12-17": ["Earlier today"], "2026-12-18": [], "2026-12-19": [], "2026-12-20": [] });
  });

  test("not iCalendar text throws", () => {
    assert.throws(() => agenda("<html>sign in</html>"));
  });
});

describe("buildAgenda: time zones", () => {
  test("TZID with VTIMEZONE, UTC and floating times", () => {
    const data = agenda(
      cal(
        vevent("UID:tz", "DTSTART;TZID=America/New_York:20261218T071500", "DTEND;TZID=America/New_York:20261218T074500", "SUMMARY:Zoned"),
        vevent("UID:utc", "DTSTART:20261218T163000Z", "DTEND:20261218T170000Z", "SUMMARY:UTC"),
        vevent("UID:float", "DTSTART:20261218T090000", "DTEND:20261218T100000", "SUMMARY:Floating"),
      ),
    );
    assert.equal(find(data, "2026-12-18", "Zoned").start, "2026-12-18T12:15:00.000Z");
    assert.equal(find(data, "2026-12-18", "UTC").start, "2026-12-18T16:30:00.000Z");
    // Floating times are read in the dashboard's zone.
    assert.equal(find(data, "2026-12-18", "Floating").start, "2026-12-18T14:00:00.000Z");
    assert.deepEqual(titles(data)["2026-12-18"], ["Zoned", "Floating", "UTC"]);
  });

  test("an event in another zone lands on the right local day and time", () => {
    // 22:30 in Los Angeles on the 18th is 01:30 on the 19th in New York.
    const la = [
      "BEGIN:VTIMEZONE",
      "TZID:America/Los_Angeles",
      "BEGIN:STANDARD",
      "TZOFFSETFROM:-0700",
      "TZOFFSETTO:-0800",
      "DTSTART:19701101T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "TZOFFSETFROM:-0800",
      "TZOFFSETTO:-0700",
      "DTSTART:19700308T020000",
      "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
    ].join("\r\n");
    const data = agenda(
      cal(la, vevent("UID:la", "DTSTART;TZID=America/Los_Angeles:20261218T223000", "DTEND;TZID=America/Los_Angeles:20261218T233000", "SUMMARY:West coast call")),
    );
    const ev = find(data, "2026-12-19", "West coast call");
    assert.equal(ev.start, "2026-12-19T06:30:00.000Z");
    assert.deepEqual(titles(data)["2026-12-18"], []);
  });

  test("a TZID defined by VTIMEZONE wins even when its name is not an IANA zone", () => {
    const outlook = [
      "BEGIN:VTIMEZONE",
      "TZID:Eastern Standard Time",
      "BEGIN:STANDARD",
      "DTSTART:16010101T020000",
      "TZOFFSETFROM:-0400",
      "TZOFFSETTO:-0500",
      "RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11",
      "END:STANDARD",
      "BEGIN:DAYLIGHT",
      "DTSTART:16010101T020000",
      "TZOFFSETFROM:-0500",
      "TZOFFSETTO:-0400",
      "RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3",
      "END:DAYLIGHT",
      "END:VTIMEZONE",
    ].join("\r\n");
    const data = agenda(
      cal(outlook, vevent("UID:o", 'DTSTART;TZID="Eastern Standard Time":20261218T090000', 'DTEND;TZID="Eastern Standard Time":20261218T100000', "SUMMARY:Outlook")),
      { tz: "Europe/London" },
    );
    assert.equal(find(data, "2026-12-18", "Outlook").start, "2026-12-18T14:00:00.000Z");
  });

  test("a TZID with no VTIMEZONE falls back to the IANA zone of that name", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      vevent("UID:p", "DTSTART;TZID=Europe/Paris:20261218T090000", "DTEND;TZID=Europe/Paris:20261218T100000", "SUMMARY:Paris"),
      "END:VCALENDAR",
    ].join("\r\n");
    const data = agenda(ics, { tz: "UTC" });
    assert.equal(find(data, "2026-12-18", "Paris").start, "2026-12-18T08:00:00.000Z");
  });

  test("a weekly 7:15 AM event stays at 7:15 AM local across the end of daylight saving time", () => {
    const data = agenda(
      cal(
        vevent(
          "UID:dst",
          "DTSTART;TZID=America/New_York:20261001T071500",
          "DTEND;TZID=America/New_York:20261001T074500",
          "RRULE:FREQ=WEEKLY;BYDAY=TH",
          "SUMMARY:Dropoff",
        ),
      ),
      { start: new Date("2026-10-26T14:00:00Z"), days: 14 },
    );
    const before = find(data, "2026-10-29", "Dropoff");
    const after = find(data, "2026-11-05", "Dropoff");
    assert.equal(before.start, "2026-10-29T11:15:00.000Z"); // EDT, UTC-4
    assert.equal(after.start, "2026-11-05T12:15:00.000Z"); // EST, UTC-5
    assert.equal(localTime(before.start), "07:15");
    assert.equal(localTime(after.start), "07:15");
    assert.equal(localTime(after.end), "07:45");
  });

  test("and across the start of daylight saving time", () => {
    const data = agenda(
      cal(vevent("UID:dst2", "DTSTART;TZID=America/New_York:20260101T071500", "DURATION:PT30M", "RRULE:FREQ=WEEKLY;BYDAY=TH", "SUMMARY:Dropoff")),
      { start: new Date("2026-03-02T14:00:00Z"), days: 14 },
    );
    assert.equal(find(data, "2026-03-05", "Dropoff").start, "2026-03-05T12:15:00.000Z");
    assert.equal(find(data, "2026-03-12", "Dropoff").start, "2026-03-12T11:15:00.000Z");
  });

  test("a DTEND in another zone than DTSTART, neither with a VTIMEZONE, ends in its own zone", () => {
    // 07:00 in New York (12:00Z) to 10:00 in Los Angeles (18:00Z): six hours, not three.
    const ics = bare(
      vevent("UID:fl", "DTSTART;TZID=America/New_York:20261218T070000", "DTEND;TZID=America/Los_Angeles:20261218T100000", "SUMMARY:Flight"),
      vevent(
        "UID:fl2",
        "DTSTART;TZID=America/New_York:20261203T190000",
        "DTEND;TZID=America/Los_Angeles:20261203T220000",
        "RRULE:FREQ=WEEKLY",
        "SUMMARY:Weekly flight",
      ),
    );
    const data = agenda(ics);
    const flight = find(data, "2026-12-18", "Flight");
    assert.equal(flight.start, "2026-12-18T12:00:00.000Z");
    assert.equal(flight.end, "2026-12-18T18:00:00.000Z");
    const weekly = find(data, "2026-12-17", "Weekly flight");
    assert.equal(weekly.start, "2026-12-18T00:00:00.000Z");
    assert.equal(weekly.end, "2026-12-18T06:00:00.000Z");
  });

  test("wallToInstant resolves skipped and repeated hours", () => {
    // 02:30 on 8 March 2026 does not exist in New York: it resolves to 03:30 EDT.
    assert.equal(new Date(wallToInstant(2026, 3, 8, 2, 30, 0, NY)).toISOString(), "2026-03-08T07:30:00.000Z");
    // 01:30 on 1 November 2026 happens twice: the first (EDT) is chosen.
    assert.equal(new Date(wallToInstant(2026, 11, 1, 1, 30, 0, NY)).toISOString(), "2026-11-01T05:30:00.000Z");
    assert.equal(new Date(wallToInstant(2026, 12, 17, 0, 0, 0, NY)).toISOString(), "2026-12-17T05:00:00.000Z");
  });
});

describe("buildAgenda: recurrence", () => {
  test("RRULE with EXDATE and RDATE", () => {
    const data = agenda(
      cal(
        vevent(
          "UID:r",
          "DTSTART;TZID=America/New_York:20261201T180000",
          "DTEND;TZID=America/New_York:20261201T190000",
          "RRULE:FREQ=DAILY",
          "EXDATE;TZID=America/New_York:20261218T180000",
          "RDATE;TZID=America/New_York:20261219T090000",
          "SUMMARY:Practice",
        ),
      ),
    );
    assert.deepEqual(titles(data), {
      "2026-12-17": ["Practice"],
      "2026-12-18": [],
      "2026-12-19": ["Practice", "Practice"],
      "2026-12-20": ["Practice"],
    });
    const sat = data.days[2]!.events;
    assert.equal(localTime(sat[0]!.start), "09:00");
    assert.equal(localTime(sat[0]!.end), "10:00");
    assert.equal(localTime(sat[1]!.start), "18:00");
  });

  test("EXDATE given in UTC excludes a zoned occurrence", () => {
    const data = agenda(
      cal(
        vevent(
          "UID:r2",
          "DTSTART;TZID=America/New_York:20261201T180000",
          "DTEND;TZID=America/New_York:20261201T190000",
          "RRULE:FREQ=DAILY;COUNT=40",
          "EXDATE:20261218T230000Z",
          "SUMMARY:Practice",
        ),
      ),
    );
    assert.deepEqual(titles(data)["2026-12-18"], []);
    assert.deepEqual(titles(data)["2026-12-19"], ["Practice"]);
  });

  test("EXDATE in UTC or with the TZID excludes an occurrence whose TZID has no VTIMEZONE", () => {
    const weekly = (uid: string, exdate: string) =>
      vevent(
        `UID:${uid}`,
        "DTSTART;TZID=America/New_York:20261211T070000",
        "DTEND;TZID=America/New_York:20261211T080000",
        "RRULE:FREQ=WEEKLY",
        exdate,
        `SUMMARY:School dropoff ${uid}`,
      );
    const data = agenda(
      bare(
        // 07:00 New York on the 18th is 12:00Z.
        weekly("utc", "EXDATE:20261218T120000Z"),
        weekly("zoned", "EXDATE;TZID=America/New_York:20261218T070000"),
        // 07:00Z is 02:00 in New York: no occurrence, so nothing is excluded.
        weekly("miss", "EXDATE:20261218T070000Z"),
      ),
      { days: 14 },
    );
    assert.deepEqual(titles(data)["2026-12-18"], ["School dropoff miss"]);
    assert.deepEqual(titles(data)["2026-12-25"], ["School dropoff miss", "School dropoff utc", "School dropoff zoned"]);
  });

  test("an all-day EXDATE excludes that day's occurrence of a timed series", () => {
    const data = agenda(
      bare(
        vevent(
          "UID:d",
          "DTSTART;TZID=America/New_York:20261211T070000",
          "DURATION:PT1H",
          "RRULE:FREQ=DAILY",
          "EXDATE;VALUE=DATE:20261218",
          "SUMMARY:School dropoff",
        ),
      ),
    );
    assert.deepEqual(titles(data), { "2026-12-17": ["School dropoff"], "2026-12-18": [], "2026-12-19": ["School dropoff"], "2026-12-20": ["School dropoff"] });
  });

  test("RRULE UNTIL and COUNT end the series", () => {
    const data = agenda(
      cal(
        vevent("UID:u", "DTSTART;TZID=America/New_York:20261210T080000", "DURATION:PT1H", "RRULE:FREQ=DAILY;UNTIL=20261218T130000Z", "SUMMARY:Until"),
        vevent("UID:c", "DTSTART;TZID=America/New_York:20261216T080000", "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=3", "SUMMARY:Count"),
      ),
    );
    assert.deepEqual(titles(data), {
      "2026-12-17": ["Count", "Until"],
      "2026-12-18": ["Count", "Until"],
      "2026-12-19": [],
      "2026-12-20": [],
    });
  });

  const series = (...extra: string[]) =>
    cal(
      vevent(
        "UID:weekly",
        "DTSTART;TZID=America/New_York:20261203T160000",
        "DTEND;TZID=America/New_York:20261203T170000",
        "RRULE:FREQ=WEEKLY",
        "SUMMARY:Piano",
      ),
      ...extra,
    );

  test("a RECURRENCE-ID override replaces its instance", () => {
    const data = agenda(
      series(
        vevent(
          "UID:weekly",
          "RECURRENCE-ID;TZID=America/New_York:20261217T160000",
          "DTSTART;TZID=America/New_York:20261217T180000",
          "DTEND;TZID=America/New_York:20261217T190000",
          "SUMMARY:Piano (late)",
          "LOCATION:Studio B",
        ),
      ),
    );
    assert.deepEqual(titles(data)["2026-12-17"], ["Piano (late)"]);
    const ev = find(data, "2026-12-17", "Piano (late)");
    assert.equal(localTime(ev.start), "18:00");
    assert.equal(ev.location, "Studio B");
  });

  test("an override whose RECURRENCE-ID is in UTC still replaces its instance", () => {
    const data = agenda(
      series(
        vevent(
          "UID:weekly",
          "RECURRENCE-ID:20261217T210000Z",
          "DTSTART;TZID=America/New_York:20261217T170000",
          "DTEND;TZID=America/New_York:20261217T180000",
          "SUMMARY:Piano moved",
        ),
      ),
    );
    assert.deepEqual(titles(data)["2026-12-17"], ["Piano moved"]);
  });

  test("an instance moved out of the window disappears, and one moved into it appears", () => {
    const data = agenda(
      series(
        // This week's lesson moved to next Tuesday, past the window.
        vevent(
          "UID:weekly",
          "RECURRENCE-ID;TZID=America/New_York:20261217T160000",
          "DTSTART;TZID=America/New_York:20261222T160000",
          "DTEND;TZID=America/New_York:20261222T170000",
          "SUMMARY:Piano",
        ),
        // The lesson of the 31st moved forward into the window.
        vevent(
          "UID:weekly",
          "RECURRENCE-ID;TZID=America/New_York:20261231T160000",
          "DTSTART;TZID=America/New_York:20261219T100000",
          "DTEND;TZID=America/New_York:20261219T110000",
          "SUMMARY:Piano (make-up)",
        ),
      ),
    );
    assert.deepEqual(titles(data), {
      "2026-12-17": [],
      "2026-12-18": [],
      "2026-12-19": ["Piano (make-up)"],
      "2026-12-20": [],
    });
  });

  test("an override is not applied to a different event that happens to share its time", () => {
    const data = agenda(
      series(
        vevent("UID:other", "DTSTART;TZID=America/New_York:20261217T160000", "DTEND;TZID=America/New_York:20261217T163000", "SUMMARY:Snack"),
        vevent(
          "UID:other",
          "RECURRENCE-ID;TZID=America/New_York:20261217T160000",
          "DTSTART;TZID=America/New_York:20261217T163000",
          "DTEND;TZID=America/New_York:20261217T170000",
          "SUMMARY:Snack",
        ),
      ),
    );
    assert.deepEqual(titles(data)["2026-12-17"], ["Piano", "Snack"]);
    assert.equal(localTime(find(data, "2026-12-17", "Snack").start), "16:30");
  });

  test("an override with no master in the feed is shown on its own", () => {
    const data = agenda(
      cal(
        vevent(
          "UID:orphan",
          "RECURRENCE-ID;TZID=America/New_York:20261218T090000",
          "DTSTART;TZID=America/New_York:20261218T090000",
          "DTEND;TZID=America/New_York:20261218T100000",
          "SUMMARY:One instance I was invited to",
        ),
      ),
    );
    assert.deepEqual(titles(data)["2026-12-18"], ["One instance I was invited to"]);
  });

  test("an all-day recurring event", () => {
    const data = agenda(cal(vevent("UID:bin", "DTSTART;VALUE=DATE:20261203", "DTEND;VALUE=DATE:20261204", "RRULE:FREQ=WEEKLY", "SUMMARY:Bins out")));
    assert.deepEqual(titles(data), { "2026-12-17": ["Bins out"], "2026-12-18": [], "2026-12-19": [], "2026-12-20": [] });
  });
});

describe("buildAgenda: long-running series", () => {
  test("a daily series from 1960 still appears today, with nothing logged", () => {
    const logs: string[] = [];
    const ics = cal(vevent("UID:old", "DTSTART;TZID=America/New_York:19600101T073000", "DURATION:PT30M", "RRULE:FREQ=DAILY", "SUMMARY:Walk the dog"));
    const data = buildAgenda([{ ics, calendar: "Home" }], NY, NOW, 4, (m) => logs.push(m));
    assert.ok(data.days.every((d) => d.events.length === 1 && d.events[0]!.title === "Walk the dog"));
    assert.equal(localTime(find(data, "2026-12-17", "Walk the dog").start), "07:30");
    assert.deepEqual(logs, []);
  });

  test("COUNT is counted from DTSTART, however long ago", () => {
    // 9,847 daily occurrences from 1 January 2000 end on 16 December 2026.
    const daily = (count: number) =>
      vevent(`UID:c${count}`, "DTSTART;TZID=America/New_York:20000101T080000", "DURATION:PT1H", `RRULE:FREQ=DAILY;COUNT=${count}`, `SUMMARY:Count ${count}`);
    const ics = cal(
      daily(9847),
      daily(9849),
      vevent("UID:gone", "DTSTART;TZID=America/New_York:19900101T080000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;COUNT=10", "SUMMARY:Ended in 1990"),
    );
    assert.deepEqual(titles(agenda(ics)), { "2026-12-17": ["Count 9849"], "2026-12-18": ["Count 9849"], "2026-12-19": [], "2026-12-20": [] });
    // The next day resumes where the previous call stopped; an earlier day starts again from DTSTART.
    assert.deepEqual(titles(agenda(ics, { start: new Date("2026-12-18T15:00:00Z") }))["2026-12-18"], ["Count 9849"]);
    assert.deepEqual(titles(agenda(ics, { start: new Date("2026-12-18T15:00:00Z") }))["2026-12-19"], []);
    assert.deepEqual(titles(agenda(ics, { start: new Date("2026-12-16T15:00:00Z"), days: 2 })), {
      "2026-12-16": ["Count 9847", "Count 9849"],
      "2026-12-17": ["Count 9849"],
    });
  });

  test("INTERVAL, BYSETPOS and RDATE/EXDATE keep their phase over decades", () => {
    const ics = cal(
      // 1990-01-04 is a Thursday 1,928 weeks (an even number) before 2026-12-17.
      vevent("UID:even", "DTSTART;TZID=America/New_York:19900104T160000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;INTERVAL=2", "SUMMARY:Every other week A"),
      vevent("UID:odd", "DTSTART;TZID=America/New_York:19900111T160000", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;INTERVAL=2", "SUMMARY:Every other week B"),
      // The last weekday of each month: Thursday 31 December 2026.
      vevent(
        "UID:pos",
        "DTSTART;TZID=America/New_York:19900131T090000",
        "DURATION:PT1H",
        "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1",
        "SUMMARY:Month end",
      ),
      vevent(
        "UID:rx",
        "DTSTART;TZID=America/New_York:19900105T180000",
        "DURATION:PT1H",
        "RRULE:FREQ=WEEKLY",
        "RDATE;TZID=America/New_York:20261229T180000",
        "EXDATE;TZID=America/New_York:20261225T180000",
        "SUMMARY:Friday club",
      ),
    );
    assert.deepEqual(titles(agenda(ics)), { "2026-12-17": ["Every other week A"], "2026-12-18": ["Friday club"], "2026-12-19": [], "2026-12-20": [] });
    assert.deepEqual(titles(agenda(ics, { start: new Date("2026-12-24T15:00:00Z"), days: 8 })), {
      "2026-12-24": ["Every other week B"],
      "2026-12-25": [],
      "2026-12-26": [],
      "2026-12-27": [],
      "2026-12-28": [],
      "2026-12-29": ["Friday club"],
      "2026-12-30": [],
      "2026-12-31": ["Month end", "Every other week A"],
    });
  });

  test("80 long-running series expand quickly once warm", () => {
    const events: string[] = [];
    for (let i = 0; i < 40; i++) {
      const minute = String(i).padStart(2, "0");
      events.push(vevent(`UID:d${i}`, `DTSTART;TZID=America/New_York:20000103T08${minute}00`, "DURATION:PT15M", "RRULE:FREQ=DAILY", `SUMMARY:Daily ${i}`));
      events.push(vevent(`UID:w${i}`, `DTSTART;TZID=America/New_York:19800103T18${minute}00`, "DURATION:PT1H", "RRULE:FREQ=WEEKLY", `SUMMARY:Weekly ${i}`));
    }
    // Each fetch carries a new DTSTAMP, as Google's do.
    const fetch = (stamp: string) => cal(...events.map((e) => e.replace("BEGIN:VEVENT", `BEGIN:VEVENT\r\nDTSTAMP:${stamp}`)));
    agenda(fetch("20261217T150000Z"));
    const t0 = performance.now();
    const data = agenda(fetch("20261217T150500Z"));
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `warm expansion took ${ms.toFixed(0)} ms`);
    // 1980-01-03 and 2026-12-17 are both Thursdays.
    assert.equal(data.days[0]!.events.length, 80);
    assert.ok(data.days.slice(1).every((d) => d.events.length === 40));
  });
});

describe("buildAgenda: cancellations", () => {
  test("a cancelled event is left out", () => {
    const data = agenda(
      cal(vevent("UID:x", "STATUS:CANCELLED", "DTSTART;TZID=America/New_York:20261218T090000", "DTEND;TZID=America/New_York:20261218T100000", "SUMMARY:Off")),
    );
    assert.deepEqual(titles(data)["2026-12-18"], []);
  });

  test("a cancelled series is left out entirely", () => {
    const data = agenda(
      cal(
        vevent("UID:s", "STATUS:CANCELLED", "DTSTART;TZID=America/New_York:20261201T090000", "DURATION:PT1H", "RRULE:FREQ=DAILY", "SUMMARY:Off"),
      ),
    );
    assert.ok(data.days.every((d) => d.events.length === 0));
  });

  test("a cancelled instance is left out and the rest of the series stays", () => {
    const data = agenda(
      cal(
        vevent("UID:d", "DTSTART;TZID=America/New_York:20261201T090000", "DURATION:PT1H", "RRULE:FREQ=DAILY", "SUMMARY:Daily"),
        vevent(
          "UID:d",
          "RECURRENCE-ID;TZID=America/New_York:20261218T090000",
          "STATUS:CANCELLED",
          "DTSTART;TZID=America/New_York:20261218T090000",
          "DURATION:PT1H",
          "SUMMARY:Daily",
        ),
      ),
    );
    assert.deepEqual(titles(data), {
      "2026-12-17": ["Daily"],
      "2026-12-18": [],
      "2026-12-19": ["Daily"],
      "2026-12-20": ["Daily"],
    });
  });
});

describe("buildAgenda: all-day, multi-day and overnight", () => {
  test("an all-day event's DTEND is exclusive", () => {
    const data = agenda(cal(vevent("UID:a", "DTSTART;VALUE=DATE:20261218", "DTEND;VALUE=DATE:20261219", "SUMMARY:Birthday")));
    assert.deepEqual(titles(data), { "2026-12-17": [], "2026-12-18": ["Birthday"], "2026-12-19": [], "2026-12-20": [] });
    const ev = find(data, "2026-12-18", "Birthday");
    assert.equal(ev.allDay, true);
    assert.equal(ev.start, "2026-12-18");
    assert.equal(ev.end, "2026-12-19");
    assert.equal(ev.dayCount, 1);
  });

  test("an all-day event with no DTEND lasts one day", () => {
    const data = agenda(cal(vevent("UID:a", "DTSTART;VALUE=DATE:20261218", "SUMMARY:Birthday")));
    assert.deepEqual(titles(data)["2026-12-18"], ["Birthday"]);
    assert.deepEqual(titles(data)["2026-12-19"], []);
  });

  test("a multi-day event appears on every day it covers, including one that began before today", () => {
    const data = agenda(
      cal(
        vevent("UID:trip", "DTSTART;VALUE=DATE:20261215", "DTEND;VALUE=DATE:20261220", "SUMMARY:Grandma visiting"),
        vevent("UID:t", "DTSTART;TZID=America/New_York:20261217T090000", "DTEND;TZID=America/New_York:20261217T100000", "SUMMARY:Timed"),
      ),
    );
    assert.deepEqual(titles(data), {
      "2026-12-17": ["Grandma visiting", "Timed"],
      "2026-12-18": ["Grandma visiting"],
      "2026-12-19": ["Grandma visiting"],
      "2026-12-20": [],
    });
    assert.deepEqual(
      data.days.slice(0, 3).map((d) => [d.events[0]!.day, d.events[0]!.dayCount]),
      [
        [3, 5],
        [4, 5],
        [5, 5],
      ],
    );
  });

  test("a timed event that crosses midnight shows on both days", () => {
    const data = agenda(
      cal(vevent("UID:n", "DTSTART;TZID=America/New_York:20261218T220000", "DTEND;TZID=America/New_York:20261219T013000", "SUMMARY:Night shift")),
    );
    const first = find(data, "2026-12-18", "Night shift");
    const second = find(data, "2026-12-19", "Night shift");
    assert.deepEqual([first.day, first.dayCount, second.day, second.dayCount], [1, 2, 2, 2]);
    assert.equal(first.allDay, false);
    assert.equal(second.start, first.start);
    assert.equal(localTime(second.end), "01:30");
    assert.deepEqual(titles(data)["2026-12-20"], []);
  });

  test("a timed event ending exactly at midnight stays on its own day", () => {
    const data = agenda(
      cal(vevent("UID:m", "DTSTART;TZID=America/New_York:20261218T200000", "DTEND;TZID=America/New_York:20261219T000000", "SUMMARY:Party")),
    );
    assert.deepEqual(titles(data)["2026-12-18"], ["Party"]);
    assert.deepEqual(titles(data)["2026-12-19"], []);
    assert.equal(find(data, "2026-12-18", "Party").dayCount, 1);
  });

  test("an overnight event from yesterday is shown today as continuing", () => {
    const data = agenda(
      cal(vevent("UID:y", "DTSTART;TZID=America/New_York:20261216T230000", "DTEND;TZID=America/New_York:20261217T020000", "SUMMARY:Red-eye")),
    );
    const ev = find(data, "2026-12-17", "Red-eye");
    assert.deepEqual([ev.day, ev.dayCount], [2, 2]);
  });

  test("all-day events sort before timed ones, timed by start", () => {
    const data = agenda(
      cal(
        vevent("UID:1", "DTSTART;TZID=America/New_York:20261218T150000", "DURATION:PT1H", "SUMMARY:Afternoon"),
        vevent("UID:2", "DTSTART;TZID=America/New_York:20261218T080000", "DURATION:PT1H", "SUMMARY:Morning"),
        vevent("UID:3", "DTSTART;VALUE=DATE:20261218", "SUMMARY:All day"),
      ),
    );
    assert.deepEqual(titles(data)["2026-12-18"], ["All day", "Morning", "Afternoon"]);
  });
});

describe("buildAgenda: duplicates across calendars", () => {
  const invite = (summary: string, uid = "invite-1") =>
    cal(vevent(`UID:${uid}`, "DTSTART;TZID=America/New_York:20261218T120000", "DTEND;TZID=America/New_York:20261218T130000", `SUMMARY:${summary}`));

  test("the same invitation on two calendars shows once, from the first calendar", () => {
    const data = agenda([invite("Dentist"), invite("Dentist")]);
    assert.deepEqual(titles(data)["2026-12-18"], ["Dentist"]);
    assert.equal(find(data, "2026-12-18", "Dentist").calendar, "Cal 1");
  });

  test("same UID and start but a stale title on one copy still shows once", () => {
    const data = agenda([invite("Dentist"), invite("Dentist (old title)")]);
    assert.deepEqual(titles(data)["2026-12-18"], ["Dentist"]);
  });

  test("copies with different UIDs but the same title and time show once", () => {
    const data = agenda([invite("Dentist", "a"), invite("dentist", "b")]);
    assert.deepEqual(titles(data)["2026-12-18"], ["Dentist"]);
  });

  test("different events at the same time both show", () => {
    const data = agenda([invite("Dentist", "a"), invite("Haircut", "b")]);
    assert.deepEqual(titles(data)["2026-12-18"], ["Dentist", "Haircut"]);
  });

  test("each instance of a shared recurring event is kept once", () => {
    const daily = cal(vevent("UID:shared", "DTSTART;TZID=America/New_York:20261201T090000", "DURATION:PT1H", "RRULE:FREQ=DAILY", "SUMMARY:Standup"));
    const data = agenda([daily, daily]);
    assert.ok(data.days.every((d) => d.events.length === 1));
  });
});

describe("buildAgenda: text", () => {
  test("title and location are unescaped and whitespace-collapsed; a missing title gets a placeholder", () => {
    const data = agenda(
      cal(
        vevent("UID:l", "DTSTART;TZID=America/New_York:20261218T120000", "DURATION:PT1H", "SUMMARY:Lunch", "LOCATION:Cafe\\, Main St\\nBoston"),
        vevent("UID:n", "DTSTART;TZID=America/New_York:20261218T130000", "DURATION:PT1H"),
      ),
    );
    assert.equal(find(data, "2026-12-18", "Lunch").location, "Cafe, Main St Boston");
    assert.equal(find(data, "2026-12-18", "(No title)").location, undefined);
  });

  test("the fixture feed expands as the reference screenshot shows", () => {
    const ics = readFileSync(join(fixtures, "family.ics"), "utf8");
    const data = agenda(ics);
    assert.deepEqual(titles(data), {
      "2026-12-17": ["Breakfast (already over by evening)", "Dance class"],
      "2026-12-18": ["School vacation", "School dropoff", "School pickup", "Dentist", 'Night <b>shift</b> & "quotes"'],
      "2026-12-19": ["School vacation", 'Night <b>shift</b> & "quotes"', "Game night"],
      "2026-12-20": ["School vacation"],
    });
  });
});

describe("provider settings", () => {
  test("feeds as a separated string, webcal accepted, empties skipped", () => {
    const s = provider.parseSettings({ feeds: " webcal://example.com/a.ics,https://example.com/b.ics \n  , " });
    assert.equal(s.days, 4);
    assert.deepEqual(
      s.calendars.map((c) => c.url),
      ["https://example.com/a.ics", "https://example.com/b.ics"],
    );
  });

  test("feeds as a list, plus calendars with names and colours, duplicates removed", () => {
    const s = provider.parseSettings({
      days: 7,
      feeds: ["https://example.com/a.ics", "", "https://example.com/c.ics"],
      calendars: [{ url: "https://example.com/a.ics", name: "Kids", color: "#3a7bd5" }, { url: "" }, "https://example.com/d.ics"],
    });
    assert.equal(s.days, 7);
    assert.deepEqual(s.calendars, [
      { url: "https://example.com/a.ics", name: "Kids", color: "#3a7bd5" },
      { url: "https://example.com/d.ics" },
      { url: "https://example.com/c.ics" },
    ]);
  });

  test("an unset environment variable means no calendars, which is valid", () => {
    assert.deepEqual(provider.parseSettings({ feeds: "" }).calendars, []);
    assert.deepEqual(provider.parseSettings(undefined), { days: 4, calendars: [] });
  });

  test("bad values are rejected without echoing the address", () => {
    const secret = "ftp://calendar.example.com/private-abc123/basic.ics";
    assert.throws(
      () => provider.parseSettings({ feeds: secret }),
      (err: Error) => !err.message.includes("abc123") && /feeds entry 1/.test(err.message),
    );
    assert.throws(() => provider.parseSettings({ feeds: "not a url" }), /feeds entry 1 is not a valid address/);
    assert.throws(() => provider.parseSettings({ days: 0 }), /days must be at least 1/);
    assert.throws(() => provider.parseSettings({ days: 15 }), /days must be at most 14/);
    assert.throws(() => provider.parseSettings({ days: 2.5 }), /whole number/);
    assert.throws(() => provider.parseSettings({ calendars: [{ url: "https://x.test/a", color: "red; background: url(x)" }] }), /colour/);
    assert.throws(() => provider.parseSettings({ calendars: "https://x.test/a" }), /calendars must be a list/);
  });

  test("the browser sees no addresses", () => {
    const s = provider.parseSettings({ days: 3, calendars: [{ url: "https://example.com/secret.ics", name: "Kids" }] });
    const client = provider.clientSettings!(s);
    assert.deepEqual(client, { days: 3 });
    assert.ok(!JSON.stringify(client).includes("example.com"));
  });
});

describe("provider load", () => {
  const ics = (summary: string, name?: string) =>
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      ...(name ? [`X-WR-CALNAME:${name}`] : []),
      vevent(`UID:${summary}`, "DTSTART:21000101T090000Z", "DTEND:21000101T100000Z", `SUMMARY:${summary}`),
      // An event every day so it is always in the window, whatever today is.
      vevent(`UID:${summary}-daily`, "DTSTART:20200101T120000Z", "DURATION:PT1H", "RRULE:FREQ=DAILY", `SUMMARY:${summary} daily`),
      "END:VCALENDAR",
    ].join("\r\n");

  function harness(responses: Record<string, () => string>) {
    const logs: string[] = [];
    const fetched: string[] = [];
    const ctx: WidgetContext = {
      dashboard: { name: "test", timezone: "UTC", locale: "en-US" },
      widgetId: "calendar",
      cacheDir: "/nonexistent",
      async fetch(url) {
        fetched.push(url);
        const respond = responses[url];
        if (!respond) throw new Error(`${new URL(url).host} answered 404`);
        return new Response(respond());
      },
      log: (m) => logs.push(m),
    };
    return { ctx, logs, fetched };
  }

  let n = 0;
  /** A fresh address per test, since the last-good copies live in module memory. */
  const url = (tag: string) => `https://cal.example.com/private-${tag}-${n++}/basic.ics`;

  const settings = (...urls: string[]): CalendarSettings => provider.parseSettings({ days: 2, feeds: urls.join(" ") });

  test("fetches every feed, names calendars from X-WR-CALNAME, and returns days", async () => {
    const a = url("a");
    const b = url("b");
    const h = harness({ [a]: () => ics("Alpha", "Mum"), [b]: () => ics("Beta") });
    const data = await provider.load!(settings(a, b), h.ctx);
    assert.deepEqual(h.fetched.sort(), [a, b].sort());
    assert.equal(data.days.length, 2);
    const today = data.days[0]!.events;
    assert.deepEqual(today.map((e) => [e.title, e.calendar]), [
      ["Alpha daily", "Mum"],
      ["Beta daily", "Calendar 2"],
    ]);
    assert.deepEqual(data.failedCalendars, []);
  });

  test("zero calendars loads as empty days", async () => {
    const h = harness({});
    const data = await provider.load!(provider.parseSettings({ feeds: "" }), h.ctx);
    assert.equal(data.days.length, 4);
    assert.deepEqual(h.fetched, []);
  });

  test("a failing feed falls back to its last good copy and is reported by name", async () => {
    const a = url("a");
    const b = url("b");
    let bWorks = true;
    const h = harness({
      [a]: () => ics("Alpha"),
      [b]: () => {
        if (!bWorks) throw new Error(`connect ECONNREFUSED while fetching ${b}`);
        return ics("Beta", "Dad");
      },
    });
    const s = settings(a, b);
    await provider.load!(s, h.ctx);
    bWorks = false;
    const data = await provider.load!(s, h.ctx);
    assert.deepEqual(data.days[0]!.events.map((e) => e.title), ["Alpha daily", "Beta daily"]);
    assert.deepEqual(data.failedCalendars, ["Dad"]);
    assert.equal(h.logs.length, 1);
    assert.ok(!h.logs[0]!.includes("private-"), `log leaks the address: ${h.logs[0]}`);
    assert.match(h.logs[0]!, /calendar 2 failed/);
  });

  test("a feed that answers with something other than iCalendar counts as failed", async () => {
    const a = url("a");
    const b = url("b");
    const h = harness({ [a]: () => ics("Alpha"), [b]: () => "<html>Sign in</html>" });
    const data = await provider.load!(settings(a, b), h.ctx);
    assert.deepEqual(data.days[0]!.events.map((e) => e.title), ["Alpha daily"]);
    assert.deepEqual(data.failedCalendars, ["Calendar 2"]);
  });

  test("a feed that never loaded does not blank the others", async () => {
    const a = url("a");
    const b = url("b");
    const h = harness({ [a]: () => ics("Alpha") });
    const data = await provider.load!(settings(a, b), h.ctx);
    assert.deepEqual(data.days[0]!.events.map((e) => e.title), ["Alpha daily"]);
    assert.deepEqual(data.failedCalendars, ["Calendar 2"]);
  });

  test("when every feed fails but each has a good copy, the copies are served", async () => {
    const a = url("a");
    let up = true;
    const h = harness({
      [a]: () => {
        if (!up) throw new Error("timeout");
        return ics("Alpha");
      },
    });
    const s = settings(a);
    await provider.load!(s, h.ctx);
    up = false;
    const data = await provider.load!(s, h.ctx);
    assert.deepEqual(data.days[0]!.events.map((e) => e.title), ["Alpha daily"]);
    assert.deepEqual(data.failedCalendars, ["Calendar 1"]);
  });

  test("a series too long to expand is logged by calendar name, never by address", async () => {
    const a = url("a");
    const feed = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      vevent("UID:tick", "DTSTART:19700101T000000Z", "DURATION:PT1M", "RRULE:FREQ=MINUTELY", "SUMMARY:Tick"),
      vevent("UID:ok", "DTSTART:20200101T120000Z", "DURATION:PT1H", "RRULE:FREQ=DAILY", "SUMMARY:Chores"),
      "END:VCALENDAR",
    ].join("\r\n");
    const h = harness({ [a]: () => feed });
    const data = await provider.load!(provider.parseSettings({ days: 1, calendars: [{ url: a, name: "Household" }] }), h.ctx);
    assert.deepEqual(data.days[0]!.events.map((e) => e.title), ["Chores"]);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0]!, /^Household: a repeating event needs more than/);
    assert.ok(!h.logs[0]!.includes("private-") && !h.logs[0]!.includes("example.com"), `log leaks the address: ${h.logs[0]}`);
  });

  test("throws only when nothing succeeded and some feed has never loaded, without leaking addresses", async () => {
    const a = url("a");
    const b = url("b");
    const h = harness({});
    await assert.rejects(
      () => provider.load!(settings(a, b), h.ctx),
      (err: Error) => /no calendar could be loaded/.test(err.message) && !err.message.includes("private-"),
    );
    assert.ok(h.logs.every((l) => !l.includes("private-")));
  });
});
