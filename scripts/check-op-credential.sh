#!/usr/bin/env bash
# Prove NOC's 1Password service account credential opens and still authenticates.
# Prints no token and no vault content, so the journal stays safe to read.
#
#   check-op-credential.sh [token-file] [op-path]
#
# The token file defaults to the systemd credential in $CREDENTIALS_DIRECTORY. With
# an op path such as op://Vault/Item/field it also verifies the account can read
# that entry, which is the check that matters once client PATs live there.
set -uo pipefail
token_file=${1:-${CREDENTIALS_DIRECTORY:-}/op-service-account-token}
entry=${2:-${REFAINERY_OP_PROBE_PATH:-}}
vault=${REFAINERY_OP_VAULT:-}
item=${REFAINERY_OP_ITEM:-}
if [[ ! -r $token_file ]]; then
  printf 'refAInery: no readable service account credential at %s\n' "$token_file" >&2
  exit 1
fi
token=$(<"$token_file")
case $token in
  ops_*) printf 'refAInery: credential read (%d characters)\n' "${#token}" ;;
  *) printf 'refAInery: credential is not a 1Password service account token\n' >&2; exit 1 ;;
esac
if [[ -z $entry && -n $vault && -n $item ]]; then
  # Reading the item is the check that matters: it is what a token refresh does.
  # Only field labels are counted, never values, so no token is revealed.
  count=$(OP_SERVICE_ACCOUNT_TOKEN=$token op item get "$item" --vault "$vault" --format json 2>/dev/null |
    python3 -c '
import json, sys
builtin = {"password", "username", "notesPlain"}
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(1)
print(sum(1 for f in data.get("fields", [])
          if f.get("type") == "CONCEALED" and f.get("label") not in builtin))
' 2>/dev/null) || count=
  if [[ -n $count ]]; then
    printf 'refAInery: the service account can read op://%s/%s (%s token fields)\n' "$vault" "$item" "$count"
    exit 0
  fi
  printf 'refAInery: the service account could not read op://%s/%s\n' "$vault" "$item" >&2
  exit 1
fi
if [[ -n $entry ]]; then
  if OP_SERVICE_ACCOUNT_TOKEN=$token op read "$entry" >/dev/null 2>&1; then
    printf 'refAInery: the service account can read %s\n' "$entry"
    exit 0
  fi
elif OP_SERVICE_ACCOUNT_TOKEN=$token op vault list >/dev/null 2>&1; then
  printf 'refAInery: 1Password authenticated the service account\n'
  exit 0
elif OP_SERVICE_ACCOUNT_TOKEN=$token op whoami >/dev/null 2>&1; then
  printf 'refAInery: 1Password authenticated the service account\n'
  exit 0
fi
printf 'refAInery: 1Password refused the request (token revoked, entry missing, or no network)\n' >&2
exit 1
