# Raspberry Pi kiosk image

This is a custom Raspberry Pi OS image for the wall display. It boots straight
into full-screen Chromium showing the dashboard and keeps itself updated. It
also repairs its own wifi, turns the screen off and on at set times, and
survives hard power cuts.

- Base: Raspberry Pi OS Lite 64-bit, release 2026-12-16 (Debian 13 "trixie",
  kernel 6.18). It is pinned by URL and SHA-256 in
  [`.github/workflows/pi-image.yml`](../.github/workflows/pi-image.yml).
- Build tool: [CustoPiZer](https://github.com/OctoPrint/CustoPiZer). It mounts
  the official image and runs [`image/scripts/01-ochre-kiosk`](image/scripts/01-ochre-kiosk)
  in a chroot.
- Display stack: no desktop. `labwc` (Wayland compositor) runs on tty1 as the
  unprivileged `kiosk` user, and Chromium runs in `--kiosk` mode inside it.
- Hardware: Raspberry Pi 4 or 5 (64-bit). Other 64-bit models should work but
  are untested.

## Contents

| Path | Purpose |
| --- | --- |
| `ochre-kiosk.conf.example` | Per-device settings template (copy to the boot partition) |
| `flash.sh` | macOS: write an image to an SD card and add the config |
| `image/config.local` | CustoPiZer settings (root filesystem resize) |
| `image/scripts/01-ochre-kiosk` | Build script run inside the image chroot |
| `image/scripts/files/rootfs/` | Files copied into the image as-is |
| `tests/run.sh` | shellcheck, syntax checks and unit tests (also run in CI) |

## Build

Building happens in GitHub Actions on a free arm64 runner (`ubuntu-24.04-arm`),
so the chroot runs natively, without emulation. It takes roughly 20 to 40
minutes.

- **Test build:** Actions, then `pi-image`, then *Run workflow*. When it
  finishes, download the `ochre-kiosk-dev-<sha>` artifact. It holds the
  `.img.xz` file and its `.sha256` checksum.
- **Release:** push a tag such as `pi-v1.0.0`. The image is attached to a
  GitHub release named after the tag.
- **Pull requests** that touch `pi/**` run only `pi/tests/run.sh`, which takes
  seconds. A full image build is too slow to run on every PR.

### Local build (optional, needs Docker)

```sh
mkdir -p build
curl -fLO https://downloads.raspberrypi.com/raspios_lite_arm64/images/raspios_lite_arm64-2026-12-16/2026-12-16-raspios-trixie-arm64-lite.img.xz
echo "2e140981dbf6fd89b1eaae434229b35cd263a25347a95d7bd87021fcf7da970f  2026-12-16-raspios-trixie-arm64-lite.img.xz" | shasum -a 256 -c -
xz -dc 2026-12-16-raspios-trixie-arm64-lite.img.xz > build/input.img
docker run --rm --privileged \
  -v "$PWD/build:/CustoPiZer/workspace" \
  -v "$PWD/pi/image/scripts:/CustoPiZer/workspace/scripts" \
  -v "$PWD/pi/image/config.local:/CustoPiZer/config.local" \
  ghcr.io/octoprint/custopizer@sha256:43f7845d7bb7ad9653bf42535b8af68ce0bdcab1a1db477d8c9fcad9716257c3
# result: build/output.img
```

On an x86 host the chroot runs under qemu, which makes the build several
times slower.

### Updating the base image

Get the new file name, URL and SHA-256 from
<https://www.raspberrypi.com/software/operating-systems/> (Raspberry Pi OS
Lite, 64-bit). Update the three `BASE_IMAGE_*` values in the workflow and the
release date at the top of this README. The `.sha256` file published next to
each image on `downloads.raspberrypi.com` holds the same checksum.

## Flash

### With `flash.sh` (macOS)

