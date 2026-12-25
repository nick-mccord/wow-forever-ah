#!/bin/sh
# Cloudflare Tunnel for the guild copy: <your public hostname> -> 127.0.0.1:31351 (serve.ts --public).
# The hostname -> service mapping lives in the tunnel's Cloudflare-side configuration, not here.
# The tunnel token lives in the macOS Keychain (item name: $TUNNEL_KEYCHAIN_ITEM, default
# wow-forever-ah-tunnel-token) and is passed by environment, so it is never in a file in this repo or in
# the process arguments. It IS visible in the process environment (`ps eww`) to this user and root, who
# could read the Keychain anyway. Meant to run under a process supervisor such as a launchd agent.
#   CLOUDFLARED overrides the cloudflared binary (default /opt/homebrew/bin/cloudflared).
ITEM="${TUNNEL_KEYCHAIN_ITEM:-wow-forever-ah-tunnel-token}"
TUNNEL_TOKEN="$(security find-generic-password -s "$ITEM" -w)" || { echo "tunnel token missing from Keychain (item $ITEM)" >&2; exit 1; }
export TUNNEL_TOKEN
exec "${CLOUDFLARED:-/opt/homebrew/bin/cloudflared}" tunnel --no-autoupdate --metrics 127.0.0.1:0 run
