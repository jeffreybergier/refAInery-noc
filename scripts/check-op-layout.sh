#!/usr/bin/env bash
# Show what the NOC service account can actually see: vault names, item titles, and
# field labels. Values are never requested (no --reveal anywhere), so this output is
# safe for a journal or a chat window. Used to debug a bad op:// path.
#
#   check-op-layout.sh [token-file] [vault] [item]
set -uo pipefail
token_file=${1:-${CREDENTIALS_DIRECTORY:-}/op-service-account-token}
vault=${2:-${REFAINERY_OP_VAULT:-}}
item=${3:-${REFAINERY_OP_ITEM:-}}
if [[ ! -r $token_file ]]; then
  printf 'refAInery: no readable service account credential at %s\n' "$token_file" >&2
  exit 1
fi
if [[ -z $vault || -z $item ]]; then
  printf 'refAInery: set REFAINERY_OP_VAULT and REFAINERY_OP_ITEM, or pass them as arguments\n' >&2
  exit 1
fi
token=$(<"$token_file")
run() { OP_SERVICE_ACCOUNT_TOKEN=$token op "$@"; }

printf '== vaults this service account can reach\n'
if ! run vault list --format json 2>/dev/null |
    python3 -c 'import json,sys; [print("  " + v["name"]) for v in json.load(sys.stdin)]'; then
  printf '  (vault list refused; service accounts may see only their granted vault)\n'
fi

printf '== items in %s\n' "$vault"
if ! run item list --vault "$vault" --format json 2>/dev/null |
    python3 -c 'import json,sys; [print("  " + i["title"]) for i in json.load(sys.stdin)]'; then
  printf '  (cannot read that vault with this service account)\n'
  exit 1
fi

printf '== fields in %s/%s (labels and types only)\n' "$vault" "$item"
if ! run item get "$item" --vault "$vault" --format json 2>/dev/null |
    python3 -c '
import json, sys
data = json.load(sys.stdin)
print("  category:", data.get("category"))
for field in data.get("fields", []):
    section = (field.get("section") or {}).get("label")
    print("  label: %-18s type: %-9s section: %s" % (
        field.get("label"), field.get("type"), section or "-"))
for section in data.get("sections", []):
    print("  section named:", section.get("label"))
'; then
  printf '  (no such item in that vault)\n'
  exit 1
fi