```sh
cp pi/ochre-kiosk.conf.example pi/ochre-kiosk.conf   # git-ignored
$EDITOR pi/ochre-kiosk.conf
pi/flash.sh                                          # lists external disks
pi/flash.sh -c pi/ochre-kiosk.conf ~/Downloads/ochre-kiosk-1.0.0.img.xz disk4
```

`flash.sh` refuses internal disks, virtual disks, the disk holding the
running system, and any disk larger than an SD card could be. The one
internal disk it accepts is a card in a Mac's built-in SD slot, which macOS
reports as internal. Before writing, it shows the disk's name, size and
partitions, and you must type the disk name to go ahead. It checks the config
first and prints any line the Pi would ignore. If a `.sha256` file sits next
to the image, it verifies the checksum. It then writes with `dd` (asks for
your sudo password), remounts the card, copies the config to the boot
partition as `ochre-kiosk.conf`, and ejects.

### With Raspberry Pi Imager

1. *Choose OS*, then *Use Custom*, and pick the `.img.xz` file.
2. Choose the SD card.
3. When Imager offers **OS customisation, choose "No"**. This image ignores
   Imager's settings: it has cloud-init disabled and takes all settings from
   `ochre-kiosk.conf`.
4. When writing is done, take the card out and put it back in. Copy your
   `ochre-kiosk.conf` to the `bootfs` volume, then eject it.

## Configure

All per-device settings live in one file, `ochre-kiosk.conf`, on the FAT boot
partition. On the running Pi that is `/boot/firmware/ochre-kiosk.conf`. Every
key is documented in [`ochre-kiosk.conf.example`](ochre-kiosk.conf.example).

To change a setting, edit the file and reboot. You can edit it from a Mac with
the card in a reader, or on the Pi with
`sudo nano /boot/firmware/ochre-kiosk.conf`.

At every boot, `ochre-config.service` applies the file before the network,
ssh and the kiosk start:

| Key | Effect |
| --- | --- |
| `DASHBOARD_URL` | Page Chromium opens (must be `http://` or `https://`) |
| `WIFI_SSID`, `WIFI_PSK` | NetworkManager connection `ochre-wifi` (empty SSID: connection removed, ethernet only) |
| `WIFI_COUNTRY` | Wifi regulatory domain (`iw reg set` and the kernel command line) |
| `HOSTNAME` | `/etc/hostname`, `/etc/hosts`, mDNS name `HOSTNAME.local` |
| `TIMEZONE` | `/etc/localtime` |
| `ROTATE` | Output transform 0/90/180/270, applied by kanshi (also re-applied when the monitor is plugged in later) |
| `SCALE` | Chromium `--force-device-scale-factor` |
| `SCREEN_OFF`, `SCREEN_ON` | Display power schedule (both empty: always on) |
| `SSH_AUTHORIZED_KEY` | Public key for the `admin` user; empty disables ssh |

How the file is handled:

- **Safe parsing.** The file is never sourced. Each line must be `KEY=value`
  with a known key, and each value must match a strict pattern. A line that
  breaks these rules is skipped and logged, and the rest of the file still
  applies. Windows/Mac line endings and a UTF-8 BOM are accepted.
- **Idempotent.** Files are only rewritten when their content changes, so an
  unchanged config writes nothing to the card.
- **Missing file.** If the file is missing, the device keeps its current
  settings. The last applied kiosk settings are stored in
  `/etc/ochre-kiosk/kiosk.conf`.
- **Plain-text password.** The wifi password sits in plain text on the boot
  partition, as with Imager's own config files. Anyone who has the SD card can
  read it.
- **WPA-Personal only.** Wifi supports WPA/WPA2-Personal (and WPA3 transition
  mode) or open networks. Hidden SSIDs and WPA-Enterprise are not supported.

## Operate

```sh
ssh admin@ochre-kiosk.local          # needs SSH_AUTHORIZED_KEY
```

The `admin` user has no password. It can only log in with the ssh key, and it
has passwordless sudo. There is no console login, so without a key, recovery
means editing `ochre-kiosk.conf` on the card.

