#!/usr/bin/env bash
# Turn a 1Password service account token into the encrypted systemd credential
# refainery-noc.service loads. The token is never written unencrypted and never
# printed: it travels from the clipboard, a paste prompt, or stdin straight into
# systemd-creds, which seals it to this machine's host key plus TPM2.
#
#   copy the token, then:  scripts/provision-op-credential.sh
#   or:                    printf %s "$TOKEN" | scripts/provision-op-credential.sh
#
# Re-running it replaces the credential, which is also how you rotate the token:
# then restart refainery-noc.service so it picks up the new sealing.
set -euo pipefail
# systemd-creds refuses a name/path mismatch on decrypt, so the file name is fixed.
# An argument replaces only the directory, which is how the checks exercise this
# script without touching the live path.
target=${1:-$HOME/.local/state/refainery/op-service-account-token.cred}
case $target in
  */ | */op-service-account-token.cred) ;;
  *) printf 'refAInery: the credential must be named op-service-account-token.cred\n' >&2; exit 1 ;;
esac
umask 077
mkdir -p "$(dirname "$target")"
if [[ ! -t 0 ]]; then
  input=$(cat)
elif command -v wl-paste >/dev/null 2>&1 && wl-paste -l 2>/dev/null | grep -q '^text/plain'; then
  input=$(wl-paste -n)
else
  read -rs "input?Paste the 1Password service account token: "
  printf '\n' >&2
fi
case $input in
  ops_*) ;;
  *) printf 'refAInery: that is not a 1Password service account token (expected the ops_ prefix)\n' >&2; exit 1 ;;
esac
if [[ $input =~ [[:space:]] ]]; then
  printf 'refAInery: the value contains whitespace; copy only the token\n' >&2; exit 1
fi
# Encrypt to a sibling first: a bad paste can never destroy a working credential.
temporary=$(mktemp "${target}.XXXXXX")
trap 'rm -f -- "$temporary"' EXIT
printf %s "$input" | systemd-creds encrypt --user --with-key=host+tpm2 \
  --name=op-service-account-token - "$temporary"
unset input
decrypted=$(systemd-creds decrypt --user --name=op-service-account-token "$temporary")
if [[ $decrypted != ops_* ]]; then
  printf 'refAInery: the encrypted credential did not survive a decrypt test\n' >&2
  exit 1
fi
unset decrypted
install -m 600 "$temporary" "$target"
rm -f -- "$temporary"
trap - EXIT
printf 'refAInery: credential written to %s\n' "$target"
systemctl --user daemon-reload
printf 'refAInery: confirm it opens:  systemctl --user start --wait refainery-op-credential-check.service\n'
printf 'refAInery: then start NOC:    systemctl --user enable --now refainery-noc.service\n'
