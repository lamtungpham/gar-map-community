#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DEVICE="fr255"
PRG="${1:-$ROOT_DIR/bin/GarMap-fr255.prg}"
SDK_CFG="$HOME/Library/Application Support/Garmin/ConnectIQ/current-sdk.cfg"

if [[ -n "${CIQ_SDK_HOME:-}" ]]; then
    SDK_HOME="$CIQ_SDK_HOME"
elif [[ -f "$SDK_CFG" ]]; then
    SDK_HOME="$(cat "$SDK_CFG")"
else
    echo "[ERROR] Chua tim thay Connect IQ SDK. Chay ./scripts/build_fr255.sh de xem huong dan."
    exit 1
fi

if [[ ! -f "$PRG" ]]; then
    echo "[INFO] Chua co file PRG ($PRG), tien hanh build truoc..."
    "$ROOT_DIR/scripts/build_fr255.sh"
fi

PRG_DIR="$(cd "$(dirname "$PRG")" && pwd)"
PRG_BASE="$(basename "$PRG" .prg)"
PRG_ABS="$PRG_DIR/$(basename "$PRG")"
SETTINGS_JSON="$PRG_DIR/${PRG_BASE}-settings.json"
BUNDLE_UPPER="$(printf '%s' "$PRG_BASE" | tr '[:lower:]' '[:upper:]')"

if ! pgrep -f "ConnectIQ.app/Contents/MacOS/simulator" >/dev/null 2>&1; then
    echo "[INFO] Khoi dong simulator Connect IQ..."
    "$SDK_HOME/bin/connectiq" >/dev/null 2>&1 &
    sleep 3
else
    echo "[INFO] Simulator Connect IQ dang chay san."
fi

if [[ -f "$SETTINGS_JSON" ]]; then
    SETTINGS_DEST="GARMIN/Settings/${BUNDLE_UPPER}-settings.json"
    echo "[INFO] Chay $PRG_ABS tren '$DEVICE' kem settings: $SETTINGS_JSON -> $SETTINGS_DEST"
    exec "$SDK_HOME/bin/monkeydo" "$PRG_ABS" "$DEVICE" -a "${SETTINGS_JSON}:${SETTINGS_DEST}"
else
    echo "[WARN] Khong tim thay $SETTINGS_JSON — App Settings Editor se khong hien schema."
    exec "$SDK_HOME/bin/monkeydo" "$PRG_ABS" "$DEVICE"
fi
