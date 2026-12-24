#!/usr/bin/env bash
# List OpenCode sessions whose configured model matches a keyword.
#
# Usage:
#   scripts/sessions-by-model.sh <model-keyword> [--json]
#
# The keyword is a case-insensitive regex applied to provider/model/variant
# (e.g. "savant", "subq", "opencode/deepseek"). Defaults:
#   OPENCODE_BASE_URL       (default http://127.0.0.1:49374)
#   OPENCODE_SERVER_PASSWORD or ~/.config/opencode/service.json
#
# Output: TSV with id, model, variant, title, directory and updated (ISO-8601).
# With --json, prints an array of objects instead.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: sessions-by-model.sh <model-keyword> [--json]

List sessions whose configured model matches the keyword (case-insensitive regex)
against providerID/modelID/variant.

Environment:
  OPENCODE_BASE_URL            OpenCode server URL (default: http://127.0.0.1:49374)
  OPENCODE_SERVER_PASSWORD     server password (default: read from
                               ~/.config/opencode/service.json)
  OPENCODE_SERVER_USERNAME     Basic auth user (default: opencode)

Options:
  --json     Output JSON array instead of TSV.
  -h, --help Show this help.

Examples:
  scripts/sessions-by-model.sh savant
  scripts/sessions-by-model.sh subq --json | jq '.[].id'
USAGE
}

json=0
keyword=""
for arg in "$@"; do
  case "$arg" in
    --json) json=1 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
    *) keyword="$arg" ;;
  esac
done

if [[ -z "$keyword" ]]; then
  echo "Error: missing model keyword." >&2
  usage >&2
  exit 2
fi

base="${OPENCODE_BASE_URL:-http://127.0.0.1:49374}"
base="${base%/}"
username="${OPENCODE_SERVER_USERNAME:-opencode}"
password="${OPENCODE_SERVER_PASSWORD:-}"
if [[ -z "$password" ]]; then
  service="${OPENCODE_SERVICE_JSON:-$HOME/.config/opencode/service.json}"
  if [[ -r "$service" ]]; then
    password=$(jq -r '.password // empty' "$service" 2>/dev/null || true)
  fi
fi
if [[ -z "$password" ]]; then
  echo "Error: no OpenCode server password. Set OPENCODE_SERVER_PASSWORD or put one in ~/.config/opencode/service.json." >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Fetch every page (the server caps a page; use the returned cursor).
: > "$tmp/all.jsonl"
cursor=""
pages=0
while :; do
  args=(-sS --fail -u "$username:$password" --get "$base/api/session" --data-urlencode "limit=500")
  if [[ -n "$cursor" ]]; then
    args+=(--data-urlencode "cursor=$cursor")
  fi
  if ! curl "${args[@]}" -o "$tmp/page.json"; then
    echo "Error: could not list sessions from $base (HTTP/auth error)." >&2
    exit 1
  fi
  if ! jq -e '.data | type == "array"' "$tmp/page.json" >/dev/null 2>&1; then
    echo "Error: unexpected response from OpenCode API." >&2
    exit 1
  fi
  jq -c '.data[]' "$tmp/page.json" >> "$tmp/all.jsonl"
  cursor=$(jq -r '.cursor.next // empty' "$tmp/page.json")
  pages=$((pages + 1))
  [[ -z "$cursor" ]] && break
  if (( pages >= 100 )); then
    echo "Error: too many pages (>100); aborting to avoid an infinite loop." >&2
    exit 1
  fi
done

# Deduplicate by id (page/cursor safety) and keep session order.
jq -s 'group_by(.id) | map(.[0])' "$tmp/all.jsonl" > "$tmp/sessions.json"

jq --arg kw "$keyword" '
  [ .[]
    | select(
        (((.model.providerID // "") + "/" + (.model.id // "") + " " + (.model.variant // "")) | test($kw; "i"))
      )
    | {
        id,
        model: ((.model.providerID // "") + "/" + (.model.id // "")),
        variant: (.model.variant // ""),
        title: (.title // ""),
        directory: (.location?.directory // .directory // ""),
        updated: (if (.time?.updated // 0) > 0 then (.time.updated / 1000 | todate) else "" end),
      }
  ]
' "$tmp/sessions.json" > "$tmp/matches.json"

count=$(jq 'length' "$tmp/matches.json")
if [[ "$count" -eq 0 ]]; then
  if [[ "$json" -eq 1 ]]; then
    echo '[]'
  else
    echo "No sessions match the model keyword: $keyword" >&2
  fi
  exit 0
fi

if [[ "$json" -eq 1 ]]; then
  jq . "$tmp/matches.json"
else
  printf 'id\tmodel\tvariant\ttitle\tdirectory\tupdated\n'
  jq -r '.[] | [.id, .model, .variant, .title, .directory, .updated] | @tsv' "$tmp/matches.json"
fi
