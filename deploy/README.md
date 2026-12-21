# Deploying the dashboard

The server is one container built from `../dashboard` by the `docker-compose.yml` at the
repository root. It is deployed twice from the same file:

| Stack | Branch | Host port | Example hostname | Who looks at it |
|---|---|---|---|---|
| `ochre-economy` | `production` | 8770 | `dash.example.net` | the display on the wall |
| `ochre-economy-staging` | `main` | 8771 | `dash-staging.example.net` | you, in a browser tab |

Work lands on `main` and shows up on staging. When it looks right, `deploy/promote.sh`
moves `production` up to `main`. The wall display reloads itself within 30 seconds of the
production stack redeploying, and only if the new version can serve its dashboard: a bad
deploy leaves the old page on screen.

## Day-to-day settings: the management page

Calendars, the house's location, the time zone, units, how many days of agenda and how long
each photo stays up are edited on the management page: the hostname given to the production
stack as `MANAGEMENT_HOST` (see Hostnames below). Saving takes effect on every screen within
a minute; no deploy is involved.

What is saved lives in `settings.json` in a host folder, `/opt/containers/ochre-economy/data`
by default, which **both stacks mount**: staging and production always show the same
calendars, and one page manages both. Create the folder before the first deploy, writable by
uid 1000. Back it up if you care about not re-pasting calendar addresses.

There is no login. Like the other admin pages on a home network it relies on not being
reachable from outside. Against other websites open in a household browser, the server
answers management requests only under `MANAGEMENT_HOST` (or `localhost`), refuses writes
that come from another site, and will not load inside a frame. A saved calendar address is
never sent back to the browser.

## Stack settings

Set these as environment variables on each stack (in Komodo: the stack's Environment,
with secrets as `NAME=[[VARIABLE]]`). Staging and production can share the same values.

| Variable | Required | What |
|---|---|---|
| `PORT` | staging only | Host port. Default 8770; give staging 8771. |
| `TIMEZONE` | no | IANA zone. Default `America/New_York`. |
| `MANAGEMENT_HOST` | production | The one hostname the management page answers on, e.g. `dash-management.example.net`. Leave it unset on staging. |
| `BIND_ADDRESS` | no | Host address the port is published on. Default: all. |
| `DATA_VOLUME_DEVICE` | no | Host folder for saved settings. Default `/opt/containers/ochre-economy/data`. |
| `LATITUDE`, `LONGITUDE` | no | Starting location, until one is saved on the management page. |
| `ALERT_ZONES` | no | Starting extra weather-alert zones (NWS zone codes separated by spaces), until saved on the management page. |
| `CALENDAR_URLS` | no | Starting calendars (addresses separated by spaces or commas), until the list is saved on the management page. **Secret.** |
| `PHOTOS_VOLUME_TYPE`, `_OPTS`, `_DEVICE` | no | Where the photos are. Default: the host folder `/opt/containers/ochre-economy/photos`. |
| `DEFAULT_DASHBOARD` | no | Which dashboard `/` opens once there is more than one. |
| `HTTP_USER_AGENT` | no | Identifies the server to the weather services. |

### Calendar feeds

For each Google calendar: Settings → the calendar → *Integrate calendar* → *Secret address
in iCal format*. Paste it into *Add a calendar* on the management page, which checks that it
works before adding it. Anyone holding an address can read that calendar, so it never belongs
in a file in this repository.

### Photos

Any folder of JPEG, PNG or WebP files, subfolders included. The server resizes each one
for the screen and caches the result, so originals can be full size. Two ways to supply it:

- **A folder on the Docker host** (default): create `/opt/containers/ochre-economy/photos`
  and copy files in.
- **A share on a NAS**, so photos can be dropped in from any computer:

  ```
  PHOTOS_VOLUME_TYPE=nfs4
  PHOTOS_VOLUME_OPTS=addr=<nas address>,nfsvers=4.2,ro,soft
  PHOTOS_VOLUME_DEVICE=:/<export path>
  ```

  The container runs as uid 1000 and only needs read access.

New photos appear within a minute or two; no restart needed.

## Creating the stacks in Komodo

For each row of the table above, create a Stack on the Docker host:

1. Source: this git repository, the branch from the table, compose file `docker-compose.yml`
   at the repository root.
2. Environment: the variables above.
3. Turn auto-pull **off** (the image is built from source, there is nothing to pull) and
   deploy with build.
4. Optional: add the stack's webhook to the GitHub repository so a push to its branch
   redeploys it. Without it, press Deploy after pushing or promoting.

## Hostnames (Traefik)

Add one router and service per stack to the Traefik container's labels, pointing at the
host port, then deploy Traefik and create DNS records for the two names:

```yaml
traefik.http.routers.dash.rule: Host(`dash.example.net`)
traefik.http.routers.dash.service: dash
traefik.http.services.dash.loadbalancer.server.url: http://<docker host>:8770

traefik.http.routers.dash-staging.rule: Host(`dash-staging.example.net`)
traefik.http.routers.dash-staging.service: dash-staging
traefik.http.services.dash-staging.loadbalancer.server.url: http://<docker host>:8771

# The management page: the production server under a name of its own
# (set MANAGEMENT_HOST=dash-management.example.net on the production stack).
traefik.http.routers.dash-management.rule: Host(`dash-management.example.net`)
traefik.http.routers.dash-management.service: dash
```

The kiosk's `DASHBOARD_URL` (see `../pi/README.md`) is then `https://dash.example.net/d/family`.

## Promoting

```
deploy/promote.sh
```

Lists the commits about to ship, refuses if GitHub checks on `main` have not passed
(`--skip-ci` overrides), and fast-forwards `production`. It never force-pushes. Then deploy
the production stack (or let its webhook do it).

To roll back, redeploy the production stack from the previous commit in Komodo, fix `main`,
and promote again.

## More than one dashboard

Every `*.yaml` in `dashboard/dashboards/` is a dashboard, served at `/d/<file name>`. A
second display (an office, a kitchen tablet) is a second file and a second kiosk URL on the
same two stacks. Staging and production are about the *code and layout version*; dashboards
are about *which screen*. To try a layout change without touching what is on the wall, edit
the file on `main` and look at it on staging.
