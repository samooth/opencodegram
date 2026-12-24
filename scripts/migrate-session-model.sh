#!/usr/bin/env bash
# Migrate OpenCode sessions from a model keyword to another model.
#
# Usage:
#   scripts/migrate-session-model.sh <source-keyword> <target-model> [options]
#
# Default is a dry run. Add --apply to switch the sessions.
#
#   <source-keyword>  regex (case-insensitive) matched against the current
#                     providerID/modelID/variant, e.g. "savant" or "subq".
#   <target-model>    provider/model[#variant], e.g.
#                     kilo/upstage/solar-mini-4-5-free
#
# Options:
#   --apply            Perform the switches (default: dry run).
#   --limit N          Only migrate the first N matching sessions.
#   --verbose          Print every session (default: only failures + summary).
#   -h, --help         Show this help.
#
# Environment:
#   OPENCODE_BASE_URL            default http://127.0.0.1:49374
#   OPENCODE_SERVER_PASSWORD     default: ~/.config/opencode/service.json
#   OPENCODE_SERVER_USERNAME     default: opencode
#
# The target model must exist in the server's model list. Sessions already on
# the target are skipped. A missing model id/variant aborts before changing
# anything.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: migrate-session-model.sh <source-keyword> <target-model> [options]

Migrate OpenCode sessions whose model matches <source-keyword> to <target-model>.
Without --apply it only prints the plan.

  --apply       Perform the switches
  --limit N     Limit the number of migrated sessions
  --verbose     Print every result
  -h, --help    Show this help

Examples:
  scripts/migrate-session-model.sh savant kilo/upstage/solar-mini-4-5-free
  scripts/migrate-session-model.sh savant kilo/upstage/solar-mini-4-5-free --apply
  scripts/migrate-session-model.sh subq kilo/upstage/solar-mini-4-5-free --limit 10 --apply
USAGE
}

