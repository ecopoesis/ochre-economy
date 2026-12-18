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

### Over ssh, without removing the card (Raspberry Pi 5)

For a Pi that is awkward to reach and already runs some Linux you can ssh into as root:
replacing another kiosk OS, or reinstalling this one. This was done once by hand, to replace
a vendor kiosk OS on a wall-mounted Pi 5; there is no script, so treat the commands as a
worked example and read each one before running it.

The idea is to never bet the display on an untested boot:

1. **Trial-boot the new OS from RAM.** The Pi 5 bootloader can boot once from an alternative
   configuration (`tryboot.txt`) and return to the normal one on the next reboot. The trial
   loads the whole root filesystem into memory, so the card's installed system is untouched.
   If the trial never appears on the network, a power cycle brings the old system back.
2. **Write the card from the running trial.** Because the trial runs from memory, the card
   is idle and can be overwritten safely, verified, and given its config file.

It needs a Pi 5 with 8 GB of RAM (the unpacked system is about 3 GB and the compressed
image another 0.8 GB, all held in memory), root over ssh on the current system, and someone
able to cut the power if a trial hangs.

**Stage the trial** on the current system, as root, in a work folder on the card's root
partition (`W`). `ochre-kiosk.conf` is the config you would otherwise copy to the boot
partition, with `SSH_AUTHORIZED_KEY` set: it is your only way in.

```sh
W=/home/<user>/ochre; cd "$W"
xz -dkc ochre-kiosk-*.img.xz > ochre.img
L=$(losetup -Pf --show -r ochre.img)
mkdir -p /mnt/ob /mnt/or
mount -o ro "${L}p1" /mnt/ob                # the image's boot partition
mount -o ro,noload "${L}p2" /mnt/or         # the image's root partition

# A copy of the root filesystem, adapted to run from RAM.
cp -a /mnt/or trialroot
printf 'proc /proc proc defaults 0 0\n/dev/mmcblk0p1 /boot/firmware vfat ro,noatime 0 0\n' > trialroot/etc/fstab
ln -sf /dev/null trialroot/etc/systemd/system/rpi-resize.service
ln -sf /dev/null trialroot/etc/systemd/system/rpi-resize-swap-file.service
tar --format=gnu --numeric-owner -C trialroot -cf trial-root.tar . && rm -rf trialroot

# A boot script for the initramfs that unpacks that copy into a RAM disk.
mkdir -p addon/scripts
cat > addon/scripts/ochre <<'SCRIPT'
. /scripts/local
ochre_fail() {
	echo "ochre trial: $1; rebooting to the installed system in 15s"
	sleep 15
	busybox reboot -f || echo b > /proc/sysrq-trigger
}
mountroot() {
	i=0
	while [ ! -b /dev/mmcblk0p2 ] && [ "$i" -lt 120 ]; do sleep 0.5; i=$((i + 1)); done
	mkdir -p /sd
	mount -t ext4 -o ro,noload /dev/mmcblk0p2 /sd || ochre_fail "could not read the SD card"
	mount -t tmpfs -o size=6g,mode=0755 tmpfs "${rootmnt}" || ochre_fail "could not create the RAM disk"
	tar -xf /sd/home/<user>/ochre/trial-root.tar -C "${rootmnt}" || ochre_fail "could not unpack the system"
	umount /sd
}
SCRIPT
chmod 755 addon/scripts/ochre
(cd addon && find . | cpio -o -H newc -R 0:0 | gzip -9) > addon.cpio.gz

# Boot files beside the installed system's own, which are not modified.
FW=/boot/firmware
mkdir "$FW/ochre"
cp /mnt/ob/kernel_2712.img /mnt/ob/bcm2712*.dtb "$FW/ochre/"
cp -r /mnt/ob/overlays "$FW/ochre/"
cat /mnt/ob/initramfs_2712 addon.cpio.gz > "$FW/ochre/initramfs_2712"   # a second archive appended to the stock one
echo "console=tty1 boot=ochre rootwait loglevel=5 consoleblank=0 panic=20" > "$FW/ochre/cmdline.txt"
{ cat /mnt/ob/config.txt; printf '\n[all]\nos_prefix=ochre/\n'; } > "$FW/tryboot.txt"
cp ochre-kiosk.conf "$FW/ochre-kiosk.conf"
umount /mnt/ob /mnt/or; losetup -D; sync

reboot "0 tryboot"
```

