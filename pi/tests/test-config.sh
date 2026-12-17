#!/bin/bash
# Unit tests for the config parser and screen schedule logic in common.sh.
# Runs on the build host (Linux or macOS bash 3.2+); needs no root.

set -u

HERE=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=../image/scripts/files/rootfs/usr/local/lib/ochre-kiosk/common.sh
. "$HERE/../image/scripts/files/rootfs/usr/local/lib/ochre-kiosk/common.sh"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
pass=0
fail=0

check() {
	local name=$1 expected=$2 actual=$3
	if [ "$expected" = "$actual" ]; then
		pass=$((pass + 1))
	else
		fail=$((fail + 1))
		printf 'FAIL %s\n  expected: [%s]\n  actual:   [%s]\n' "$name" "$expected" "$actual"
	fi
}

valid() {
	local out
	if out=$(ochre_validate "$1" "$2"); then
		printf 'ok:%s' "$out"
	else
		printf 'invalid'
	fi
}

# --- ochre_validate -------------------------------------------------------
check url-https "ok:https://dash.example.com/home?x=1#y" "$(valid DASHBOARD_URL 'https://dash.example.com/home?x=1#y')"
check url-http-port "ok:http://192.0.2.10:8080/" "$(valid DASHBOARD_URL 'http://192.0.2.10:8080/')"
check url-no-scheme invalid "$(valid DASHBOARD_URL 'dash.example.com')"
check url-js invalid "$(valid DASHBOARD_URL 'javascript:alert(1)')"
check url-file invalid "$(valid DASHBOARD_URL 'file:///etc/shadow')"
check url-space invalid "$(valid DASHBOARD_URL 'https://example.com/a b')"
check url-quote invalid "$(valid DASHBOARD_URL 'https://example.com/"onload')"
# shellcheck disable=SC2016 # literal backticks are the point
check url-backtick invalid "$(valid DASHBOARD_URL 'https://example.com/`id`')"
check url-empty-host invalid "$(valid DASHBOARD_URL 'https:///path')"
check url-empty "ok:" "$(valid DASHBOARD_URL '')"

check ssid-plain "ok:Example Network" "$(valid WIFI_SSID 'Example Network')"
check ssid-symbols "ok:a;b=c\$d'e\"f" "$(valid WIFI_SSID "a;b=c\$d'e\"f")"
check ssid-32 "ok:12345678901234567890123456789012" "$(valid WIFI_SSID '12345678901234567890123456789012')"
check ssid-33 invalid "$(valid WIFI_SSID '123456789012345678901234567890123')"
check ssid-tab invalid "$(valid WIFI_SSID "$(printf 'a\tb')")"

check psk-ok "ok:correct horse battery" "$(valid WIFI_PSK 'correct horse battery')"
check psk-short invalid "$(valid WIFI_PSK 'short')"
check psk-63 "ok:$(printf 'a%.0s' $(seq 63))" "$(valid WIFI_PSK "$(printf 'a%.0s' $(seq 63))")"
check psk-64-text invalid "$(valid WIFI_PSK "$(printf 'z%.0s' $(seq 64))")"
check psk-64-hex "ok:$(printf 'ab%.0s' $(seq 32))" "$(valid WIFI_PSK "$(printf 'ab%.0s' $(seq 32))")"
check psk-nonascii invalid "$(valid WIFI_PSK "$(printf 'p\303\244ssword123')")"

check country-lower "ok:GB" "$(valid WIFI_COUNTRY gb)"
check country-bad invalid "$(valid WIFI_COUNTRY GBR)"

check host-ok "ok:kitchen-display" "$(valid HOSTNAME Kitchen-Display)"
check host-dash invalid "$(valid HOSTNAME -bad)"
check host-dot invalid "$(valid HOSTNAME a.b)"
check host-long invalid "$(valid HOSTNAME "$(printf 'a%.0s' $(seq 64))")"

check tz-ok "ok:Europe/London" "$(valid TIMEZONE Europe/London)"
check tz-3 "ok:America/Argentina/Buenos_Aires" "$(valid TIMEZONE America/Argentina/Buenos_Aires)"
check tz-utc "ok:UTC" "$(valid TIMEZONE UTC)"
check tz-dotdot invalid "$(valid TIMEZONE ../../etc/passwd)"
check tz-abs invalid "$(valid TIMEZONE /etc/passwd)"

check rotate-90 "ok:90" "$(valid ROTATE 90)"
check rotate-45 invalid "$(valid ROTATE 45)"

check scale-1 "ok:1" "$(valid SCALE 1)"
check scale-frac "ok:1.75" "$(valid SCALE 1.75)"
check scale-low invalid "$(valid SCALE 0.1)"
check scale-high invalid "$(valid SCALE 9)"
check scale-junk invalid "$(valid SCALE '1;reboot')"

check time-pad "ok:06:30" "$(valid SCREEN_ON 6:30)"
check time-ok "ok:23:00" "$(valid SCREEN_OFF 23:00)"
check time-08 "ok:08:09" "$(valid SCREEN_OFF 08:09)"
check time-bad invalid "$(valid SCREEN_OFF 24:00)"
check time-bad2 invalid "$(valid SCREEN_OFF 7pm)"

KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExample0000 user@example.com"
check ssh-ok "ok:$KEY" "$(valid SSH_AUTHORIZED_KEY "$KEY")"
check ssh-nocomment "ok:ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExample" "$(valid SSH_AUTHORIZED_KEY 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExample')"
check ssh-options invalid "$(valid SSH_AUTHORIZED_KEY "command=\"/bin/sh\" $KEY")"
check ssh-type invalid "$(valid SSH_AUTHORIZED_KEY 'ssh-dss AAAAB3NzaC1kc3MAAACBAExampleExample')"

check unknown-key invalid "$(valid NOPE x)"

# --- ochre_parse_config ---------------------------------------------------
conf=$TMP/ochre-kiosk.conf
{
	printf '\357\273\277# comment line with BOM before it\r\n'
	printf 'DASHBOARD_URL=https://dash.example.com/\r\n'
	printf '  WIFI_SSID = "Example Network"  \n'
	printf "WIFI_PSK='  spaces kept inside quotes  '\n"
	printf 'wifi_country=gb\n'
	# shellcheck disable=SC2016 # a literal $(...) must not be executed
	printf 'HOSTNAME=$(reboot)\n'
	printf 'TIMEZONE=Europe/London\n'
	printf 'ROTATE=90\n'
	printf 'SCALE=1.5\n'
	printf 'SCREEN_OFF=23:00\n'
	printf 'SCREEN_ON=6:30\n'
	printf 'SSH_AUTHORIZED_KEY=\n'
	printf 'EVIL=1; rm -rf /\n'
	printf 'not a key value line\n'
	printf 'SCALE=2'
} >"$conf"

ochre_parse_config "$conf" 2>"$TMP/log"
check parse-status 0 "$?"
check parse-url "https://dash.example.com/" "${CFG_DASHBOARD_URL-unset}"
check parse-ssid "Example Network" "${CFG_WIFI_SSID-unset}"
check parse-psk "  spaces kept inside quotes  " "${CFG_WIFI_PSK-unset}"
check parse-country GB "${CFG_WIFI_COUNTRY-unset}"
check parse-hostname-rejected unset "${CFG_HOSTNAME-unset}"
check parse-tz Europe/London "${CFG_TIMEZONE-unset}"
check parse-rotate 90 "${CFG_ROTATE-unset}"
check parse-scale-last-wins 2 "${CFG_SCALE-unset}"
check parse-off 23:00 "${CFG_SCREEN_OFF-unset}"
check parse-on 06:30 "${CFG_SCREEN_ON-unset}"
check parse-ssh-empty "" "${CFG_SSH_AUTHORIZED_KEY-unset}"
check parse-evil-unset unset "${CFG_EVIL-unset}"
check parse-log-unknown 1 "$(grep -c 'unknown key EVIL' "$TMP/log")"
check parse-log-hostname 1 "$(grep -c 'invalid value for HOSTNAME' "$TMP/log")"
check parse-log-noline 1 "$(grep -c 'not KEY=value' "$TMP/log")"
check parse-log-no-secret 0 "$(grep -c 'spaces kept' "$TMP/log")"

ochre_parse_config "$TMP/missing.conf" 2>/dev/null
check parse-missing 1 "$?"
check parse-missing-clears unset "${CFG_DASHBOARD_URL-unset}"

head -c 70000 /dev/zero | tr '\0' '#' >"$TMP/big.conf"
ochre_parse_config "$TMP/big.conf" 2>/dev/null
check parse-too-big 1 "$?"

# --- ochre_screen_wanted --------------------------------------------------
check sched-none on "$(ochre_screen_wanted '' '' 03:00)"
check sched-half on "$(ochre_screen_wanted 23:00 '' 23:30)"
check sched-equal on "$(ochre_screen_wanted 23:00 23:00 23:00)"
check sched-night-before on "$(ochre_screen_wanted 23:00 06:30 22:59)"
check sched-night-start off "$(ochre_screen_wanted 23:00 06:30 23:00)"
check sched-night-midnight off "$(ochre_screen_wanted 23:00 06:30 00:00)"
check sched-night-late off "$(ochre_screen_wanted 23:00 06:30 06:29)"
check sched-night-end on "$(ochre_screen_wanted 23:00 06:30 06:30)"
check sched-day-before on "$(ochre_screen_wanted 09:00 17:00 08:59)"
check sched-day-in off "$(ochre_screen_wanted 09:00 17:00 12:00)"
check sched-day-end on "$(ochre_screen_wanted 09:00 17:00 17:00)"
check sched-octal off "$(ochre_screen_wanted 08:00 09:00 08:09)"

# --- ochre_install_content ------------------------------------------------
target=$TMP/file
ochre_install_content "$target" 0600 "one"$'\n'
check install-new 1 "$OCHRE_CHANGED"
check install-content one "$(cat "$target")"
ochre_install_content "$target" 0600 "one"$'\n'
check install-same 0 "$OCHRE_CHANGED"
ochre_install_content "$target" - "two"$'\n'
check install-changed 1 "$OCHRE_CHANGED"
check install-no-tmp 0 "$(find "$TMP" -name '.ochre.*' | wc -l | tr -d ' ')"

printf '%d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
