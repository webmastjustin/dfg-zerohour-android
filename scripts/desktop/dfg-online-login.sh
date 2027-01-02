#!/usr/bin/env bash
# DFG Zero Hour desktop helper for macOS and Linux:
#   --ensure        Prompt once on first launch to sign into DFG Online (zh.dfgaming.net) or play offline
#   --login         Prompt to sign in (or switch server/nickname/passcode) via DirectLogin
#   --pick-gamedir  Prompt for the folder containing Zero Hour .big files and persist to game_path.txt
set -euo pipefail

OS_NAME="$(uname -s)"
if [[ "${OS_NAME}" == "Darwin" ]]; then
    CONFIG_DIR="${HOME}/Library/Application Support/DFGZeroHour"
else
    CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/dfg-zerohour"
fi
mkdir -p "${CONFIG_DIR}"

SESSION_FILE="${DFG_ONLINE_SESSION_FILE:-${CONFIG_DIR}/generalsonline_session.txt}"
GAME_PATH_FILE="${CONFIG_DIR}/game_path.txt"
DEVICE_ID_FILE="${CONFIG_DIR}/device_id.txt"
SKIP_MARKER="${CONFIG_DIR}/offline_skip"

DEFAULT_SERVER_URL="${DFG_SERVER_URL:-https://zh.dfgaming.net}"
DEFAULT_NICKNAME="${DFG_NICKNAME:-${USER:-Commander}}"

# Read previous server/nickname if already saved
if [[ -f "${SESSION_FILE}" ]]; then
    prev_api="$(grep -m1 '^api_base=' "${SESSION_FILE}" 2>/dev/null | cut -d= -f2- || true)"
    prev_name="$(grep -m1 '^display_name=' "${SESSION_FILE}" 2>/dev/null | cut -d= -f2- || true)"
    [[ -n "${prev_api}" ]] && DEFAULT_SERVER_URL="${prev_api}"
    [[ -n "${prev_name}" ]] && DEFAULT_NICKNAME="${prev_name}"
fi

ensure_device_id() {
    if [[ -f "${DEVICE_ID_FILE}" ]] && grep -q '^machine_guid=' "${DEVICE_ID_FILE}" 2>/dev/null; then
        return 0
    fi
    python3 - "${DEVICE_ID_FILE}" << 'PYEOF'
import sys, uuid, hashlib, socket, os
out_path = sys.argv[1]
seed = f"{socket.gethostname()}-{os.getuid()}-{uuid.getnode()}".encode("utf-8")
h = hashlib.sha256(seed).hexdigest()
machine_guid = f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"
mac_addr = ":".join(h[32+i:34+i] for i in range(0, 12, 2))
vol_serial = h[44:52].upper()
with open(out_path, "w", encoding="utf-8") as f:
    f.write(f"machine_guid={machine_guid}\nmac_addr={mac_addr}\nvol_serial={vol_serial}\n")
PYEOF
}

ui_backend() {
    if [[ "${OS_NAME}" == "Darwin" ]] && command -v osascript >/dev/null 2>&1; then
        echo "macos"
    elif [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] && command -v zenity >/dev/null 2>&1; then
        echo "zenity"
    elif [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] && command -v kdialog >/dev/null 2>&1; then
        echo "kdialog"
    elif [[ -t 0 ]]; then
        echo "tty"
    else
        echo "none"
    fi
}

ui_info() {
    local title="$1" msg="$2"
    case "$(ui_backend)" in
        macos)
            osascript -e "display dialog \"${msg//\"/\\\"}\" with title \"${title//\"/\\\"}\" buttons {\"OK\"} default button \"OK\"" >/dev/null 2>&1 || true
            ;;
        zenity)
            zenity --info --title="${title}" --text="${msg}" --width=420 2>/dev/null || true
            ;;
        kdialog)
            kdialog --title "${title}" --msgbox "${msg}" 2>/dev/null || true
            ;;
        tty)
            echo "[${title}] ${msg}" >&2
            ;;
    esac
}

ui_error() {
    local title="$1" msg="$2"
    case "$(ui_backend)" in
        macos)
            osascript -e "display dialog \"${msg//\"/\\\"}\" with title \"${title//\"/\\\"}\" buttons {\"OK\"} default button \"OK\" with icon stop" >/dev/null 2>&1 || true
            ;;
        zenity)
            zenity --error --title="${title}" --text="${msg}" --width=420 2>/dev/null || true
            ;;
        kdialog)
            kdialog --title "${title}" --error "${msg}" 2>/dev/null || true
            ;;
        *)
            echo "[ERROR] ${title}: ${msg}" >&2
            ;;
    esac
}

