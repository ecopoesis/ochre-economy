# shellcheck shell=bash
# The OCHRE_* settings and OCHRE_CHANGED are used by the scripts that source this.
# shellcheck disable=SC2034
# Shared helpers for the ochre kiosk scripts. This file is sourced, never run.
#
# The per-device config lives on the FAT boot partition, which anyone with the
# SD card can edit. It is therefore parsed as data: one KEY=value per line, a
# fixed set of keys, and every value checked against a strict pattern. It is
# never sourced or evaluated.

OCHRE_BOOT_CONF=${OCHRE_BOOT_CONF:-/boot/firmware/ochre-kiosk.conf}
OCHRE_STATE_CONF=${OCHRE_STATE_CONF:-/etc/ochre-kiosk/kiosk.conf}
OCHRE_KIOSK_USER=kiosk
OCHRE_ADMIN_USER="admin"
OCHRE_WIFI_FILE=/etc/NetworkManager/system-connections/ochre-wifi.nmconnection
OCHRE_KEYS="DASHBOARD_URL WIFI_SSID WIFI_PSK WIFI_COUNTRY HOSTNAME TIMEZONE ROTATE SCALE SCREEN_OFF SCREEN_ON SSH_AUTHORIZED_KEY"
OCHRE_MAX_CONF_BYTES=65536

ochre_log() {
	printf '%s\n' "$*" >&2
}

# ochre_validate KEY VALUE
# Prints the normalised value and returns 0, or returns 1 if VALUE is not
# acceptable for KEY. An empty value is valid for every key and means
# "not set"; callers decide what "not set" implies.
ochre_validate() {
	local key=$1 value=$2 LC_ALL=C
	local re

	if [ -z "$value" ]; then
		return 0
	fi
	case $value in
	*[[:cntrl:]]*) return 1 ;;
	esac

	case $key in
	DASHBOARD_URL)
		[ "${#value}" -le 2048 ] || return 1
		re='^https?://[^/[:space:]]+'
		[[ $value =~ $re ]] || return 1
		case $value in
		*[[:space:]]* | *[\"\'\<\>\\\`{}\|^]*) return 1 ;;
		esac
		;;
	WIFI_SSID)
		# 802.11 SSIDs are 1-32 bytes. LC_ALL=C makes ${#value} count bytes.
		[ "${#value}" -le 32 ] || return 1
		;;
	WIFI_PSK)
		# WPA passphrase: 8-63 printable ASCII characters, or a 64 hex digit key.
		re='^([[:print:]]{8,63}|[0-9A-Fa-f]{64})$'
		[[ $value =~ $re ]] || return 1
		;;
	WIFI_COUNTRY)
		value=$(printf '%s' "$value" | tr '[:lower:]' '[:upper:]')
		re='^[A-Z]{2}$'
		[[ $value =~ $re ]] || return 1
		;;
	HOSTNAME)
		value=$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')
		re='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'
		[[ $value =~ $re ]] || return 1
		;;
	TIMEZONE)
		# Syntax only; ochre-apply-config also checks /usr/share/zoneinfo.
		# The character set excludes "." so ".." path tricks are impossible.
		re='^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+){0,2}$'
		[[ $value =~ $re ]] || return 1
		;;
	ROTATE)
		case $value in
		0 | 90 | 180 | 270) ;;
		*) return 1 ;;
		esac
		;;
	SCALE)
		re='^[0-9]{1,2}(\.[0-9]{1,3})?$'
		[[ $value =~ $re ]] || return 1
		awk -v s="$value" 'BEGIN { exit !(s >= 0.25 && s <= 8) }' || return 1
		;;
	SCREEN_OFF | SCREEN_ON)
		re='^([01]?[0-9]|2[0-3]):([0-5][0-9])$'
		[[ $value =~ $re ]] || return 1
		value=$(printf '%02d:%s' "$((10#${BASH_REMATCH[1]}))" "${BASH_REMATCH[2]}")
		;;
	SSH_AUTHORIZED_KEY)
		re='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{16,}={0,3}( [[:print:]]{0,200})?$'
		[[ $value =~ $re ]] || return 1
		;;
	*)
		return 1
		;;
	esac
	printf '%s' "$value"
}

