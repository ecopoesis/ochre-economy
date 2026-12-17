#!/bin/bash
# Lint and unit tests for pi/. Used by the pi-image workflow and locally:
#   pi/tests/run.sh
# Needs bash, shellcheck, jq and python3.

set -u

PI=$(cd "$(dirname "$0")/.." && pwd)
ROOTFS=$PI/image/scripts/files/rootfs
status=0

step() {
	printf '\n== %s\n' "$*"
}

scripts=(
	"$PI/flash.sh"
	"$PI/image/scripts/01-ochre-kiosk"
	"$PI/tests/run.sh"
	"$PI/tests/test-config.sh"
	"$ROOTFS/usr/local/lib/ochre-kiosk/common.sh"
	"$ROOTFS/usr/local/lib/ochre-kiosk/kiosk-session"
	"$ROOTFS/usr/local/sbin/ochre-apply-config"
	"$ROOTFS/usr/local/sbin/ochre-netwatch"
	"$ROOTFS/usr/local/sbin/ochre-screen"
)

step "bash -n"
for f in "${scripts[@]}"; do
	bash -n "$f" || status=1
done

step "shellcheck"
# -x follows the "source" directives; -P resolves them relative to each script.
shellcheck -x -P SCRIPTDIR "${scripts[@]}" || status=1

step "executable bits"
for f in "${scripts[@]}"; do
	case $f in
	*/common.sh) continue ;;
	esac
	[ -x "$f" ] || {
		echo "not executable: $f"
		status=1
	}
done

step "JSON and XML"
jq empty "$ROOTFS/etc/chromium/policies/managed/ochre-kiosk.json" || status=1
python3 -c 'import sys, xml.dom.minidom; xml.dom.minidom.parse(sys.argv[1])' "$ROOTFS/etc/ochre-kiosk/labwc/rc.xml" || status=1

step "example config parses cleanly"
log=$(
	# shellcheck source=../image/scripts/files/rootfs/usr/local/lib/ochre-kiosk/common.sh
	. "$ROOTFS/usr/local/lib/ochre-kiosk/common.sh"
	ochre_parse_config "$PI/ochre-kiosk.conf.example" 2>&1 >/dev/null
)
if [ -n "$log" ]; then
	printf '%s\n' "$log"
	status=1
fi

step "unit tests"
"$PI/tests/test-config.sh" || status=1

if [ "$status" -eq 0 ]; then
	printf '\nall checks passed\n'
else
	printf '\nSOME CHECKS FAILED\n'
fi
exit "$status"