| Task | Command |
| --- | --- |
| Kiosk logs (labwc, Chromium) | `journalctl -u ochre-kiosk -f` |
| Config apply log | `journalctl -u ochre-config -b` |
| Network watchdog log | `journalctl -u ochre-netwatch` |
| Update log | `journalctl -u apt-daily-upgrade`, `/var/log/unattended-upgrades/` |
| Restart the browser | `sudo systemctl restart ochre-kiosk` |
| Screen off / on / per schedule | `sudo ochre-screen off`, `sudo ochre-screen on`, `sudo ochre-screen auto` |
| Screen schedule timers | `systemctl list-timers 'ochre-*'` |
| Force an update now | `sudo apt update && sudo unattended-upgrade -v` (add `-d` for debug output) |
| Full manual upgrade | `sudo apt update && sudo apt full-upgrade` |
| Re-apply the config without rebooting | `sudo systemctl restart ochre-config ochre-kiosk` (hostname/wifi changes are cleanest with a reboot) |
| Image version | `cat /etc/ochre-kiosk/image-release` |

The journal lives in RAM only (see power-cut tolerance below), so logs from
before the last reboot are gone. To keep logs while you investigate a
problem, set `Storage=persistent` in
`/etc/systemd/journald.conf.d/50-ochre-kiosk.conf` and run
`sudo systemctl restart systemd-journald`. Revert it afterwards.

## How it works

### Kiosk

- **Session.** `ochre-kiosk.service` runs `labwc -S kiosk-session` on tty1 as
  the `kiosk` user, in a logind session (PAM service `ochre-kiosk`). That
  gives labwc the display and input devices without root.
- **Restarts.** Chromium is the session process. If it exits, labwc exits,
  and systemd restarts the service after 5 s with no retry limit. The same
  happens if labwc itself crashes.
- **Splash page.** Chromium starts on a local splash page
  (`/usr/share/ochre-kiosk/splash.html`). Meanwhile the session script polls
  `DASHBOARD_URL` with curl. When the dashboard answers without an HTTP
  error, the page navigates to it. If the network is down at boot, the page
  keeps waiting and shows what it is waiting for, including the IP address
  once it has one.
- **Clean profile.** The Chromium profile, cache, shader cache and `$HOME`
  are in `/run/user/<uid>`, a tmpfs. Every start is a clean first run, so
  there is no "restore pages" prompt and nothing on disk to corrupt.
- **No prompts.** Prompts are suppressed with flags (`--no-first-run`,
  `--password-store=basic` for no keyring prompt, `--noerrdialogs`,
  `--hide-crash-restore-bubble`, `--check-for-update-interval`). Managed
  policy in `/etc/chromium/policies/managed/ochre-kiosk.json` turns off
  translate, the password manager, sign-in, notifications and the
  default-browser check.
- **Cursor.** The pointer is parked in a corner and hidden when Chromium's
  window opens (labwc window rule), and hidden while idle.
- **Blanking.** Nothing in the stack blanks the screen. The console has
  `consoleblank=0`, and only the schedule turns the display off.
- **Nightly restart.** `ochre-kiosk-restart.timer` restarts labwc and
  Chromium every night at 04:15, so a long-running renderer cannot build up
  state.

Why labwc and not cage: both are wlroots kiosk-capable compositors. labwc was
chosen for three reasons:

- **Maintained for the Pi.** It is Raspberry Pi OS's own desktop compositor,
  and Raspberry Pi maintain the build in their archive (0.20.2). cage is a
  Debian backport.
- **Screen sleep and rotation.** It implements both
  `wlr-output-management` (wlr-randr, kanshi rotation) and
  `wlr-output-power-management`. The latter (wlopm) is what makes the monitor
  sleep, and labwc's documentation recommends it over disabling outputs.
  cage's changelog documents only output management.
- **Cursor hiding.** It has `HideCursor`/`WarpCursor` actions and window
  rules to apply them automatically.

### Screen schedule

