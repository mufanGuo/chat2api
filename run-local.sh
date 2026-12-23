#!/bin/sh
set -eu
cd "$(dirname "$0")"
export PYTHONDONTWRITEBYTECODE=1
LAN_IP=$(/sbin/ifconfig en0 | /usr/bin/awk '/inet / {print $2; exit}')
if [ -z "$LAN_IP" ]; then
    echo "en0 has no LAN IPv4 address" >&2
    exit 1
fi
export UI_LAN_IP="$LAN_IP"
exec .venv/bin/python -m uvicorn app:app --host "$LAN_IP" --port 5005 --no-access-log
