# BUNK V1 local provider

`source/bunk/provider.js` exports `await readBunk({store, myCard, from, until, zone})`.
Supply an absolute neverest pimdir directory, optional **BUNK contact ID** (not a UID
or CLI number), two civil YYYY-MM-DD bounds and an IANA display zone. The lower
date is included, the upper excluded. The caller computes the rolling window;
the provider rejects reversed, empty and longer-than-1,098-day windows.

Returns an array of book, calendar, contact and occurrence rows. Details are
plain text, not HTML or actions. An exception means **keep the prior replica**.
The only public read error is `BUNK provider unavailable`. This layer does not
perform authorization, transport pagination, caching, or upstream synchronization.

## Offline boundary

The installed CLIs use io-pimdir. Its local 0.19.1 source opens SQLite with
read/write flags even for client access. Never point a CLI or SQLite connection
at the supplied directory. The provider instead:

1. Makes a private directory under /tmp. Copies pimdir.db and its WAL if present
   (reflink where possible), **not** the shared-memory file, locks or user config.
   Rejects rollback journals and changes to DB/WAL identity, size or timestamps
   during copying. This is an optimistic snapshot of a trusted local store,
   not coordination with the writer. A concurrent update can require a retry.
2. Opens the copy with node:sqlite readOnly. Inventories collections by account
   and kind, and live seq/object_hash pairs for completeness checks. Copies only
   referenced vCard and iCalendar objects. The temporary database still contains
   **private metadata from the shared store**; temporary body files can contain
   photos and non-event components. Allow space for this copy. Cleanup is in a
   finally block; abrupt process death can leave a private temporary directory.
3. Uses a fresh TOML file (0600), private HOME/XDG paths and working directory,
   TZ set to the display zone, and executables on the server's trusted PATH.
   No inherited account environment, network backend or credentials. One config
   per account, with the selector omitted for an ungrouped store:

   ```toml
   [accounts.local]
   default = true
   pimdir.root = "/tmp/<private-directory>/store"
   pimdir.account = "<source-account>"
   ```

4. Checks CLI IDs, etags against object hashes, listing completeness, error
   arrays, pagination and row uniqueness. Missing bodies are **not** an empty
   result. Nonzero exits, malformed data, timeouts (60 seconds per invocation)
   and output exceeding 64 MiB per stream fail the read. No CLI diagnostics
   or raw records are included in the result.

## Tested executable contract

Cardamum 0.3.0 and Calendula 0.2.0, both with global arguments
`--config <temporary-file> --account local --backend pimdir --json`:

| Tool | Commands after global arguments | JSON array |
| --- | --- | --- |
| cardamum | addressbook list | addressbooks |
| cardamum | card list -k BOOK --page-size 100 | cards |
| calendula | calendar list | calendars |
| calendula | item list -k CALENDAR --page-size 100 | items |
| calendula | event list -k CALENDAR --from LOWER --to UPPER | events |

All responses have an errors array. Record listings return nextPage (null at
completion); pass non-null cursors back with --page-token. Collection IDs
are passed in full. The only recurrence engine is bounded event list, **not
search**. Help describes inclusive UTC date bounds; the adapter pads the civil
window by one day on either side and filters exact overlap in the display zone.
All-day ends stay exclusive. Timed output uses UTC seconds; details use local
wall time and identify the display and, when different, event zone.

The card summary flattens or omits labels, repeated fields, phonetics, nicknames,
birthdays, URLs and addresses. The verified local vCard supplies those details
without a separate process per contact. Calendar item JSON supplies component
kind, URL, recurrence description, alarm reference point and cancellation
information absent from expanded rows. In particular a cancelled exception
without DTSTART can otherwise appear as a regular occurrence. Never return
a VALARM payload, photo, UID or arbitrary extension. Nonempty task-only lists
are excluded; empty calendars are kept because collection JSON doesn't distinguish
an empty reminder list from an empty event calendar.

IDs are lowercase SHA-256 over JSON arrays: [type, account, collection ID],
then [contact, book ID, CLI card ID] or [occurrence, calendar ID, CLI item ID,
original recurrenceId or null], with type names as strings. Names, current
times, etags, display zone and window do not participate. Stability depends
on the store retaining the same public record IDs.

## Focused verification

Run `node --test tests/bunk-provider.test.mjs` from the NOC worktree.
The command builds only synthetic stores. Real-CLI cases use the local Cargo
registry's io-pimdir-0.19.1/spec/migrations/storage/0001_init.sql
(storage-draft-15); alternatively set BUNK_TEST_SCHEMA to that migration.
Those cases are skipped when no schema is found. They require both executables
on PATH and Python 3 with libblake3.so to name synthetic objects. Python and
the migration are test-only. The subprocess contract double and direct field
tests run without the Cargo fixture.

Compatibility is limited to the tested storage and CLI contracts. This is not
a general vCard/iCalendar codec: expect UTF-8, standard folding and text
escaping, and one VEVENT family per event item. Unsupported encoded display
properties or malformed objects can fail the entire read. Recurrence and
time-zone interpretation depend on Calendula; richer scheduling semantics
and arbitrary vendor extensions are outside V1. No live data, network PIM,
service, or deployment verification is part of this test.