- **Timers.** `ochre-apply-config` generates `ochre-screen-off.timer` and
  `ochre-screen-on.timer` into `/run/systemd/system` at every boot, so they
  always match the config and never go stale. A third timer
  (`OnClockChange`/`OnTimezoneChange`) re-checks the state when the clock
  jumps, for example when NTP corrects the time after a power cut. All three
  timers run `ochre-screen auto`.
- **State, not toggles.** `ochre-screen auto` works out the state the
  schedule wants *now* and applies it with `wlopm --off '*'` or `--on '*'`.
  The off period may span midnight. The kiosk session runs the same command
  at every start, so a reboot or kiosk restart during the night comes back
  with the screen off.
- **Output stays in place.** wlopm powers the HDMI output down without
  removing it from the layout. The monitor sees no signal and sleeps, and
  Chromium keeps running at its normal size.

### Network watchdog

`ochre-netwatch.timer` runs every 2 minutes, starting 5 minutes after boot.
A check passes if the default gateway answers ping. For routers that drop
ping, it also passes if the dashboard server answers HTTP. The internet is
never checked, so an ISP outage triggers nothing. On consecutive failed
checks it escalates:

| Failures | Action |
| --- | --- |
| 2 | `nmcli connection up ochre-wifi` |
| 4 | Wifi radio off and on |
| 6 | Restart NetworkManager |
| 10+ | Reboot, but only once uptime exceeds a backoff (20 min, 1 h, 3 h, then 12 h for each consecutive watchdog reboot without recovery) |

A dead router therefore causes at most a few reboots a day, not a reboot
loop. The backoff is based on uptime, not the clock, so it works without
network time. When the network comes back after an outage, the kiosk is
restarted, which sends the splash page back to the dashboard instead of
leaving an error page up.

Other wifi hardening:

- Power saving is disabled for every wifi connection (NetworkManager
  `wifi.powersave=2`).
- The `ochre-wifi` connection retries forever (`autoconnect-retries=0`).
- Wifi is rfkill-unblocked at every boot.

### Watchdogs

- **Hardware watchdog.** `dtparam=watchdog=on` exposes the SoC watchdog.
  systemd feeds it (`RuntimeWatchdogSec=14s`), and the board resets if the
  kernel or PID 1 hangs. Shutdown and reboot are also guarded
  (`RebootWatchdogSec=2min`).
- **Kernel panics.** `kernel.panic=10` and `kernel.panic_on_oops=1`: reboot
  10 s after a panic or oops instead of freezing.

### Auto-update

`unattended-upgrades` runs nightly:

- **Schedule.** Package lists refresh at 01:30 and upgrades install at 02:30,
  each with a random delay. If an upgrade needs a reboot (kernel, firmware,
  libc), the Pi reboots at 03:30.
- **Origins.** Upgrades come from Debian (`trixie`, `trixie-updates`,
  `trixie-security`) and the Raspberry Pi archive (origin
  `Raspberry Pi Foundation`, codename `trixie`). The RPi archive ships the
  kernel, firmware, labwc and **Chromium**. Its `chromium` package has
  epoch 1 (`1:156…+rpt1`), so it always wins over Debian's own build.
- **Power-cut recovery.** Before each run, `dpkg --configure -a` finishes any
  install that a power cut interrupted.
- **Missed runs.** apt's timers are persistent. If the Pi was powered off at
  02:30, the run happens shortly after the next boot.

### Power-cut tolerance

- Chromium profile and cache on tmpfs, as described above.
- `journald` `Storage=volatile`: no log writes to the card.
- Root mounted `noatime` (stock). The boot partition is mounted
  `noatime,flush` and is only written when the config actually changes the
  kernel command line (a new `WIFI_COUNTRY`).
- `fsck.repair=yes` on the kernel command line: fsck repairs the root
  filesystem at boot without asking.
- Upgrades run one package at a time (`MinimalSteps`), and interrupted dpkg
  runs are finished automatically.
- `/tmp` is a tmpfs (Debian 13 default). Swap is zram (Raspberry Pi OS
  default), never a swap file on the card.
