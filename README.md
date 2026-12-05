# refAInery NOC

The Network Operations Center: refAInery's user-facing web server, HTTP API, and
CLI service endpoint, plus the internal hub every other refAInery module
connects through. FLOOR keeps owning goals, scheduling, and Pi execution; it no
longer needs to speak to a browser directly. See
[`refAInery-spec/requirements/noc-system.sdoc`](../refAInery-spec/requirements/noc-system.sdoc)
for `RF-SYS-044`..`RF-SYS-051` and `RF-SYS-071`.

## What exists today

Only the module boundary and its reliability rules are implemented:

- `source/floor-hub.js` — the internal module listener. It accepts exactly one
  FLOOR peer over `ws://127.0.0.1:<port>/modules/floor`, versioned by the
  `refainery.module.v1` WebSocket subprotocol, authenticated with a shared
  module key, and carrying JSON-RPC 2.0 in both directions.
- `source/main.js` — the service entry point for that listener.

There is deliberately no web UI, no HTTP status route, and no client
authentication yet. `GET` on any path, including `/modules/floor`, answers 404;
the port is a module transport only. The user-facing surfaces still live in
[refAInery-floor](https://github.com/jeffreybergier/refAInery-floor) until they
are moved here one route family at a time.

## Run it

```sh
npm ci
install -d -m 700 ~/.config/secrets/refainery
openssl rand -hex 32 > ~/.config/secrets/refainery/floor-module.key   # 0600
systemctl --user enable --now refainery-noc.service
```

`REFAINERY_NOC_MODULE_PORT` defaults to `8011` and the listener always binds
`127.0.0.1`. FLOOR reads the same module key file. The key must be a regular file
owned by the service user with no group or other bits; a symlink is refused.

The unit loads one encrypted credential, so it will not start before you
[provision it](#credential-provisioning). Both refAInery units are installed as
chezmoi symlinks and are deliberately not enabled until the credential exists.

## Module contract

| Direction | Message | Meaning |
| --- | --- | --- |
| FLOOR → NOC | `noc.register` | First frame after the socket opens. Nothing is applied until it is acknowledged with `{ "registered": true }`. |
| FLOOR → NOC | `noc.ping` | Liveness probe that answers `{ "pong": true }`. |
| NOC → FLOOR | `floor.status` | Authoritative `{ enabled, busy, halted }` for the running coordinator. |

The handshake deadline is 3 seconds in both directions, a missed WebSocket ping
or a malformed frame drops the peer, and NOC answers `409` to a second peer
claiming the FLOOR role. While a module is disconnected, `status()` resolves
`{ available: false }`: NOC never presents a last-known value as current and
never substitutes an empty result for unavailability
([`RF-SYS-050`](../refAInery-spec/requirements/noc-system.sdoc)). Concurrent
readers share one in-flight request.

## Credential provisioning

### 1Password service account (installed, needs the token)

`refainery-noc.service` loads `op-service-account-token` from
`~/.local/state/refainery/op-service-account-token.cred`, a credential encrypted
to this machine's host key plus TPM2 and scoped to your user. Provision it once,
with the token on the clipboard or piped in:

```sh
scripts/provision-op-credential.sh              # reads the clipboard or prompts
systemctl --user start --wait refainery-op-credential-check.service
journalctl --user -u refainery-op-credential-check.service -o cat -n 4
```

The token is never written unencrypted and never printed: it goes from the
clipboard straight into `systemd-creds`, and the check reports only character
counts and a verdict. Re-running the provision script rotates the token, then
restart NOC. `systemd-creds` can only seal for this machine, so provision on each
host rather than copying the `.cred`.

The check unit also proves the account can read the token item itself. Which entry
that is comes from `~/.config/refainery/noc-entry.env` (0600, never committed):

```sh
REFAINERY_OP_VAULT=<vault>
REFAINERY_OP_ITEM=<item>
```

It counts concealed fields and prints the number, never a value, so the journal
stays readable. Expect `5 token fields`; the login item's built-in `password`
field is excluded, and later NOC will treat every other concealed field as one
token, so field labels are free-form.

Two things to know: systemd treats a missing encrypted credential as fatal even
with a leading `-` on `LoadCredentialEncrypted=`, so NOC stays down until the file
exists; and the unit is left `linked` rather than enabled until then, so a missing
credential can never fail the login target.

### Client personal access tokens (planned, `RF-SYS-071`)

About ten PATs will live in one 1Password item that this service account can read.
Each token belongs to one client or device, and all of them identify the same
single user. NOC reads the item once, refreshes it on a timer, and keeps the last
good snapshot, so a 1Password outage or a slow round trip never sits in the path
of a request. Nothing is revoked through NOC: delete the token in 1Password and it
stops authenticating at the next refresh. No token in a URL, a log, a diagnostic,
or a cached response, and no bypass for loopback, the CLI socket, the LAN, or
Tailscale.

A request with no acceptable bearer token gets **401** with
`WWW-Authenticate: Bearer`, not 503 or 501: 503 already means "coordinator not
ready" here, and a browser cannot tell a revoked token from an outage otherwise.
Origin and Host rejections keep their existing **403**.

The module key stays a plain private file rather than a vault entry: it is a pair
secret between two processes on one machine, and if each read the vault at its own
moment a rotation would leave one side holding a stale key mid-connection. Keeping
it out of 1Password also means a vault outage never interrupts accepted work.
