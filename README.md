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
install -m 600 /dev/null ~/.config/refainery/floor-module.key   # then paste 64 hex chars
REFAINERY_FLOOR_MODULE_KEY_FILE=~/.config/refainery/floor-module.key npm start
```

`REFAINERY_NOC_MODULE_PORT` defaults to `8011` and the listener always binds
`127.0.0.1`. The key file must be a regular file owned by the service user with
no group or other bits; a symlink is refused. Generate one with
`openssl rand -hex 32`. FLOOR reads the same file, so a shared key is the whole
provisioning step for now.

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

Two different credentials will exist here, and they are provisioned differently:

- **Internal module key** (implemented). One per NOC↔FLOOR pair, not a user
  secret. Deliver it as a systemd encrypted credential
  (`LoadCredentialEncrypted=`) and point `REFAINERY_FLOOR_MODULE_KEY_FILE` at
  `$CREDENTIALS_DIRECTORY`; the loader's ownership and mode checks already accept
  what systemd mounts.
- **Client personal access tokens** (planned, `RF-SYS-071`). About ten PATs live
  in a 1Password vault item that the service's 1Password service account can
  read. Each PAT is issued to one client or device and is independently
  revocable while all of them identify the same single user. NOC reads the vault
  item, never the other way round: no token in a URL, none in a log, none in a
  diagnostic, and no bypass for loopback, the CLI socket, the LAN, or Tailscale.
  Revoking means deleting the entry from the vault; NOC re-reads the item on a
  bounded interval and on reload, so a revoked token stops authenticating and
  its open streams close without restarting the process for other clients
  (`RF-SYS-071` requires revocation to end access on active streams).

The service account token itself must reach the unit the same way it did for the
legacy `refainery-start@` unit — an encrypted systemd credential with
`UnsetEnvironment=OP_SERVICE_ACCOUNT_TOKEN` so it never lands in a child
environment — and must never be copied into repository or vault-adjacent config.