apply=0
verbose=0
limit=0
positional=()
while (( $# > 0 )); do
  case "$1" in
    --apply) apply=1 ;;
    --dry-run) apply=0 ;;
    --verbose) verbose=1 ;;
    --limit)
      [[ $# -ge 2 ]] || { echo "Error: --limit needs a value" >&2; exit 2; }
      limit="$2"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) positional+=("$1") ;;
  esac
  shift
done

if [[ ${#positional[@]} -ne 2 ]]; then
  echo "Error: expected <source-keyword> <target-model>." >&2
  usage >&2
  exit 2
fi
if [[ ! "$limit" =~ ^[0-9]+$ ]]; then
  echo "Error: --limit must be a non-negative number." >&2
  exit 2
fi

source_keyword="${positional[0]}"
target_ref="${positional[1]}"

variant=""
if [[ "$target_ref" == *"#"* ]]; then
  variant="${target_ref#*#}"
  target_ref="${target_ref%%#*}"
fi
if [[ "$target_ref" != */* || -z "${target_ref%%/*}" || -z "${target_ref#*/}" ]]; then
  echo "Error: target model must look like provider/model[#variant]." >&2
  exit 2
fi
target_provider="${target_ref%%/*}"
target_model="${target_ref#*/}"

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

api() {
  curl -sS --fail -u "$username:$password" --get "$base$1" "${@:2}"
}

# Validate the target before touching any session.
if ! api /api/model > /dev/null 2>&1; then
  echo "Error: could not query $base/api/model (HTTP/auth error)." >&2
  exit 1
fi
target_json=$(api /api/model | jq -c --arg p "$target_provider" --arg m "$target_model" --arg v "$variant" '
  .data[]
  | select(.providerID == $p and .id == $m)
  | if $v == "" then . else select(any(.variants[]?; .id == $v)) end
  | select(. != null)
' | head -1)
if [[ -z "$target_json" ]]; then
  echo "Error: target model not found: $target_ref" >&2
  echo "Available models with id '$target_model':" >&2
  api /api/model | jq -r --arg m "$target_model" '.data[] | select(.id | test($m; "i")) | "\(.providerID)/\(.id)"' | sort -u | head -20 >&2
  exit 1
fi
target_body=$(jq -nc --arg p "$target_provider" --arg m "$target_model" --arg v "$variant" '{model: (({providerID: $p, id: $m} + (if $v == "" then {} else {variant: $v} end)))}')

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
if [[ ! -x "$SCRIPT_DIR/sessions-by-model.sh" ]]; then
  echo "Error: $SCRIPT_DIR/sessions-by-model.sh not found or not executable." >&2
  exit 1
fi
if ! matches=$("$SCRIPT_DIR/sessions-by-model.sh" "$source_keyword" --json); then
  echo "Error: could not list sessions." >&2
  exit 1
fi

total=$(jq 'length' <<<"$matches")
if [[ "$total" -eq 0 ]]; then
  echo "No sessions match the source keyword: $source_keyword" >&2
  exit 0
fi

# Skip sessions already running the target; compare provider/model and variant.
to_migrate=$(jq -c --arg p "$target_provider" --arg m "$target_model" --arg v "$variant" '
  map(
    (.variant // "") as $vv
    | select(
        .model != ($p + "/" + $m)
        or (((if $vv == "default" then "" else $vv end)) != $v)
      )
  )
' <<<"$matches")
if (( limit > 0 )) && (( limit < $(jq 'length' <<<"$to_migrate") )); then
  to_migrate=$(jq -c ".[:$limit]" <<<"$to_migrate")
fi

migrate_count=$(jq 'length' <<<"$to_migrate")
if [[ "$migrate_count" -eq 0 ]]; then
  echo "All $total matching sessions already use $target_ref." >&2
  exit 0
fi

echo "Source keyword: $source_keyword"
echo "Target:         $target_ref"
echo "Matching:       $total"
echo "To migrate:     $migrate_count"
if [[ "$apply" -eq 0 ]]; then
  echo
  echo "DRY RUN (no changes). Use --apply to perform the migration:"
  jq -r '.[] | "  \(.id)  \(.model)#\(.variant // "-")  ->  \(.title)"' <<<"$to_migrate"
  exit 0
fi

ok=0
failed=0
failed_ids=()
while IFS= read -r row; do
  id=$(jq -r '.id' <<<"$row")
  old=$(jq -r '"\(.model)#\(.variant // "-")"' <<<"$row")
  if body=$(curl -sS -u "$username:$password" -X POST \
      -H 'content-type: application/json' \
      -d "$target_body" \
      -w '\n%{http_code}' \
      "$base/api/session/$id/model"); then
    code=${body##*$'\n'}
    payload=${body%$'\n'*}
    if [[ "$code" == "204" ]]; then
      ok=$((ok + 1))
      [[ "$verbose" -eq 1 ]] && echo "  ok    $id  ($old -> $target_ref)"
    else
      failed=$((failed + 1))
      failed_ids+=("$id")
      echo "  FAIL  $id  ($old) HTTP $code: $payload" >&2
    fi
  else
    failed=$((failed + 1))
    failed_ids+=("$id")
    echo "  FAIL  $id  ($old) request failed" >&2
  fi
done < <(jq -c '.[]' <<<"$to_migrate")

remaining=0
if remaining_json=$("$SCRIPT_DIR/sessions-by-model.sh" "$source_keyword" --json 2>/dev/null); then
  remaining=$(jq --arg p "$target_provider" --arg m "$target_model" --arg v "$variant" '
    map(
      (.variant // "") as $vv
      | select(
          .model != ($p + "/" + $m)
          or (((if $vv == "default" then "" else $vv end)) != $v)
        )
    ) | length
  ' <<<"$remaining_json")
fi

echo
echo "Switched: $ok"
echo "Failed:   $failed"
echo "Still on old/non-target model: $remaining"
if (( failed > 0 )); then
  printf 'Failed ids:\n' >&2
  printf '  %s\n' "${failed_ids[@]}" >&2
  exit 1
fi
