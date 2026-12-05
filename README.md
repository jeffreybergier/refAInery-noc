# refAInery NOC

The Network Operations Center: refAInery's user-facing web server, HTTP API, and
CLI service endpoint, plus the internal hub every other refAInery module
connects through. FLOOR keeps owning goals, scheduling, and Pi execution; it no
longer needs to speak to a browser directly. See
[`refAInery-spec/requirements/noc-system.sdoc`](../refAInery-spec/requirements/noc-system.sdoc)
for `RF-SYS-044`..`RF-SYS-051` and `RF-SYS-071`.

## What exists today

NOC has a PAT-gated intake preview: sign in, view FLOOR readiness and eligible
roots, submit goals, and view active requests. Its private Unix socket serves
these same operations with a PAT on every request. The legacy FLOOR interface
still serves production until cutover; cancellation, transcript browsing, and
resumable client sync have not moved yet.

The separate internal module listener accepts one FLOOR peer over
`ws://127.0.0.1:<port>/modules/floor` (`refainery.module.v1`). A normal HTTP GET
on the module port always returns 404.

## Run it

```sh
npm ci
install -d -m 700 ~/.config/secrets/refainery
# Run only on a fresh install; never overwrite a key in use.
(umask 077; set -C; openssl rand -hex 32 > ~/.config/secrets/refainery/floor-module.key)
systemctl --user enable --now refainery-noc.service
```

`REFAINERY_NOC_MODULE_PORT` defaults to `8011` and the listener always binds
`127.0.0.1`. FLOOR reads the same module key file. The key must be a regular file
owned by the service user with no group or other bits; a symlink is refused.

The unit loads one encrypted credential, so it will not start before you
[provision it](#credential-provisioning) and configure the vault item.
Run `npm run start:headless` in FLOOR with the same module key and port. For a
preview alongside legacy FLOOR, use a separate state and Pi profile; never
point both coordinators at production state. The assembled test uses offline
fixtures and demonstrates real web and CLI submissions without a live provider.

### Web bind and port

The browser preview defaults to `http://localhost:8012/` (IPv4 loopback). Set
`REFAINERY_NOC_WEB_PORT` to choose a different port and `REFAINERY_NOC_WEB_BIND`
to select `localhost` (alias for `127.0.0.1`) or `0.0.0.0`. The example unit reads web settings from
`~/.config/refainery/noc-web.env` if present; restart NOC after editing it.
For direct access on all IPv4 interfaces, use a trusted TLS certificate and key:

```ini
REFAINERY_NOC_WEB_BIND=0.0.0.0
REFAINERY_NOC_WEB_PORT=8012
REFAINERY_NOC_PUBLIC_ORIGIN=https://noc.example.net:8012
REFAINERY_NOC_TLS_CERT_FILE=/absolute/path/to/fullchain.pem
REFAINERY_NOC_TLS_KEY_FILE=/absolute/path/to/privkey.pem
```

The HTTPS origin must match the browser URL (including a non-default port).
For an HTTPS reverse proxy on the same machine, leave the bind at loopback,
set `REFAINERY_NOC_PUBLIC_ORIGIN` to the external origin, and preserve the
external `Host`. The internal module listener never changes its loopback bind.

### CLI preview

The default socket is `$XDG_RUNTIME_DIR/refainery-noc/control.sock`. Override
with `REFAINERY_NOC_CONTROL_SOCKET` on both NOC and the CLI for an isolated test.
Keep the PAT file private (0600) and pass the pathname, not the token:

```sh
node source/cli.js status --pat-file /path/to/private-pat
node source/cli.js roots --pat-file /path/to/private-pat
node source/cli.js requests --pat-file /path/to/private-pat
node source/cli.js submit --pat-file /path/to/private-pat --goal-file goal.txt --operation-id "$(uuidgen)"
```

Keep the operation ID and exact input when retrying an uncertain submission.
The HTTP API uses `GET /api/status`, `GET /api/roots`, `GET /api/requests`,
`GET /api/requests/:id`, and `POST /api/requests`. POST requires same-origin
checks, `X-RefAInery-Request: submit`, and `application/json` with `goal`,
`operationId`, and optional `root` and `priority`. Successful submit is 202;
`504` means the outcome is unknown, while a disconnected FLOOR before dispatch
returns 503.

## Module contract

| Direction | Message | Meaning |
| --- | --- | --- |
| FLOOR → NOC | `noc.register` | First frame after the socket opens. Nothing is applied until it is acknowledged with `{ "registered": true }`. |
| FLOOR → NOC | `noc.ping` | Liveness probe that answers `{ "pong": true }`. |
| NOC → FLOOR | `floor.status` | Authoritative `{ enabled, busy, halted }` for the running coordinator. |
| NOC → FLOOR | `floor.roots` | `{ defaultRoot, roots }`, containing only eligible root IDs. |
| NOC → FLOOR | `floor.requests` | Optional `{ id }`; returns active summaries with normalized, truncated titles, never full goal text. |
| NOC → FLOOR | `floor.submit` | `{ goal, root?, priority?, operationId, source }`; returns `{ requestId, runId, status }` after FLOOR records acceptance. `source` is set by NOC (`web` or `cli`). |

The handshake deadline is 3 seconds in both directions, a missed WebSocket ping
or a malformed frame drops the peer, and NOC answers `409` to a second peer
claiming the FLOOR role. While a module is disconnected, `status()` resolves
`{ available: false }`: NOC never presents a last-known value as current and
never substitutes an empty result for unavailability
([`RF-SYS-050`](../refAInery-spec/requirements/noc-system.sdoc)). Concurrent
readers share one in-flight status request. FLOOR validates submissions and owns
its persistent retry key (`source` plus `operationId`); mismatched content is a
conflict. This slice reuses its existing submission semantics: returning an
immutable original acceptance and durable cancellation replay under
`RF-SYS-048`–`049` are not complete.

## Credential provisioning

### 1Password service account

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

The check counts concealed fields and prints the number, never a value. NOC
uses the `rfn_` tokens in custom concealed fields; labels are free-form and the
login item's built-in password is excluded.

### Client personal access tokens (`RF-SYS-071`)

Each PAT belongs to one client or device, and all identify the same single user.
NOC reads the item at startup and every ten minutes, keeping the last good
snapshot on refresh failure. If it has never loaded a snapshot, it denies
requests. Delete a field in 1Password to revoke its PAT and invalidate its
browser sessions at the next successful refresh. Live streams are not yet
served in this slice. NOC stores no PAT in URLs, logs, diagnostics, or cached
responses. The CLI socket, loopback, the LAN, and Tailscale do not bypass auth.

A request with no acceptable bearer token gets **401** with
`WWW-Authenticate: Bearer`, not 503 or 501: 503 already means "coordinator not
ready" here, and a browser cannot tell a revoked token from an outage otherwise.
Origin and Host rejections keep their existing **403**.

The module key stays a plain private file rather than a vault entry: it is a pair
secret between two processes on one machine, and if each read the vault at its own
moment a rotation would leave one side holding a stale key mid-connection. Keeping
it out of 1Password also means a vault outage never interrupts accepted work.