Within a minute or two the kiosk should be on screen and `ssh admin@<address>` should work.
If the screen shows the "waiting for network" page, wifi is the problem; the trial keeps no
logs across a reboot, so have it write diagnostics to the card if you need to know why.
Power-cycle to return to the installed system and try again.

**Install from the running trial.** Copy the compressed image into the trial's memory
(`scp ... admin@<address>:new.img.xz`), check its checksum, then as root:

```sh
IMG=/home/admin/new.img.xz; DEV=/dev/mmcblk0
cp /boot/firmware/ochre-kiosk.conf /run/ochre-kiosk.conf.keep
umount /boot/firmware
BYTES=$(xz -l --robot "$IMG" | awk '$1=="totals"{print $5}')
SUM=$(xz -dc "$IMG" | tee >(dd of="$DEV" bs=4M conv=fsync status=none) | sha256sum | cut -d' ' -f1)
sync
[ "$SUM" = "$(head -c "$BYTES" "$DEV" | sha256sum | cut -d' ' -f1)" ] || echo "VERIFY FAILED: do not reboot"
blockdev --rereadpt "$DEV"
mount "${DEV}p1" /mnt && cp /run/ochre-kiosk.conf.keep /mnt/ochre-kiosk.conf && sync && umount /mnt
systemctl reboot
```

Run it under `nohup` (or `tmux`) so a dropped connection cannot stop it halfway, and do not
reboot unless the verification passed: while the trial is still running you can simply
write the card again.

Things that went wrong the first time:

- **Files in `/dev/shm` vanish when you log out.** systemd-logind removes a user's
  shared-memory files when their last session ends, so an image copied there over scp was
  gone before the install started. Put it in the home directory (also RAM in the trial).
- **The stock image keeps wifi switched off until a country is set**, in NetworkManager's
  own state file as well as rfkill. `ochre-apply-config` now turns both on; an image built
  before that fix boots to "waiting for network" forever.
- **The stock initramfs has no `reboot` command**, hence `busybox reboot -f` in the boot
  script's failure path.
- **The first choice of `ROTATE` was upside down.** The trial is the cheap place to find
  that out.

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
| `ROTATE` | Output transform 0/90/180/270, applied by kanshi (also re-applied when the monitor is plugged in later). For a portrait monitor it is 90 or 270 depending on which way it was turned; if the picture is upside down, use the other |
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

## Verified and unverified

Built in CI and installed on one device: a Raspberry Pi 5 (8 GB), wifi only, driving a 4K
monitor in portrait on the second HDMI port.

Seen working there:

- The CI build (CustoPiZer on `ubuntu-24.04-arm`), and the first boot from the card,
  including the root filesystem growing to fill it.
- Wifi from `ochre-kiosk.conf` on the first boot, about 50 seconds from power-on to
  reachable over ssh.
- labwc and Chromium at 3840x2160, 60 Hz, `SCALE=2`; the splash page handing over to the
  dashboard under Linux Chromium.
- Rotation through kanshi. For that portrait mounting `ROTATE=270` was right and 90 was
  upside down; if yours is upside down, use the other one.
- `ochre-screen off` and `on` switching the HDMI output off and on, and the schedule timers
  being created from the config without a reboot.

Still not confirmed:

- **Monitor standby.** That the monitor really sleeps while the output is off, rather than
  showing a black or "no signal" picture.
- **Cursor hiding.** That labwc runs window-rule actions when Chromium's window opens,
  which is what hides the cursor with no mouse attached.
- **Hardware watchdog.** `RuntimeWatchdogSec=14s` with the Pi's watchdog on Pi 4 and Pi 5.
- **Unattended upgrades.** That `unattended-upgrade --dry-run -d` on the device lists the
  Raspberry Pi origin as allowed, and a full night of update, reboot and browser restart.
- **Network watchdog.** Recovery from a real wifi outage.
- **Raspberry Pi 4.** Never booted on one. A Pi 4 drives 4K at 30 Hz unless
  `hdmi_enable_4kp60=1` is added to `config.txt` (more heat, rarely needed for a dashboard).
