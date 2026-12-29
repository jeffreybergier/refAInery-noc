# BUNK V1 sync wire and isolated E2E

## Request and response

```http
GET /api/bunk/sync?from=2027-02-28&until=2030-03-01&zone=Asia%2FTokyo
```

Send `Authorization: Bearer <PAT>` or an existing PAT-bound NOC session cookie.
The local listener also requires one of these proofs for BUNK. A browser should
use the PAT-protected NOC origin and its authenticated cache scope. With a HELM
bundle installed, authenticated `GET /api/context` advertises eligibility with
`bunk: true` only on that listener when enabled. A missing flag means the browser
must not enable BUNK. The PAT-free local context is not a BUNK cache scope. Do
not put a PAT in the URL. There is
no module RPC or control-socket equivalent. NOC checks authorization again
before returning the response, including after a provider read.

`from` and `until` are inclusive/exclusive civil dates in the named IANA
`zone`. The pair must be obtainable by clamping a client civil date minus 12
calendar months and plus 24 calendar months, then adding a day to the latter.
NOC does not substitute its own current date, so both a client crossing
midnight and a test with a frozen date can finish a sync. The sample uses
February 29, 2028. `cursor` is optional and must be 64 lowercase hex characters.
No other or repeated parameters are accepted. Only a bodyless `GET` is allowed.

A successful `200` is private and not HTTP-cacheable. There is no envelope:

```json
{"from":"2027-02-28","until":"2030-03-01","zone":"Asia/Tokyo","cursor":"0000000000000000000000000000000000000000000000000000000000000001","reset":true,"more":false,"rows":[]}
```

Each page contains up to 100 rows and at most 1 MiB of UTF-8 JSON including
the response metadata. The cursor above is illustrative, not a usable
server cursor. The only row shapes are:

| Type | Other keys (`type` and `id` are always present) |
| --- | --- |
| `book` | `name` |
| `calendar` | `name`, `color` (`#rrggbb` or empty) |
| `contact` | `parent` (book ID), `name`, `sort`, `mine` (boolean), `fields` |
| `occurrence` | `parent` (calendar ID), `title`, `location`, `start`, `end`, `allDay` and `recurring` (booleans), `fields` |
| Tombstone | `deleted: true` (with the original row `type` and `id` only) |

IDs and parent IDs are source-scoped, stable 64-character lowercase hex IDs.
`fields` is an ordered array of display-ready `{label,value}` strings. Occurrence
fields include the occurrence's times in the requested display zone. All-day
start/end use `YYYY-MM-DD`; timed start/end use UTC `YYYY-MM-DDTHH:MM:SSZ`.
Event end is exclusive. Raw provider data, arbitrary keys, and portraits are
not part of this interface.

## Replication

- Start without a cursor. Stage rows separately from the visible replica.
  `reset:true` starts a complete replacement, once on the first page only.
- While `more:true`, repeat the same window and zone with the returned `cursor`.
  A continuation replays the same immutable page when retried and returns
  `reset:false`. If NOC has discarded the run, it instead returns a new first
  page with `reset:true`; discard the earlier staging in that case.
- Atomically publish the staged result, coverage and **final** cursor only on
  `more:false`. Subsequent requests use that committed cursor. A known version
  for the same PAT (or a session bound to that PAT) yields changed/new rows and
  deletion tombstones, including rows entering or leaving a changed window.
  Unchanged data can yield an empty delta. An unknown, mismatched, or expired
  cursor starts a fresh replacement. Do not publish a partial update or treat
  a non-200 as an empty source.

Runs are process-local. The newest eight runs are retained, with a ten-minute
continuation lifetime and a 24-hour committed-cursor lifetime, both measured
from creation. Restarts and eviction can require a reset sooner. NOC admits up
to two concurrent source reads and caps each normalized snapshot at 50,000 rows
and 16 MiB of serialized rows.

A first-page read that takes six seconds returns the existing retryable `503`
before HELM's roughly eight-second transport deadline. The read keeps its slot
until completion, even if the client disconnects. Requests for the same PAT
identity, exact window (including zone), and supplied base cursor (including no
cursor) share that read; after the deadline and before completion they get `503`
without restarting it. If the deferred read succeeds, one matching authorized
retry can claim the first page for up to 90 seconds after completion. NOC holds
at most two unclaimed results, evicting the oldest if necessary. Provider
failures are not held for pickup. Reauthorization still applies to each request;
a PAT-bound session and its Bearer PAT share the same identity. Normal reads
that finish before the deadline are not cached for pickup, and a new read after
pickup goes back to the source. The normal immutable continuation and delta
rules apply once the first page is served. This is process-local retry handling,
not a durable queue, a provider cancellation deadline, or an HTTP cache.

NOC returns `400` for malformed requests, `401`
for missing/invalid/revoked PAT authentication, `403` for rejected request
origins, `404` when disabled, `405` for unsupported methods, `502` for unavailable,
invalid, incomplete, or oversized provider results, and `503` when a source read
is deferred or the read slots are busy. Errors never carry provider messages or
source details.

## Inject into a real, isolated NOC

Run your E2E harness from the NOC worktree. Use the actual dual HTTP listeners
with ephemeral loopback ports, an in-memory PAT store with a test-only PAT, and
an injected source. Supply the isolated suite's FLOOR hub if it needs other
NOC facilities; BUNK itself does not use it. Point `helmDirectory` at the
isolated WASM bundle for browser E2E; native clients only need the HTTP origin.

```js
import { createPatStore } from './source/pats.js';
import { listenForWebListeners } from './source/web.js';

// fixturePat and syntheticRows belong to the isolated harness, not production.
const pats = createPatStore(() => [fixturePat]);
await pats.refresh();
try {
  const noc = await listenForWebListeners({
    hub: {}, pats, port: 0, localPort: 0,
    // helmDirectory: '/absolute/path/to/the/isolated/bundle',
    bunk: { store: '/synthetic/pim', readBunk: async () => syntheticRows },
  });
  try {
    const origin = `http://127.0.0.1:${noc.web.port}`;
    // Point HELM or the HTTP test client at origin. Authenticate with fixturePat.
    await runClient(origin);
  } finally { await noc.close(); }
} finally { pats.close(); }
```

The fully normalized fixture can change between provider calls to exercise
updates, tombstones and source failures. Omit `readBunk` and supply the
absolute path to a **disposable synthetic store** to exercise the default
provider through the same listeners. NOC calls `readBunk({store,myCard,from,until,zone})`
from `source/bunk/provider.js` by default. A successful provider result must be
a complete array for that window, including all referenced collections; the
provider must throw rather than return partial data on source failures. No live
PIM, config files, credential provisioning, daemon, or module route is needed
for the injected test.
