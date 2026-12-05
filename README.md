# refAInery NOC

The Network Operations Center: refAInery's user-facing web server, HTTP API, and
CLI service endpoint, plus the internal hub every other refAInery module
connects through. FLOOR keeps owning goals, scheduling, and Pi execution; it no
longer needs to speak to a browser directly. See
[`refAInery-spec/requirements/noc-system.sdoc`](../refAInery-spec/requirements/noc-system.sdoc)
for `RF-SYS-044`..`RF-SYS-051` and `RF-SYS-071`.

## What exists today

NOC has a PAT-gated intake preview: sign in, view FLOOR readiness and eligible
roots, submit or cancel goals, and view active requests. Its private Unix socket
serves these same operations with a PAT on every request. The legacy FLOOR
interface still serves production until cutover; transcript browsing and
resumable client sync have not moved yet.

The separate internal module listener accepts one FLOOR peer over
`ws://127.0.0.1:<port>/modules/floor` (`refainery.module.v2`). A normal HTTP GET
on the module port always returns 404. Upgrade the preview NOC and headless FLOOR
together: version 1 peers cannot provide the version 2 durable receipts and are
refused.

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
operation_id=$(uuidgen) # Save this value for retries before running the command.
node source/cli.js submit --pat-file /path/to/private-pat --goal-file goal.txt --operation-id "$operation_id"
node source/cli.js request-state --pat-file /path/to/private-pat --id request-EXAMPLE
cancel_id=$(uuidgen) # Use a different ID for a new operation.
node source/cli.js cancel --pat-file /path/to/private-pat --id request-EXAMPLE --operation-id "$cancel_id"
```

Retry an uncertain command with the **same operation ID and exact input**. The
browser keeps one pending command (including its input, but not its PAT) in the
current tab's session storage so it can be retried after a reload. It does not
retry automatically.

| HTTP route | Contract |
| --- | --- |
| `GET /api/status`, `GET /api/roots` | FLOOR readiness and eligible roots. |
| `GET /api/requests`, `GET /api/requests/:id` | Active request summaries only. |
| `GET /api/request-state/:id` | Current authoritative state for a known request, including terminal states; 503 if unavailable. |
| `POST /api/requests` | `X-RefAInery-Request: submit`; JSON `{ goal, operationId, root?, priority? }`. |
| `POST /api/requests/:id/cancel` | `X-RefAInery-Request: cancel`; JSON `{ operationId }`. |

Both POSTs require PAT authentication, same-origin checks and `application/json`.
A 202 is an acceptance receipt, not proof that execution started or stopped.
A 504 means the outcome is unknown; use the same ID and input to resolve it.
A 503 means FLOOR was not available to accept this attempt; it does not resolve
an earlier unknown outcome. The active list is not a receipt and a request's
absence from it does not mean the command was rejected.

## Module contract

| Direction | Message | Meaning |
| --- | --- | --- |
| FLOOR → NOC | `noc.register` | First frame after the socket opens. Nothing is applied until it is acknowledged with `{ "registered": true }`. |
| FLOOR → NOC | `noc.ping` | Liveness probe that answers `{ "pong": true }`. |
| NOC → FLOOR | `floor.status` | Authoritative `{ enabled, busy, halted }` for the running coordinator. |
| NOC → FLOOR | `floor.roots` | `{ defaultRoot, roots }`, containing only eligible root IDs. |
| NOC → FLOOR | `floor.requests` | Optional `{ id }`; returns active summaries with normalized, truncated titles, never full goal text. |
| NOC → FLOOR | `floor.requestState` | `{ id }`; returns `{ id, status, runId, cancelRequested }` for an active or terminal request, or 404 if FLOOR is available and the ID does not exist. |
| NOC → FLOOR | `floor.submit` | `{ goal, root?, priority?, operationId, source }` → `{ requestId, runId: null, status: "queued" }`. `source` is set by NOC (`web` or `cli`). |
| NOC → FLOOR | `floor.cancel` | `{ requestId, operationId }` → `{ requestId, cancellationAccepted: true }`. This records the cancellation intent; it does not assert the request stopped. |

The handshake deadline is 3 seconds in both directions, a missed WebSocket ping
or a malformed frame drops the peer, and NOC answers `409` to a second peer
claiming the FLOOR role. While a module is disconnected, `status()` resolves
`{ available: false }`: NOC never presents a last-known value as current and
never substitutes an empty result for unavailability
([`RF-SYS-050`](../refAInery-spec/requirements/noc-system.sdoc)). Concurrent
readers share one in-flight status request. After reconnect, reads query FLOOR
again; they do not need any missed updates to see a terminal state.

For `RF-SYS-048`–`049`, FLOOR commits the receipt in the same SQLite transaction
as the queue insertion or cancellation intent, before replying. Operation IDs
are shared across both methods and all NOC clients. A matching retry returns the
original receipt even across a FLOOR restart or a switch between web and CLI;
the first submission retains its original intake source. For submissions,
exact content means the literal goal and the supplied root and priority (omitted
is distinct from explicit). For cancellation it means the target request ID.
A different command or payload for the same ID is a 409. An ID for a command
that was never durably accepted has no receipt and can be retried.

**Retry window:** accepted IDs do not expire while the same FLOOR database is
retained. Restoring an older backup or replacing the database is outside that
window. The schema upgrade reserves older submission keys so an uncertain
version 1 submission cannot be applied a second time, but those keys cannot
replay a v2 receipt; inspect the existing request before resubmitting.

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
