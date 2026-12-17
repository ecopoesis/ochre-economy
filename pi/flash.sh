#!/bin/bash
# Write an ochre kiosk image to an SD card on macOS and drop the per-device
# config onto its boot partition.
#
#   pi/flash.sh                                   list candidate disks
#   pi/flash.sh [-c ochre-kiosk.conf] IMAGE DISK  flash IMAGE to DISK
#
# IMAGE is a .img or .img.xz file. DISK is a whole disk such as disk4 or
# /dev/disk4 (see the list). Internal, virtual and system disks are refused,
# and you must type the disk name to confirm. Requires sudo for the write.

set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
COMMON=$HERE/image/scripts/files/rootfs/usr/local/lib/ochre-kiosk/common.sh

die() {
	printf 'flash.sh: %s\n' "$*" >&2
	exit 1
}

usage() {
	sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//' >&2
	exit 2
}

plist_get() {
	# plist_get DISK KEY -> value, or empty if the key is absent
	diskutil info -plist "$1" | plutil -extract "$2" raw -o - - 2>/dev/null || true
}

list_disks() {
	echo "External physical disks:"
	diskutil list external physical || true
	echo "(A card in a Mac's built-in SD slot is listed by 'diskutil list physical'.)"
	echo
	echo "Run again with: pi/flash.sh [-c ochre-kiosk.conf] IMAGE diskN"
}

[ "$(uname -s)" = Darwin ] || die "this script is for macOS"

config=""
while getopts "c:h" opt; do
	case $opt in
	c) config=$OPTARG ;;
	*) usage ;;
	esac
done
shift $((OPTIND - 1))

if [ $# -eq 0 ]; then
	list_disks
	exit 0
fi
[ $# -eq 2 ] || usage
image=$1
disk=${2#/dev/}
disk=${disk#r}

[ -f "$image" ] || die "image not found: $image"
case $image in
*.img | *.img.xz) ;;
*) die "image must be a .img or .img.xz file" ;;
esac
if [ -n "$config" ]; then
	[ -f "$config" ] || die "config not found: $config"
fi

# --- Check the target disk ------------------------------------------------
[[ $disk =~ ^disk[0-9]+$ ]] || die "DISK must be a whole disk like disk4, not a partition ($disk)"
diskutil info "$disk" >/dev/null 2>&1 || die "no such disk: $disk"

[ "$(plist_get "$disk" WholeDisk)" = true ] || die "$disk is not a whole disk"
protocol=$(plist_get "$disk" BusProtocol)
if [ "$(plist_get "$disk" Internal)" != false ]; then
	# A Mac's built-in SD slot reports Internal=true; allow only that case.
	if [ "$protocol" != "Secure Digital" ] || [ "$(plist_get "$disk" RemovableMedia)" != true ]; then
		die "$disk is an internal disk; refusing"
	fi
fi
[ "$(plist_get "$disk" VirtualOrPhysical)" != Virtual ] || die "$disk is a virtual disk (APFS container or disk image); refusing"
root_disk=$(diskutil info -plist / | plutil -extract ParentWholeDisk raw -o - - 2>/dev/null || true)
[ "$disk" != "$root_disk" ] || die "$disk holds the running system; refusing"

size_bytes=$(plist_get "$disk" TotalSize)
size_gb=$(awk -v b="${size_bytes:-0}" 'BEGIN { printf "%.1f", b / 1e9 }')
media=$(plist_get "$disk" MediaName)
if [ "${size_bytes:-0}" -gt 1100000000000 ]; then
	die "$disk is ${size_gb} GB, larger than any SD card; refusing"
fi

# --- Check the config before touching anything ---------------------------
if [ -n "$config" ] && [ -f "$COMMON" ]; then
	# shellcheck source=image/scripts/files/rootfs/usr/local/lib/ochre-kiosk/common.sh
	. "$COMMON"
	warnings=$(ochre_parse_config "$config" 2>&1 >/dev/null) || die "cannot read $config"
	if [ -n "$warnings" ]; then
		printf 'Problems in %s (these lines will be ignored on the device):\n%s\n' "$config" "$warnings"
	fi
	ochre_parse_config "$config" 2>/dev/null
	[ -n "${CFG_DASHBOARD_URL:-}" ] || echo "Warning: DASHBOARD_URL is not set."
	if [ -n "${CFG_WIFI_SSID:-}" ] && [ -z "${CFG_WIFI_COUNTRY:-}" ]; then
		echo "Warning: WIFI_COUNTRY is not set; the Pi keeps wifi off until it is."
	fi
fi

# --- Confirm --------------------------------------------------------------
echo
echo "About to ERASE this disk and write the image to it:"
echo
printf '  Disk:     /dev/%s\n' "$disk"
printf '  Name:     %s\n' "${media:-unknown}"
printf '  Size:     %s GB\n' "$size_gb"
printf '  Bus:      %s\n' "${protocol:-unknown}"
printf '  Image:    %s\n' "$image"
printf '  Config:   %s\n' "${config:-none (add ochre-kiosk.conf to the boot partition yourself)}"
echo
diskutil list "$disk" | sed 's/^/  /'
echo
printf 'Type the disk name (%s) to continue, anything else aborts: ' "$disk"
read -r answer
[ "$answer" = "$disk" ] || die "aborted"

# --- Write ----------------------------------------------------------------
sha_file=$image.sha256
if [ -f "$sha_file" ]; then
	echo "Verifying checksum..."
	(cd "$(dirname "$image")" && shasum -a 256 -c "$(basename "$sha_file")") || die "checksum mismatch"
fi

diskutil unmountDisk "/dev/$disk"
dd_progress=""
if dd if=/dev/zero of=/dev/null count=0 status=progress 2>/dev/null; then
	dd_progress="status=progress"
fi
echo "Writing (this takes several minutes)..."
case $image in
*.xz) xz -dc "$image" | sudo dd of="/dev/r$disk" bs=4m $dd_progress ;;
*) sudo dd if="$image" of="/dev/r$disk" bs=4m $dd_progress ;;
esac
sync

# --- Add the config -------------------------------------------------------
if [ -n "$config" ]; then
	echo "Mounting the boot partition..."
	boot_mount=""
	for _ in $(seq 1 20); do
		diskutil mountDisk "/dev/$disk" >/dev/null 2>&1 || true
		boot_mount=$(plist_get "${disk}s1" MountPoint)
		[ -n "$boot_mount" ] && [ -d "$boot_mount" ] && break
		sleep 1
	done
	[ -n "$boot_mount" ] || die "boot partition did not mount; copy $config to it as ochre-kiosk.conf by hand"
	# -X: no extended attributes, so macOS does not litter the FAT volume with ._ files.
	cp -X "$config" "$boot_mount/ochre-kiosk.conf"
	sync
	echo "Copied $config to $boot_mount/ochre-kiosk.conf"
fi

diskutil eject "/dev/$disk"
echo "Done. Put the card in the Pi and power it on."