- The splash page and network watchdog mean nothing needs a person after an
  unclean boot.

The remaining risk is a power cut during an upgrade that writes the boot
partition (kernel or firmware) or during an EEPROM update. Upgrades run at
02:30 to 03:30, so keep any smart-switch power-off outside 01:30 to 04:30
(see below).

#### Read-only root?

A read-only root with a RAM overlay (`raspi-config` → Performance → Overlay
file system, which uses `overlayroot` in the initramfs) would make power cuts
essentially harmless. However, every upgrade would land in RAM and vanish at
the next reboot, which defeats auto-update. That is why it is not built in.

A clean way to have both is a nightly maintenance boot:

1. The overlay is enabled by default.
2. A timer at about 02:00 sets a flag on the boot partition that disables
   the overlay for the next boot (removes `overlayroot` from `cmdline.txt`),
   then reboots.
3. On that writable boot, `unattended-upgrades` runs, and a hook re-enables
   the overlay and reboots.

A power cut can then only hurt during that one window. The cost is two extra
reboots per night and some logic around failed upgrades, so it is worth
adding only if the measures above turn out not to be enough.

## Replacing the nightly smart-switch power cut

The old DAKboard device needed a nightly power cut to stay healthy and to
darken the screen. This image does both in software:

1. Set the dark period in `ochre-kiosk.conf`, e.g. `SCREEN_OFF=23:00` and
   `SCREEN_ON=06:30`, and reboot. The monitor gets no signal at night and
   sleeps.
2. The rest of the nightly reset is already built in: Chromium and labwc
   restart at 04:15, the network watchdog repairs wifi, and updates (with a
   reboot when needed) run between 01:30 and 03:30.
3. **While the smart switch is still in place,** schedule its off period
   outside 01:30 to 04:30 so it never cuts power during an upgrade. Or simply
   move its off time to match `SCREEN_OFF`. The image survives the cuts
   either way. Each cold boot shows the splash page until the dashboard
   answers, then restores the scheduled screen state.
4. After a week or two without the switch, check `uptime` and
   `journalctl -u ochre-netwatch` over ssh for repairs. Then retire the
   switch, or set it to always on.

If the monitor shares the switched socket, cutting power to the monitor
alone still works. The Pi keeps running, and kanshi re-applies the rotation
when the monitor comes back.

## Unverified

The image has not yet been built or booted. The following need a real build
or real hardware:

- **CustoPiZer on the arm64 runner.** The full build has not been run:
  CustoPiZer on `ubuntu-24.04-arm` (Docker, loop devices, root resize), the
  package install, and the final image size.
- **Screen schedule.** That `wlopm --off '*'` puts the Dell monitor to sleep
  and `--on` wakes it under labwc 0.20 on a Pi 4/5.
- **Cursor hiding.** That labwc runs window-rule actions when Chromium's
  window opens, which is what hides the cursor with no mouse attached. Also
  whether labwc 0.20.2 supports the `<mouse><hideCursor>` option.
- **Rotation.** kanshi's `output *` matching for rotation, and which of
  90/270 suits the monitor's mounting.
- **Splash page under Linux Chromium.** Loading the `file://` status script
  from the splash page was tested in desktop Chrome on macOS, not in
  Chromium on Linux.
- **NetworkManager.** That `nmcli --offline` output is byte-identical
  between boots (it should be, given the fixed UUID), and that NM picks up
  the keyfile on the same boot.
- **Hardware watchdog.** `RuntimeWatchdogSec=14s` with `bcm2835-wdt` on both
  Pi 4 and Pi 5.
- **Chromium at 4K.** Chromium GPU acceleration and memory use at 4K with
  `SCALE=2`. A Pi 4 drives 4K at 30 Hz unless `hdmi_enable_4kp60=1` is added
  to `config.txt` (more heat, rarely needed for a dashboard).
- **Unattended upgrades.** That `unattended-upgrade --dry-run -d` on the
  device lists the Raspberry Pi origin as allowed.
