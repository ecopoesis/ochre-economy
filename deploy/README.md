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

## Stack settings

Set these as environment variables on each stack (in Komodo: the stack's Environment,
with secrets as `NAME=[[VARIABLE]]`). Staging and production can share the same values.

| Variable | Required | What |
|---|---|---|
| `PORT` | staging only | Host port. Default 8770; give staging 8771. |
| `TIMEZONE` | no | IANA zone. Default `America/New_York`. |
| `LATITUDE`, `LONGITUDE` | yes | Location for weather and alerts. |
| `CALENDAR_URLS` | yes | iCal feed addresses, separated by spaces or commas. **Secret.** |
| `PHOTOS_VOLUME_TYPE`, `_OPTS`, `_DEVICE` | no | Where the photos are. Default: the host folder `/opt/containers/ochre-economy/photos`. |
| `DEFAULT_DASHBOARD` | no | Which dashboard `/` opens once there is more than one. |
| `HTTP_USER_AGENT` | no | Identifies the server to the weather services. |

### Calendar feeds

For each Google calendar: Settings → the calendar → *Integrate calendar* → *Secret address
in iCal format*. Join the addresses with spaces into `CALENDAR_URLS`. Anyone holding an
address can read that calendar, so store it as a secret, not in a file in this repository.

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
