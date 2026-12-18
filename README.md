# ochre-economy

A self-hosted wall display: a photo behind, the family agenda on top, a clock, the weather
and any active weather alerts along the bottom. A Raspberry Pi shows it full screen; a small
server on the home network builds the page.

| Part | What it is | Start here |
|---|---|---|
| [`dashboard/`](dashboard/) | The web server and the page: a grid of independent widgets | [dashboard/README.md](dashboard/README.md) |
| [`pi/`](pi/) | The Raspberry Pi OS image that boots straight into the page | [pi/README.md](pi/README.md) |
| [`deploy/`](deploy/) | Running the server as staging and production stacks, promoting between them, and the management page for calendars and location | [deploy/README.md](deploy/README.md) |

## How the pieces fit

```
 calendars (iCal) ─┐
 weather, alerts  ─┼─►  dashboard server  ─►  https://dash.example.net/d/family  ─►  Pi kiosk ─► display
 photo folder     ─┘    (Docker, staging + production)        (Traefik)              (Chromium)
```

- The **server** does all the fetching. Calendar addresses and other secrets never reach the
  browser, and a feed that is down for an hour shows its last good data instead of a hole.
- The **page** is a CSS grid described by a YAML file, one custom element per widget. Adding a
  widget (solar production, a HomeKit sensor) is two small files and one entry in that YAML;
  nothing in the core changes.
- The **Pi** knows one thing: a URL. It carries no dashboard logic, so everything about the
  display changes by deploying the server. The page reloads itself when a new version is live.

## Try it on a laptop

```
cd dashboard
npm install
cp .env.example .env      # add a calendar address and a folder of photos
npm run dev               # http://localhost:8000
```

## The repository is public

Calendar addresses, wifi passwords, coordinates and real hostnames stay out of it. The server
takes them from its environment; the Pi takes them from a file on its boot partition.
