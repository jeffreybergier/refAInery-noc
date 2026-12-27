# refAInery NOC

The Network Operations Center: refAInery's user-facing web server, HTTP API, and
CLI service endpoint, plus the internal hub every other refAInery module
connects through. FLOOR keeps owning goals, scheduling, and Pi execution; it no
longer needs to speak to a browser directly. See
[`refAInery-spec/requirements/noc-system.sdoc`](../refAInery-spec/requirements/noc-system.sdoc)
for `RF-SYS-044`..`RF-SYS-051` and `RF-SYS-071`.

## What exists today

After PAT sign-in, NOC opens the session browser (`/`, also at `/sessions`).
The Goal Desk is the first tab there and handles durable goal submission,
cancellation, and Wrap up; the legacy `/goals` URL redirects to `/`.
**Steer** is per-agent: it is entered from the agent's own timeline page and
reaches exactly that one agent, never the rest of the job tree. **Wrap up**
stays on the Desk: it lets running tools finish, skips unstarted subagents,
and asks the root to submit early. The Desk shows delivery per operation and
per agent; acceptance is not delivery or a completed goal. Once a managed
request is terminal, **Reply** on its agent's latest timeline starts a new
managed turn in that same transcript, not a fresh goal. The addressed agent
uses the current managed settings and the request's saved overrides. If a
send's outcome is unknown, resend the saved message rather than retyping it.
The session browser preserves native
session branches, transcript filters and paging, inline Pi images, statistics,
read receipts, live updates, ordinary-session follow-ups, and read-only Settings.
The private Unix socket serves goal operations with a PAT on every request.
Legacy FLOOR still serves production until cutover. Run an isolated headless
FLOOR alongside NOC to load preview data. If no headless FLOOR is connected,
NOC shows an unavailable message instead of an empty session list.

The separate internal module listener accepts one peer per configured role.
FLOOR connects over `ws://127.0.0.1:<port>/modules/floor` (`refainery.module.v2`).
A normal HTTP GET on the module port always returns 404. Version 1 peers cannot
provide v2 durable receipts and are refused. Use updated NOC and headless FLOOR
checkouts for the session RPCs; a v2 FLOOR without them only supports intake.

## Run it

```sh
npm ci
install -d -m 700 ~/.config/secrets/refainery
# Run only on a fresh install; never overwrite a key in use.
(umask 077; set -C; openssl rand -hex 32 > ~/.config/secrets/refainery/floor-module.key)
systemctl --user enable --now refainery-noc.service
```

`REFAINERY_NOC_MODULE_PORT` defaults to `8001` and the listener always binds
`127.0.0.1`. FLOOR reads the same module key file. The key must be a regular file
owned by the service user with no group or other bits; a symlink is refused.

