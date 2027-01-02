# refAInery NOC

The Network Operations Center: refAInery's user-facing web server, HTTP API, and
CLI service endpoint, plus the internal hub for out-of-process refAInery modules. FLOOR keeps owning goals, scheduling, and Pi execution; it no
longer needs to speak to a browser directly. See
[`refAInery-spec/requirements/noc-system.sdoc`](../refAInery-spec/requirements/noc-system.sdoc)
for `RF-SYS-044`..`RF-SYS-051` and `RF-SYS-071`.

## What exists today

HELM is the only application UI. NOC serves it directly at `/` and provides
PAT sign-in on the protected listener. Session, goal, configuration and
messaging APIs remain independent of the browser bundle. The private Unix
socket serves goal operations with a PAT on every request.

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

### HELM (SDL2)

Open `http://127.0.0.1:8000/` locally or `/` on the protected HTTPS origin.
There are no alternate application paths or redirects. For live MESS data,
register `moduleKeyFiles.mess` in the private routing config and start MESS.

At startup NOC loads the WASM bundle from the sibling checkout’s
`refAInery-helm/build/noc-helm/` directory. If it is absent, authorized requests to `/` return 503.
See HELM’s README for build and installation commands. NOC serves only named
assets with the cross-origin isolation headers required by WASM. HELM uses the
same SDL client as iOS. Every valid PAT has the same access. The dedicated
loopback listener grants the same access without a PAT, including BUNK. Both listeners
enforce Origin, intent and provider checks. With the HELM bundle installed,
`/api/context` supplies an opaque cache namespace, not a credential. HELM sends
that scope on API calls so an identity change invalidates the open SQLite
projection. Both listeners advertise `bunk: true` when BUNK is enabled.
Local and PAT-backed caches remain separate. A context response without `bunk: true`
(including on older servers) leaves browser BUNK unavailable; other modules
keep using the existing cache scope.

HELM polls `/api/sync?once=1` for the initial snapshot or replay and current
cursor, then the response ends. Live subscribers can still request a `ready`
event after the initial data with `/api/sync?ready=1`. The FLOOR transcript
read accepts `format=text` for clients that render saved content as inert text.

### BUNK V1 (read-only Contacts and Calendar)

BUNK is an in-process NOC module, not a remote hub peer. It has no module key,
RPC grants or mutation endpoints. It is **off by
default** (`404` for the sync route). Set `REFAINERY_NOC_BUNK_STORE` to the
absolute path to the existing store to opt in. Optionally set
`REFAINERY_NOC_BUNK_MY_CARD` to the normalized contact ID (64 lowercase hex
characters). Invalid explicit settings fail startup. BUNK neither owns nor
triggers provider synchronization and makes no store changes. See
[the BUNK wire contract and isolated E2E setup](docs/bunk-sync.md).

### Web bind and port

On the NOC host, open `http://127.0.0.1:8000/` for PAT-free access to all enabled HELM modules, including BUNK. The same-origin and explicit send-intent checks still apply on the local listener.
This HTTP listener is bound only to `127.0.0.1`, trusts local processes rather
than a specific OS user (including for Contacts and Calendar), and still enforces Host, Origin, and mutation checks.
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

Retry an uncertain command with the **same operation ID and exact input**.

| HTTP route | Contract |
| --- | --- |
| `GET /api/status`, `GET /api/roots` | FLOOR readiness and eligible roots. |
| `POST /api/mess/read` | `X-RefAInery-Request: mess-read`; JSON `{ id, event }`. Explicitly sends public and private Matrix receipts and advances the personal marker. |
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

## REC completed media

The V1 media routes use the same protected and trusted-loopback listeners as
other NOC APIs. A supplied HELM cache scope must match. Media responses are
private and not cacheable by intermediaries. These YouTube routes are separate
from the News and Podcasts feed API.

| Route | Purpose |
| --- | --- |
| `GET /api/rec/catalog[?cursor=…]` | Read one bounded REC snapshot page. Follow only its `next` token. |
| `GET /api/rec/artwork?id=…` | Fetch a REC thumbnail by ID. |
| `POST /api/rec/control` | Submit a typed command with a UUIDv4 operation ID, JSON, same-origin `Origin` and `X-RefAInery-Request: rec-control`. Retry an uncertain command with the original ID and body. |
| `GET /api/rec/file?id=…&revision=…` | Download an explicit closed `Range: bytes=start-end` from one completed revision. A supplied `If-Range` must match that revision's strong ETag. |

NOC reads file bytes only through the registered REC peer, in pulls of at most
64 KiB. It waits for downstream drain before making another pull. At most four
file transfers run across the two listeners; excess requests receive
`503 rec_unavailable` without queuing. Cancellation and revocation stop delivery;
a failed continuation aborts an already-started response rather than returning
bytes from another revision. Clients must verify the `206` range, length and ETag
before committing bytes. See `../refAInery-spec/requirements/media-wire.md` for
full wire details.

## REC podcasts