# ochre_parse_config FILE
# Sets CFG_<KEY> for every valid key found in FILE and leaves the others
# unset. Returns 1 if the file is missing, unreadable or too large.
ochre_parse_config() {
	local file=$1 line key value normalised n=0 size LC_ALL=C
	local re_line='^([A-Za-z][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$'
	local re_dq='^"(.*)"$' re_sq="^'(.*)'\$"

	for key in $OCHRE_KEYS; do
		unset "CFG_$key"
	done

	if [ ! -f "$file" ] || [ ! -r "$file" ]; then
		return 1
	fi
	size=$(wc -c <"$file") || return 1
	size=${size//[[:space:]]/}
	if [ "$size" -gt "$OCHRE_MAX_CONF_BYTES" ]; then
		ochre_log "$file is larger than $OCHRE_MAX_CONF_BYTES bytes; ignoring it"
		return 1
	fi

	while IFS= read -r line || [ -n "$line" ]; do
		n=$((n + 1))
		line=${line%$'\r'}
		if [ "$n" -eq 1 ]; then
			line=${line#$'\xef\xbb\xbf'}
		fi
		# Trim surrounding whitespace.
		line=${line#"${line%%[![:space:]]*}"}
		line=${line%"${line##*[![:space:]]}"}
		case $line in
		'' | '#'*) continue ;;
		esac
		if [[ ! $line =~ $re_line ]]; then
			ochre_log "$file line $n: not KEY=value; ignored"
			continue
		fi
		key=$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:lower:]' '[:upper:]')
		value=${BASH_REMATCH[2]}
		if [[ $value =~ $re_dq ]] || [[ $value =~ $re_sq ]]; then
			value=${BASH_REMATCH[1]}
		fi
		case " $OCHRE_KEYS " in
		*" $key "*) ;;
		*)
			ochre_log "$file line $n: unknown key $key; ignored"
			continue
			;;
		esac
		if ! normalised=$(ochre_validate "$key" "$value"); then
			ochre_log "$file line $n: invalid value for $key; ignored"
			continue
		fi
		printf -v "CFG_$key" '%s' "$normalised"
	done <"$file"
	return 0
}

# ochre_minutes HH:MM -> minutes since midnight
ochre_minutes() {
	local t=$1
	printf '%d' "$((10#${t%%:*} * 60 + 10#${t##*:}))"
}

# ochre_screen_schedule_valid OFF ON -> 0 if both are set and differ
ochre_screen_schedule_valid() {
	[ -n "$1" ] && [ -n "$2" ] && [ "$1" != "$2" ]
}

# ochre_screen_wanted OFF ON [NOW]
# Prints "on" or "off": the state the screen should be in at NOW (HH:MM,
# default the current local time). The off period runs from OFF up to, but
# not including, ON and may span midnight. Without a valid schedule the
# screen is always on.
ochre_screen_wanted() {
	local off=$1 on=$2 now=${3:-}
	local m_off m_on m_now

	if ! ochre_screen_schedule_valid "$off" "$on"; then
		echo on
		return 0
	fi
	if [ -z "$now" ]; then
		now=$(date +%H:%M)
	fi
	m_off=$(ochre_minutes "$off")
	m_on=$(ochre_minutes "$on")
	m_now=$(ochre_minutes "$now")
	if [ "$m_off" -lt "$m_on" ]; then
		if [ "$m_now" -ge "$m_off" ] && [ "$m_now" -lt "$m_on" ]; then
			echo off
			return 0
		fi
	elif [ "$m_now" -ge "$m_off" ] || [ "$m_now" -lt "$m_on" ]; then
		echo off
		return 0
	fi
	echo on
}

# ochre_install_content PATH MODE CONTENT
# Atomically replaces PATH with CONTENT if it differs. MODE "-" skips chmod
# (for the FAT boot partition, which has no per-file modes). Sets
# OCHRE_CHANGED=1 when the file was written, 0 when it already matched.
ochre_install_content() {
	local path=$1 mode=$2 content=$3 tmp
	OCHRE_CHANGED=0
	if [ -f "$path" ] && printf '%s' "$content" | cmp -s - "$path"; then
		return 0
	fi
	tmp=$(mktemp "$(dirname "$path")/.ochre.XXXXXX") || return 1
	if ! printf '%s' "$content" >"$tmp" ||
		{ [ "$mode" != - ] && ! chmod "$mode" "$tmp"; } ||
		! sync "$tmp" || ! mv -f "$tmp" "$path"; then
		rm -f "$tmp"
		return 1
	fi
	sync "$(dirname "$path")" 2>/dev/null || sync
	OCHRE_CHANGED=1
}