ui_confirm_signin() {
    case "$(ui_backend)" in
        macos)
            local btn
            btn="$(osascript -e 'button returned of (display dialog "Sign in to your DFG Zero Hour Online multiplayer server (https://zh.dfgaming.net)?\n\nYou can also sign in or switch accounts later anytime." with title "DFG Zero Hour Online" buttons {"Play Offline / LAN", "Sign In"} default button "Sign In")' 2>/dev/null || echo "Play Offline / LAN")"
            [[ "${btn}" == "Sign In" ]]
            ;;
        zenity)
            zenity --question --title="DFG Zero Hour Online" \
                --text="Sign in to your DFG Zero Hour Online server (https://zh.dfgaming.net)?" \
                --ok-label="Sign In" --cancel-label="Play Offline / LAN" --width=420 2>/dev/null
            ;;
        kdialog)
            kdialog --title "DFG Zero Hour Online" \
                --yesno "Sign in to your DFG Zero Hour Online server (https://zh.dfgaming.net)?" \
                --yes-label "Sign In" --no-label "Play Offline / LAN" 2>/dev/null
            ;;
        tty)
            local ans=""
            read -r -p "Sign in to DFG Online server (https://zh.dfgaming.net)? [Y/n]: " ans || true
            [[ -z "${ans}" || "${ans}" =~ ^[Yy] ]]
            ;;
        *)
            return 1
            ;;
    esac
}

ui_prompt_text() {
    local title="$1" prompt="$2" default_val="$3" secret="${4:-0}"
    case "$(ui_backend)" in
        macos)
            if [[ "${secret}" == "1" ]]; then
                osascript -e "text returned of (display dialog \"${prompt//\"/\\\"}\" default answer \"${default_val//\"/\\\"}\" with title \"${title//\"/\\\"}\" with hidden answer)" 2>/dev/null
            else
                osascript -e "text returned of (display dialog \"${prompt//\"/\\\"}\" default answer \"${default_val//\"/\\\"}\" with title \"${title//\"/\\\"}\")" 2>/dev/null
            fi
            ;;
        zenity)
            if [[ "${secret}" == "1" ]]; then
                zenity --entry --hide-text --title="${title}" --text="${prompt}" --entry-text="${default_val}" --width=420 2>/dev/null
            else
                zenity --entry --title="${title}" --text="${prompt}" --entry-text="${default_val}" --width=420 2>/dev/null
            fi
            ;;
        kdialog)
            if [[ "${secret}" == "1" ]]; then
                kdialog --title "${title}" --password "${prompt}" 2>/dev/null
            else
                kdialog --title "${title}" --inputbox "${prompt}" "${default_val}" 2>/dev/null
            fi
            ;;
        tty)
            local val=""
            if [[ "${secret}" == "1" ]]; then
                read -r -s -p "${prompt}: " val
                echo "" >&2
            else
                read -r -p "${prompt} [${default_val}]: " val
                [[ -z "${val}" ]] && val="${default_val}"
            fi
            printf '%s' "${val}"
            ;;
        *)
            return 1
            ;;
    esac
}

do_pick_gamedir() {
    local chosen=""
    case "$(ui_backend)" in
        macos)
            chosen="$(osascript -e 'POSIX path of (choose folder with prompt "Select your DFG Zero Hour game files folder (contains MapsZH.big / Data):")' 2>/dev/null || true)"
            ;;
        zenity)
            chosen="$(zenity --file-selection --directory --title="Select your DFG Zero Hour game files folder (contains .big files)" 2>/dev/null || true)"
            ;;
        kdialog)
            chosen="$(kdialog --title "Select your DFG Zero Hour game files folder" --getexistingdirectory "${HOME}" 2>/dev/null || true)"
            ;;
        tty)
            read -r -p "Enter path to Zero Hour game files folder (contains .big files): " chosen || true
            ;;
    esac
    chosen="${chosen%/}"
    if [[ -n "${chosen}" && -d "${chosen}" ]] && compgen -G "${chosen}/*.big" >/dev/null 2>&1; then
        printf '%s\n' "${chosen}" > "${GAME_PATH_FILE}"
        printf '%s\n' "${chosen}"
        return 0
    fi
    if [[ -n "${chosen}" ]]; then
        ui_error "DFG Zero Hour" "No .big retail game files found in:\n${chosen}\n\nExtract DFG_ZeroHour_GameFiles.zip into ~/DFG_ZeroHour or choose the folder containing MapsZH.big."
    fi
    return 1
}

