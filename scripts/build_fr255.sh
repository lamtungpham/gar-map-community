#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DEVICE="fr255"
OUT_PRG="bin/GarMap-fr255.prg"
SDK_CFG="$HOME/Library/Application Support/Garmin/ConnectIQ/current-sdk.cfg"
DEVICES_DIR="$HOME/Library/Application Support/Garmin/ConnectIQ/Devices"
DEV_KEY="${CIQ_DEV_KEY:-$HOME/.garmin/developer_key.der}"

# 1. Kiem tra Java Runtime
if ! java -version >/dev/null 2>&1; then
    echo "[ERROR] Khong tim thay Java Runtime."
    echo "        Cai nhanh tren macOS: brew install openjdk"
    echo "        Sau do them vao PATH hoac symlink theo huong dan cua Homebrew."
    exit 1
fi

# 2. Tim Connect IQ SDK
if [[ -n "${CIQ_SDK_HOME:-}" ]]; then
    SDK_HOME="$CIQ_SDK_HOME"
elif [[ -f "$SDK_CFG" ]]; then
    SDK_HOME="$(cat "$SDK_CFG")"
else
    echo "[ERROR] Chua cai Garmin Connect IQ SDK (khong tim thay current-sdk.cfg)."
    echo "        Tai SDK Manager tai: https://developer.garmin.com/connect-iq/sdk/"
    echo "        Dang nhap tai khoan Garmin Developer, tai SDK moi nhat va device '$DEVICE'."
    echo "        Hoac dat bien moi truong CIQ_SDK_HOME=/duong/dan/toi/sdk."
    exit 1
fi

MONKEYC="$SDK_HOME/bin/monkeyc"
if [[ ! -x "$MONKEYC" ]]; then
    echo "[ERROR] Khong tim thay monkeyc tai: $MONKEYC"
    exit 1
fi

# 3. Kiem tra product device fr255 da duoc tai chua
if [[ ! -d "$DEVICES_DIR/$DEVICE" ]]; then
    echo "[ERROR] Khong tim thay goi thiet bi '$DEVICE' trong: $DEVICES_DIR"
    echo "        Mo Connect IQ SDK Manager -> Devices -> tai 'Forerunner 255' (khong phai Music/255S)."
    echo "        Neu SDK dung product id khac, kiem tra danh sach thu muc trong $DEVICES_DIR."
    exit 1
fi

# 4. Tao khoa ky dev ngoai repo neu chua co
if [[ ! -f "$DEV_KEY" ]]; then
    echo "[INFO] Tao developer key tam thoi (ngoai repo) tai: $DEV_KEY"
    mkdir -p "$(dirname "$DEV_KEY")"
    openssl genrsa -out "${DEV_KEY%.der}.pem" 4096 >/dev/null 2>&1
    openssl pkcs8 -topk8 -inform PEM -outform DER -in "${DEV_KEY%.der}.pem" -out "$DEV_KEY" -nocrypt
    rm -f "${DEV_KEY%.der}.pem"
    chmod 600 "$DEV_KEY"
fi

mkdir -p bin

echo "[INFO] Connect IQ SDK: $SDK_HOME"
"$MONKEYC" --version || true
echo "[INFO] Build target: $DEVICE -> $OUT_PRG"

"$MONKEYC" \
    -d "$DEVICE" \
    -f "$ROOT_DIR/monkey.jungle" \
    -o "$ROOT_DIR/$OUT_PRG" \
    -y "$DEV_KEY" \
    -l 2 \
    -w

echo "[OK] Build thanh cong: $ROOT_DIR/$OUT_PRG"
ls -lh "$ROOT_DIR/$OUT_PRG"