The normal `GET /api/rec/sync` projection carries News and Podcasts membership,
scoped episode references, playback state and the queue version, but no audio
or enclosure URL. `format=doc-v1` still adds the item document descriptor. Fetch
podcast artwork with the item ID and its `artwork` key via `/api/rec/media`.

| Route | REC operation |
| --- | --- |
| `GET /api/rec/audio?id=…&ref=…&offset=…&length=…&version=…` | `rec.audio` reads audio already retained or being acquired automatically. It never requests acquisition. |
| `POST /api/rec/play` | `rec.play` explicitly acquires or reads audio using the same fields (numeric offset/length in JSON) plus `session`. Release it with `{id,ref,session,release:true}`. |
| `POST /api/rec/podcast` | `rec.podcast` applies `checkpoint` (`positionMs`), `complete`, `enqueue`/`remove` (`queueVersion`), or `move` (`queueVersion` and `beforeId`, empty for end). Each takes `operationId`, `id` and `action`. |
| `GET /api/rec/receipt?operationId=…` | `rec.receipt` recovers the original read or podcast acceptance. A missing receipt is distinct from an unavailable peer. |

The POSTs require same-origin JSON and the respective `X-RefAInery-Request`
intent (`rec-play` or `rec-podcast`). `rec.read` is unchanged.
Each audio request identifies the episode and its current enclosure by lowercase
64-hex keys. Use an empty version at offset zero for the first pull, then the
returned SHA-256 version for continuations. A successful reply carries one
base64 chunk of at most 196,608 bytes and the validated size and MIME, or
`pending: true` with no bytes. Stale references/versions, unavailable media and
unsatisfiable offsets are errors, not redirects to the publisher.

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
| NOC → FLOOR | `floor.sessionOperation` | `{ op, key?, query?, prompt? }`; `op` is `detail`, `statistics`, `responses`, `read`, `read-goal`, `unread-goal`, `prompt`, or `config`. `read` without a key marks all; `prompt` returns `{ accepted: true }` after Pi starts, not a durable receipt. `query` supplies validated branch/filter/page options. Configuration takes no query options. |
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

Session summaries carry FLOOR's `expiringSince` and `deleteAt` (Unix milliseconds
or null), and `keepForever`. Set protection explicitly with
`POST /api/pi-sessions/:key/retention`, `X-RefAInery-Request: retention` and
JSON `{ "keepForever": true }` or `{ "keepForever": false }`. A successful
response carries the committed state for the session or its whole managed goal.
FLOOR alone schedules deletion. The sync feed drops older replay frames on
removal; clients with stale cursors receive a reset and current snapshot.

The PAT-gated `/api/pi-sessions` returns saved session summaries. Detail at
`/api/pi-sessions/:key` supports `tip`, `offset`, `tier`, `order`, `errors`,
`usage`, and the branch-specific `after` cursor. Hidden tiers are filtered in
FLOOR before data crosses the module interface. Saved inline images come with
the filtered detail, not from a filesystem route; remote transcript images
are not fetched. The detail also exposes `statistics` and `statistics/responses`.
Settings use `/api/config` without query parameters. FLOOR owns its probe cache. NOC also rejects the retired REC `refresh` control; clients read published catalogs and never schedule provider checks. Same-origin POSTs
use `X-RefAInery-Request: read` for `/api/pi-sessions[/<key>]/read`, or
`X-RefAInery-Request: submit` with JSON `{ "prompt": "…" }` for
`/api/pi-sessions/:key/prompt`. If a follow-up reply is lost, check its session
before trying again. All durable transcript and read state lives in FLOOR.

To acknowledge one managed goal, POST `/api/pi-sessions/:key/read?goal=<sync-cursor>` with the same read header. NOC accepts the observed `/api/sync` cursor if it is current or still replayable and no intervening change touched the selected row's `goalRevision`. Receipt updates to other goals do not invalidate queued operations. A reset, missing history, or changed goal fails closed. NOC forwards the observed opaque revision as `read-goal` with `at=<goalRevision>`. FLOOR checks membership, transcript revisions and read receipts before recording unread members together. A stale selection returns 409; refresh and reselect rather than retrying with a newer cursor automatically. No goal-wide receipt is stored.

To mark a fully read goal unread, POST `/api/pi-sessions/:key/read?unreadGoal=<sync-cursor>` with its root key. The same header, cursor and group revision checks apply. FLOOR accepts `unread-goal` only for a managed root and preserves its read timestamp and anchor. Child receipts do not change.

Live detail can supply a `readToken`. POST `/api/pi-sessions/:key/read?at=<readToken>`
with the normal read header to reject a changed transcript (409) instead of
marking unseen additions. The token is a version check, not authorization.
`seenLine` and `seenKind` identify a saved personal chat position when known.
`confirmations` lists steering lines with their request and operation IDs and
only targets confirmed in model context. It does not imply provider success.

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
- Polling clients can pass `once=1` with or without `cursor`. NOC sends the
  same initial snapshot or replay, emits `ready` with the current cursor, and
  ends the response. It does not hold a live subscriber slot.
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