do_login() {
    ensure_device_id
    local server_url nickname passcode
    if [[ -n "${DFG_SERVER_URL:-}" && -n "${DFG_NICKNAME:-}" && -n "${DFG_SERVER_PASSCODE:-}" ]]; then
        server_url="${DFG_SERVER_URL}"
        nickname="${DFG_NICKNAME}"
        passcode="${DFG_SERVER_PASSCODE}"
    else
        server_url="$(ui_prompt_text "DFG Online Server (1/3)" "Server URL:" "${DEFAULT_SERVER_URL}" 0)" || return 1
        [[ -z "${server_url}" ]] && return 1
        nickname="$(ui_prompt_text "DFG Online Server (2/3)" "In-game Nickname:" "${DEFAULT_NICKNAME}" 0)" || return 1
        [[ -z "${nickname}" ]] && return 1
        passcode="$(ui_prompt_text "DFG Online Server (3/3)" "Server Passcode:" "${DFG_SERVER_PASSCODE:-}" 1)" || return 1
    fi

    server_url="${server_url%/}"
    local machine_guid mac_addr vol_serial
    machine_guid="$(grep -m1 '^machine_guid=' "${DEVICE_ID_FILE}" | cut -d= -f2-)"
    mac_addr="$(grep -m1 '^mac_addr=' "${DEVICE_ID_FILE}" | cut -d= -f2-)"
    vol_serial="$(grep -m1 '^vol_serial=' "${DEVICE_ID_FILE}" | cut -d= -f2-)"

    local payload http_body http_code result_msg
    payload="$(python3 -c 'import json,sys; print(json.dumps({"nickname":sys.argv[1],"passcode":sys.argv[2],"machine_guid":sys.argv[3],"mac_addr":sys.argv[4],"vol_serial":sys.argv[5]}))' \
        "${nickname}" "${passcode}" "${machine_guid}" "${mac_addr}" "${vol_serial}")"

    local resp_file
    resp_file="$(mktemp)"
    http_code="$(curl -sS --connect-timeout 15 --max-time 20 -o "${resp_file}" -w '%{http_code}' \
        -X POST \
        -H 'Content-Type: application/json' \
        -H 'User-Agent: DFGZeroHour-Desktop/1.0' \
        --data "${payload}" \
        "${server_url}/env/prod/contract/1/DirectLogin" 2>"${resp_file}.err" || echo "000")"

    if [[ "${http_code}" == "000" ]]; then
        result_msg="Connection failed: $(cat "${resp_file}.err" 2>/dev/null || echo 'network error')"
        rm -f "${resp_file}" "${resp_file}.err"
        ui_error "DFG Online Sign-In Failed" "${result_msg}"
        return 1
    fi

    if ! result_msg="$(python3 - "${server_url}" "${nickname}" "${machine_guid}" "${mac_addr}" "${vol_serial}" "${SESSION_FILE}" "${resp_file}" "${http_code}" << 'PYEOF'
import sys, json, os

server_url, nickname, machine_guid, mac_addr, vol_serial, session_file, resp_file, http_code = sys.argv[1:9]
with open(resp_file, "r", encoding="utf-8", errors="replace") as f:
    raw = f.read()

try:
    data = json.loads(raw)
except Exception:
    print(f"HTTP {http_code}: {raw.strip() or 'Invalid server response'}")
    sys.exit(2)

if http_code != "200" or data.get("result") != 1 or not data.get("session_token") or not data.get("ws_uri"):
    print(data.get("error") or f"HTTP {http_code}: Server rejected login.")
    sys.exit(4)

lines = [
    f"session_token={data['session_token']}",
    f"user_id={data.get('user_id', '')}",
    f"display_name={data.get('display_name', nickname)}",
    f"ws_uri={data['ws_uri']}",
    f"machine_guid={machine_guid}",
    f"mac_addr={mac_addr}",
    f"vol_serial={vol_serial}",
    f"refresh_token={data.get('refresh_token', data['session_token'])}",
    f"api_base={server_url}",
]
tmp = session_file + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    f.write("\n".join(lines) + "\n")
os.chmod(tmp, 0o600)
os.replace(tmp, session_file)
print(f"Signed in as {data.get('display_name', nickname)} on {server_url}")
PYEOF
    )"; then
        rm -f "${resp_file}" "${resp_file}.err"
        ui_error "DFG Online Sign-In Failed" "${result_msg}"
        return 1
    fi
    rm -f "${resp_file}" "${resp_file}.err"

    rm -f "${SKIP_MARKER}"
    ui_info "DFG Zero Hour Online" "${result_msg}\n\nOpen Multiplayer -> Online inside the game to join lobbies."
    return 0
}

MODE="${1:---ensure}"
case "${MODE}" in
    --login)
        do_login
        ;;
    --pick-gamedir)
        do_pick_gamedir
        ;;
    --ensure)
        if [[ -f "${SESSION_FILE}" ]] && grep -q '^session_token=.\+' "${SESSION_FILE}" 2>/dev/null; then
            exit 0
        fi
        if [[ -f "${SKIP_MARKER}" ]]; then
            exit 0
        fi
        if ui_confirm_signin; then
            do_login || true
        else
            touch "${SKIP_MARKER}" 2>/dev/null || true
        fi
        ;;
    *)
        echo "Usage: $0 [--ensure | --login | --pick-gamedir]" >&2
        exit 1
        ;;
esac
