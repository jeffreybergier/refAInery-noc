#!/usr/bin/env bash
# Mint NOC personal access tokens (RF-SYS-071) without letting them land in the
# terminal scrollback, shell history, a chat transcript, or a journal.
#
#   scripts/generate-pats.sh [count] [file]
#
# Each token is 256 bits from the OpenSSL CSPRNG, prefixed rfn_ so a token is
# recognisable if it ever turns up somewhere it should not be. They are written to
# a mode-0600 file under ~/.config/secrets and only their SHA-256 fingerprints are
# printed, which is enough to confirm which entry went where in 1Password.
#
# Read them when filling the vault item:
#   sed -e 's/\t/    /' ~/.config/secrets/refainery/noc-pats-*.txt
# Then destroy the file:
#   shred -u ~/.config/secrets/refainery/noc-pats-*.txt
# If you copied through the Wayland clipboard, also clear its history:
#   cliphist wipe
set -euo pipefail
count=${1:-5}
out=${2:-$HOME/.config/secrets/refainery/noc-pats-$(date +%Y%m%d).txt}
if [[ ! $count =~ ^[1-9][0-9]*$ ]]; then
  printf 'refAInery: count must be a positive integer\n' >&2; exit 1
fi
case $out in
  /*) ;;
  *) printf 'refAInery: pass an absolute path for the token file\n' >&2; exit 1 ;;
esac
if [[ -e $out ]]; then
  printf 'refAInery: %s already exists; refusing to overwrite tokens\n' "$out" >&2; exit 1
fi
umask 077
mkdir -p "$(dirname "$out")"
: >"$out"
for index in $(seq 1 "$count"); do
  printf 'client-%02d\trfn_%s\n' "$index" "$(openssl rand -hex 32)" >>"$out"
done
chmod 600 "$out"
printf 'refAInery: %d tokens written to %s (0600, nothing printed)\n\n' "$count" "$out"
printf 'label\tfingerprint\tlength\n'
while IFS=$'\t' read -r label token; do
  printf '%s\tsha256:%s\t%d\n' "$label" \
    "$(printf %s "$token" | sha256sum | cut -c1-12)" "${#token}"
done <"$out"
printf '\nrefAInery: fill the vault item from the file, then run: shred -u %s\n' "$out"