## Send a local image to a MESS chat

Enable `sendImage` on the verified writable account in MESS first (see its
README). From this checkout use the executable directly, or use the package
bin `mess-send-image` if installed. Select the exact Matrix room ID from
`GET /api/mess/conversations` with `sendImage: true`; do not use the title.
The send command immediately submits one local JPEG, PNG or HEIC still
(1 byte to 8 MiB). It does not prompt or open HELM.

```sh
# Default: dedicated NOC listener at http://127.0.0.1:8000
./source/mess-send-image.js --room '!ROOM:example.org' --file '/path/to/photo.jpg'
./source/mess-send-image.js --status OPERATION_ID

# Protected listener: use the same origin and PAT file for send and status.
./source/mess-send-image.js --origin https://noc.example.org --pat-file /path/to/private-pat \
  --room '!ROOM:example.org' --file '/path/to/photo.jpg'
```

Use an owner-only PAT file, never a token on the command line. HTTP origins
are allowed only on 127.0.0.1. No redirects or automatic retries. The CLI
prints the operation ID to stderr before dispatch and the JSON receipt to
stdout. `--operation-id ID` supplies an existing send-format ID (Unix epoch
milliseconds, a hyphen and a lowercase UUIDv4). A send exits 0 only for
`matrix-accepted`, **not** confirmed provider delivery. Exit 1 indicates an
error or failure; exit 2 indicates pending or uncertain outcome. If interrupted
or uncertain, check `--status` with the same origin and credentials. Do not
start a new operation. Receipts expire after seven days.

`POST /api/mess/send-image` requires matching Origin, `Content-Type: application/json`
and `X-RefAInery-Request: mess-send-image`. The only fields are `id`, `operationId`
and `image` (canonical standard Base64; no URL prefix, path, filename or caption).
Use `GET /api/mess/send-status?operationId=ID` for status. NOC shares two image
slots across listeners, limits the HTTP body and MESS frame to 12 MiB each,
and retains the 10-second HTTP request intake deadline. The `mess.sendImage`
RPC requires a MESS peer registering `imageSend: 1`. It times out independently
after 32 seconds; the HTTP socket timeout is 45 seconds and CLI deadline 60
seconds. The existing 16 KiB text and read-marker limits do not change.

Run `node --test tests/mess-image.system.mjs` with the sibling MESS checkout
and its codec tools for the isolated end-to-end check. It sends nothing live.

## Chat display images

`GET /api/mess/media` and `GET /api/mess/line-packs/media` accept `rendition=helm-v1` in addition to the usual event/part or account/pack/asset selectors. MESS prepares a bounded JPEG or static PNG behind the same authorization checks. This is a display-only request: never combine it with `download=1`. Without the selector, clients continue to retrieve the original. Display reads can return 413 (source too large) or 422 (unsupported or invalid image); service failures remain retryable. No URL or file path is accepted.

## Document reads (`doc-v1`)

Use `format=doc-v1` on REC `sync` and `bodies`, MESS Mail `read`, `thread`,
`sync` and `content`, MESS Chat `history`, `event` and `relations`, and FLOOR
`/api/pi-sessions/<key>` detail. Use each existing owner ID and cursor. Mail
sync accepts only one of `since`, `page` and `bodies` per request. Chat `event`
can select a zero-based `part`; FLOOR piece reads use `line`, `card`, `piece`
and the same branch, order and filters as the detail projection (no `after`).

Continue an exact body read with its `revision` and the `nextOffset` from the
last page. To hydrate a descriptor, start at offset `0` with its revision.
REC body continuation takes one `refs` value. For FLOOR only, `offset` without
a piece locator still means a transcript page offset. A changed revision is
409; restart at zero. Missing objects and permission failures are not body
states. Successful JSON is at most 1 MiB; ready pages carry at most 64 KiB of
UTF-8 Markdown from a body at most 2 MiB. Large projections can carry
body descriptors instead of pages without dropping owner records.

For a V1 REC illustration, add the owning item's current `ref` to the existing
`media?id=…&asset=…` request. NOC requires a V1 declaration before proxying
and REC rechecks the match at the media route. Mail attachments use the
separate binary route. Legacy plain Mail reads remain available, but NOC
rejects `content?format=html` and does not relay old HTML or HTML referrals.

The producers own Markdown, availability, revisions and grants. NOC checks
the request and response, rechecks the PAT/session before delivery, and
relays valid values unchanged through the existing registered peers. An
incompatible or invalid peer response fails closed; no fallback parser,
body cache or SSE body delivery is introduced.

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
and reset, HELM hosting and route isolation, and two-module routing while a reply is held.
In a sibling `refAInery-floor` checkout with dependencies installed, run
`node --test tests/noc-hub-integration.test.mjs` for the assembled API tests.
For the browser, build WASM and run `node --test source/tests/browser-mess.test.mjs`
in the HELM checkout. FLOOR's `npm run test:host` exercises NOC follow-ups and a run
that completes while NOC is stopped, using an offline loopback provider.