The unit loads one encrypted credential, so it will not start before you
[provision it](#credential-provisioning) and configure the vault item.
Run `npm run start:headless` in FLOOR with the same module key and port. For a
preview alongside legacy FLOOR, use a separate state and Pi profile; never
point both coordinators at production state. The assembled test uses offline
fixtures and demonstrates real web and CLI submissions without a live provider.

### Module pages and local preview

NOC links to FLOOR (`/floor`) and MESS (`/mess`) from `/`. Older `/sessions`
bookmarks, including session details, still work. MESS requires a valid PAT
on the protected listener. For live browsing, register the `mess` module's key under
`moduleKeyFiles.mess` in the private routing config and start the MESS reader.
Matrix history offers inline image, sticker, video and audio previews on request,
file downloads, and per-message reply, reaction and thread details. Close and
reopen an inspector to refresh its results. Synapse-bundled edits and removed
messages display on fresh history pages; reconnect refresh does not rescan all
older pages. Media is limited to 8 MiB per file and certain MIME types preview
inline; other media can only be downloaded. Encrypted attachment bytes are not
available. Sending remains plain text.

No cross-module grants are required. If the reader is unavailable, the page
reports that state without falling back to samples. Set
`REFAINERY_NOC_MESS_PREVIEW=1` only to explicitly show labeled synthetic data
instead of connecting the page to MESS.

To preview with two synthetic conversations and no real FLOOR or MESS data:

```sh
node scripts/preview-module-pages.mjs "${XDG_RUNTIME_DIR:-/tmp}/noc-ui-preview"
```

Use a new directory per run. Open `http://127.0.0.1:18080/` and sign in with
`preview-pat` from that private directory. For remote testing, SSH-forward
only the PAT-protected port 18080. Stop the script and delete the preview
directory when finished.

### HELM (SDL2)

On the NOC host, open `http://127.0.0.1:8000/helm` without signing in. On the
PAT-protected NOC origin (including Tailscale), `/helm` still requires the normal
NOC sign-in. Both URLs redirect to `/helm/` and serve the same SDL client.
NOC’s existing homepage and routes are unchanged.

At startup NOC loads the WASM bundle from the sibling checkout’s
`refAInery-helm/build/noc-helm/` directory. If it is absent the route is disabled.
See HELM’s README for build and installation commands. NOC serves only named
assets with the cross-origin isolation headers required by WASM. HELM uses the
same SDL client as iOS. Both listeners apply their normal NOC permissions to
HELM actions, including Origin, intent and provider checks. `/helm/context`
supplies an opaque cache namespace, not a credential. HELM sends that scope on
API calls so an identity change invalidates the open SQLite projection. The
separate HTML workspace and its write switch are retired. HELM is the permanent
browser client; legacy entry points remain available until cutover acceptance.

For the browser client, `/api/sync?ready=1` emits a `ready` event with the
current cursor after the initial snapshot or replay; existing sync callers
need not opt in. The FLOOR transcript read accepts `format=text` for clients
that render saved content as inert text.

### Web bind and port

On the NOC host, open `http://127.0.0.1:8000/` for PAT-free access to FLOOR and MESS. The same-origin and explicit send-intent checks still apply on the local listener.
This HTTP listener is bound only to `127.0.0.1`, trusts local processes rather
than a specific OS user for FLOOR, and still enforces Host, Origin, and mutation checks.
`REFAINERY_NOC_LOCAL_WEB_PORT` can change its port; do not expose or proxy it
through SSH forwarding, Tailscale Serve, or a reverse proxy.

The separate PAT-protected listener defaults to `http://localhost:8012/`
(IPv4 loopback). It requires a PAT even for clients on the NOC host, as does
the Unix-socket CLI. Set `REFAINERY_NOC_WEB_PORT` to choose a different port
and `REFAINERY_NOC_WEB_BIND` to select `localhost` (alias for `127.0.0.1`) or `0.0.0.0`. The example unit reads web settings from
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
For production Tailscale Serve, use the PAT-protected backend on loopback and
let Tailscale terminate HTTPS. In the systemd web environment, set:

```ini
REFAINERY_NOC_WEB_BIND=127.0.0.1
REFAINERY_NOC_WEB_PORT=8012
REFAINERY_NOC_LOCAL_WEB_PORT=8000
REFAINERY_NOC_PUBLIC_ORIGIN=https://noc.example.ts.net
```

Replace the hostname with the host's tailnet DNS name and leave NOC's TLS key
and certificate unset for this HTTP upstream. Configure Tailscale Serve (not
Funnel) with `tailscale serve --bg --https=443 http://127.0.0.1:8012`.
Preserve the public `Host`; never proxy the PAT-free port. FLOOR connects to
the authenticated module hub on `127.0.0.1:8001`. Reserve `8002` and up for
additional private module-specific listeners.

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
| `POST /api/mess/read` | `X-RefAInery-Request: mess-read`; JSON `{ id, event }`. Explicitly sends public and private Matrix receipts and advances the personal marker. Disabled for previews. |
| `GET /api/requests`, `GET /api/requests/:id` | Active request summaries only. |
| `GET /api/request-state/:id` | Current authoritative state for a known request, including terminal states; 503 if unavailable. |
| `POST /api/requests` | `X-RefAInery-Request: submit`; JSON `{ goal, operationId, root?, priority? }`. |
| `POST /api/requests/:id/cancel` | `X-RefAInery-Request: cancel`; JSON `{ operationId }`. |
| `POST /api/requests/:id/agents/:agentId/steer` | `X-RefAInery-Request: steer`; JSON `{ operationId, message }`. Addresses exactly one agent instance (`agentId`, e.g. `agent-002`) of a running request. `400` for an unknown or malformed agent id, `409` when the agent or request is no longer steerable or the operation id conflicts with earlier work. There is no job-wide steer route. |

All POSTs require PAT authentication, same-origin checks and `application/json`.
A 202 is an acceptance receipt, not proof that execution started, stopped, or
delivered an instruction. A 504 means the outcome is unknown; use the same ID
and input to resolve it. A 503 means FLOOR was not available to accept this
attempt; it does not resolve an earlier unknown outcome. The active list is not
a receipt and a request's absence from it does not mean the command was rejected.

## Module contract

| Direction | Message | Meaning |
| --- | --- | --- |
| Module → NOC | `noc.register` | First request without params. Nothing is applied until NOC returns `{ "registered": true }`. Updated NOC also returns `notifications: true`. |
| Module → NOC | `noc.ping` | Liveness probe that answers `{ "pong": true }`. |
| NOC → FLOOR | `floor.status` | Authoritative `{ enabled, busy, halted }` for the running coordinator. |
| NOC → FLOOR | `floor.roots` | `{ defaultRoot, roots }`, containing only eligible root IDs. |
| NOC → FLOOR | `floor.requests` | Optional `{ id }`; returns active summaries with normalized, truncated titles, never full goal text. |
| NOC → FLOOR | `floor.requestState` | `{ id }`; returns status for an active or terminal request, or 404 for an unknown ID. Both request views include `canSteer`, `canWrapUp`, and `steering` (per-operation target IDs, titles, and delivery states, without message text). |
| NOC → FLOOR | `floor.submit` | `{ goal, root?, priority?, operationId, source }` → `{ requestId, runId: null, status: "queued" }`. `source` is set by NOC (`web` or `cli`). |
| NOC → FLOOR | `floor.cancel` | `{ requestId, operationId }` → `{ requestId, cancellationAccepted: true }`. This records the cancellation intent; it does not assert the request stopped. |
| NOC → FLOOR | `floor.steer` | `{ requestId, operationId, kind, message?, agentInstanceId? }` → `{ requestId, operationId, kind, steeringAccepted: true, agentInstanceId? }`. `kind` is `steer` (1–4096 characters, not all whitespace; `agentInstanceId` names the one unfinished agent instance and is echoed in the receipt) or `wrap-up` (no message, no agent; still whole-tree). Retry uncertain outcomes with identical input and operation ID; a reused ID with different content or a different target is a 409 conflict. |
| NOC → FLOOR | `floor.sessionOperation` (managed reply) | `{ op: 'reply', key, operationId, message }` → `{ requestId, runId, replyAccepted: true }`. NOC sends this from `POST /api/pi-sessions/:key/reply` with `X-RefAInery-Request: reply` and JSON `{ operationId, message }`. Retry an unknown outcome with the same operation ID and exact text. |
| NOC → FLOOR | `floor.sessionSnapshot` | No params. Returns `{ rows: [{ session, revision }], requests }` for the current session and active-goal projections. The revision is opaque and changes when the transcript, read receipt, or related job/follow-up/rollup state changes. |
| NOC → FLOOR | `floor.sessionMonitor` | Boolean: start or stop FLOOR's session-directory watcher. FLOOR also tears the watcher down when NOC disconnects. |
| NOC → FLOOR | `floor.sessionOperation` | `{ op, key?, query?, prompt? }`; `op` is `detail`, `statistics`, `responses`, `read`, `prompt`, or `config`. `read` without a key marks all; `prompt` returns `{ accepted: true }` after Pi starts, not a durable receipt. `query` supplies the validated branch/filter/page options or config refresh flag. |
| FLOOR → NOC | `floor.sessionsChanged` | Notification with no params (if advertised at registration). It requests a fresh snapshot; periodic reconciliation also catches missed notifications. |
| Module → NOC | `noc.call` | Request `{ to, method, params? }`; NOC relays only granted routes. The result is the recipient's result, or a JSON-RPC error with `data.status` (403 for denied, 503 for unavailable before dispatch, 504 for lost durable replies). |
| Module → NOC | `noc.publish` | Best-effort notification `{ to, name, data? }`; NOC delivers only granted events. |
| NOC → Module | `noc.event` | Best-effort notification `{ from, name, data? }`; NOC supplies `from` from the authenticated connection (or `noc` for NOC-originated notifications). |

The handshake deadline is 3 seconds in both directions, a missed WebSocket ping
or a malformed frame drops the peer, and NOC answers `409` to a second peer
claiming a role. Operations and notifications are bounded to 512 KiB; replies
may be up to 32 MiB for transcript pages with inline media. Notifications can
be sent while requests are outstanding and are not replayed. Module operations
use `-32602` for invalid parameters, `-32601` for unknown methods, or `-32000`
with a safe status for application errors.

Optional `REFAINERY_NOC_MODULE_ROUTES_FILE` points to JSON containing
`moduleKeyFiles` (role → path to a private 64-hex key, distinct from every other
role) and `routes` (exact, directional `methods` and/or `events` grants).
For example, `{"moduleKeyFiles":{"fixture":"/private/fixture.key"},"routes":[{"from":"floor","to":"fixture","methods":["fixture.lookup"],"events":["floor.changed"]}]}`.
Without this configuration, only FLOOR registers and no inter-module routes are
allowed. The listener remains on IPv4 loopback. Modules exchange data only
through their NOC connection; the hub does not mount module state. While a module is disconnected, `status()` resolves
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

## Session HTTP and synchronization

The PAT-gated `/api/pi-sessions` returns saved session summaries. Detail at
`/api/pi-sessions/:key` supports `tip`, `offset`, `tier`, `order`, `errors`,
`usage`, and the branch-specific `after` cursor. Hidden tiers are filtered in
FLOOR before data crosses the module interface. Saved inline images come with
the filtered detail, not from a filesystem route; remote transcript images
are not fetched. The detail also exposes `statistics` and `statistics/responses`.
Settings use `/api/config` (`?refresh=1` to re-probe Pi). Same-origin POSTs
use `X-RefAInery-Request: read` for `/api/pi-sessions[/<key>]/read`, or
`X-RefAInery-Request: submit` with JSON `{ "prompt": "…" }` for
`/api/pi-sessions/:key/prompt`. If a follow-up reply is lost, check its session
before trying again. All durable transcript and read state lives in FLOOR.

The browser's `/api/pi-sessions/events` (or `?key=<session key>`) starts with
a fresh baseline each time. Browser monitoring stops after the last viewer
leaves. Once a sync client has opened a feed, that feed needs its own
reconciliation between connections so a saved cursor can resume even when no
browser is open. For a separate client with local storage, use
**`GET /api/sync`** with a PAT bearer header (or a PAT-bound browser cookie):

- With no cursor, the event stream starts with `snapshot`, whose `{ cursor,
  sessions, requests }` is one consistent projection. `sessions` contains
  `{ session, revision }` rows. Full transcript pages and settings are read
  separately; a changed revision tells a client to re-fetch a cached detail.
- Connect with `?cursor=<last-durably-applied-cursor>` to receive only `change`
  events after that cursor, followed by live changes on the same stream. Each
  event carries `{ cursor, upserts, removals, requests? }`: apply session
  upserts by key, delete removals, and replace the full active list if
  `requests` is present. Sort sessions by `modified` (descending) then `key`.
- Commit the local projection and cursor together. On interruption, reconnect
  with the cursor from local storage, not the last event you received. NOC
  deliberately does not use an EventSource `Last-Event-ID` as proof of a
  durable save.
- On `reset`, the next `snapshot` replaces the local projection. The feed
  retains up to 256 changes or 16 MiB in memory; a NOC restart, an observation
  gap while FLOOR is unavailable, or an expired cursor requires a reset.
  When FLOOR is unavailable, NOC ends existing streams and returns 503 to new
  ones, never an empty baseline. The ordered feed records NOC's observed
  session and active-goal projections, not every raw Pi event or transient
  coordinator state between reconciliations.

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
browser sessions and end active browser or sync streams at the next successful
refresh. NOC stores no PAT in URLs, logs, diagnostics, or cached responses. The CLI socket, loopback, the LAN, and Tailscale do not bypass auth.

A request with no acceptable bearer token gets **401** with
`WWW-Authenticate: Bearer`, not 503 or 501: 503 already means "coordinator not
ready" here, and a browser cannot tell a revoked token from an outage otherwise.
Origin and Host rejections keep their existing **403**.

The module key stays a plain private file rather than a vault entry: it is a pair
secret between two processes on one machine, and if each read the vault at its own
moment a rotation would leave one side holding a stale key mid-connection. Keeping
it out of 1Password also means a vault outage never interrupts accepted work.

## Verification

`npm test` covers PAT-gated and revocable streams, independent saved cursors
and reset, asset revalidation, and two-module routing while a reply is held.
In a sibling `refAInery-floor` checkout with dependencies installed, run
`node --test tests/noc-hub-integration.test.mjs` for the assembled preview.
Set `REFAINERY_TEST_CHROMIUM` to a Chromium executable to also exercise browser
sign-in, Settings, a filtered transcript with inline media, and reconnect on a
narrow viewport. FLOOR's `npm run test:host` exercises NOC follow-ups and a run
that completes while NOC is stopped, using an offline loopback provider.
