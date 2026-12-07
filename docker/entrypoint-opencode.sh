#!/bin/sh
# Generate the MCP server config at runtime so Playwright / Browse can be
# toggled via .env without rebuilding. Only servers whose packages are installed
# in the chosen Docker flavor should be enabled.
set -e

CFG=/root/.config/opencode/opencode.jsonc
mkdir -p "$(dirname "$CFG")"

truthy() {
  v=$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')
  case "$v" in
    1|true|yes|on) return 0 ;;
    *) return 1 ;;
  esac
}

playwright=false
if truthy "${ENABLE_PLAYWRIGHT:-0}"; then playwright=true; fi

browse=false
if truthy "${ENABLE_BROWSE:-0}"; then browse=true; fi

jq -n \
  --argjson playwright "$playwright" \
  --argjson browse "$browse" \
  '{
    "$schema": "https://opencode.ai/config.json",
    "experimental": { "mcp_events": true },
    "mcp": {
      "servers":
        ( (if $playwright then {
            "playwright": {
              "type": "local",
              "command": [
                "playwright-mcp",
                "--headless",
                "--no-sandbox",
                "--browser", "chromium",
                "--caps", "devtools,vision"
              ],
              "disabled": false
            }
          } else {} end)
          +
          (if $browse then {
            "browse": {
              "type": "local",
              "command": ["browse", "mcp"],
              "codemode": false,
              "disabled": false
            }
          } else {} end)
        )
    }
  }' > "$CFG"

echo "[entrypoint] Playwright MCP: $playwright; Browse: $browse"

exec "$@"
