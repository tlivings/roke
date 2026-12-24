# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- [Clockwork City](examples/clockwork-city/) lets you rewind a railway simulation, raise the bridge
  and compare the original session with a fork side by side in the browser. The caption shows
  when the east bank loses power or how long it stays lit.
- Sample sessions written by 0.1.0, 0.1.1 and 0.1.2 are checked in, and a test reads, folds and
  continues each. `docs/storage.md`, "Compatibility across releases", says when
  `SESSION_RECORD_VERSION` and `SLOT_SCHEMA_VERSION` rise: an added optional key raises neither.
- `AppendRequest.durable` (default `true`). The log passes `false` for a recovery-point commit; a
  `RecordStore` whose every commit is durable ignores it.
- The session record `{ kind: 'rewound' }`, `SessionRead.rewound`, `rewoundAt` on `FoldResult`,
  `PendingRequest`, `OpenSession` and an outstanding `ActionExecutionState`,
  `CoreErrors.REQUEST_OUTCOME_UNKNOWN`, the notice `request outcome unknown`, and `handoff` on
  `SlotImagePointer`, on an `imaged` `SlotImageResult` and on the `imaged` and `restored` slot events.
  Upgrade readers before writers: releases 0.1.0 to 0.1.2 refuse a session that holds the new record
  with `VALIDATION_FAILED`.

### Changed

- A stored record at the current record version that holds a key this release does not define
  is refused with `RECORD_VERSION_UNSUPPORTED` and `details.unknownKeys`, not `VALIDATION_FAILED`:
  a newer release wrote it. Releases 0.1.0 to 0.1.2 still report it as `VALIDATION_FAILED`.
- The first touch of a slot this disk closed with `closeSlot` or `close` reads the image pointer and
  writes it, so the blob sink must be reachable then. A store opened on such a file without `blobs`
  refuses it and says what to do.
- `SLOT_SCHEMA_MISMATCH` says to keep the slot file and open it with a release that reads it. It said
  to delete the file, which discards the sessions in it.

### Changed

- **Breaking:** a reconnect cursor names the host that issued it. Every `HostEvent` carries
  `numbering` beside `seq`, `host.subscribe`'s `after` takes a `HostCursor`
  (`{ numbering, seq }`, or the last event itself) and no longer a number, and `ring reset`'s
  `details.after` is that pair. A cursor from another worker or from before a restart now always
  gets `ring reset`; it used to replay the other worker's events with no notice when its number
  fell inside that worker's ring. Migrate `{ after: seq }` to `{ after: lastEvent }`.

### Fixed

- If a reducer returns state that cannot be recorded, the turn fails with the known action
  result and the last valid state. This also preserves the original error of a failed handoff.
- A non-idempotent action cut off by a closing harness or the turn's deadline is answered
  `ACTION_OUTCOME_UNKNOWN`, as one cut off by a cancel or its own timeout is. It was answered
  `HARNESS_CLOSED` or `DEADLINE_EXCEEDED`, which reads as safe to call again.
- A resume retried after a crash on a session that is not paused fails `SESSION_NOT_PAUSED`, as its
  first attempt would have. It called the model as if it had claimed the pause.
- A slot restored from an image no longer repeats side effects. `closeSlot`, `close` and
  `host.release` publish the image as a handoff, which one restore may take and replay as a restart
  on the same disk would. After any other restore each session records `rewound` at its first write:
  a request that was pending settles `REQUEST_OUTCOME_UNKNOWN` without running, every call left open
  is answered `ACTION_OUTCOME_UNKNOWN` (idempotent ones included), and a pause is void, so a resume
  fails `SESSION_NOT_PAUSED` with `details.rewoundAt`. A request admitted after the restore runs
  normally. A turn that settled entirely after the last image is not in it and cannot be reported.
- A process restarted on a slot it closed cleanly is fenced as it opens the file, not at its next
  image, when another copy took the slot first, and the error lists the files to delete.
- A restore removes a write-ahead log left beside a deleted slot file; SQLite could replay it over
  the restored image.
- A nonpositive search limit returns no hits in both built-in stores.
- A commit the kernel acknowledges survives power loss over `sqliteStore`: admissions, action
  intents, terminal commits with their settlements, halts, attempts and resume claims are fsynced
  before the call resolves. Slot files rest at `synchronous=FULL`; only the commits `turn` would
  stage (`batch-start`, `result`, `batch-settled`), claims and creates skip the fsync, and losing one
  folds as a crash before it. On macOS `fsync` does not flush the drive cache, so the guarantee
  there covers an OS crash only.

### Performance

- Small SQLite searches check the most recent live entries first and stop when enough
  ranked hits match.

## [0.1.2]

### Added

- `HostPolicy.maxReplayEvents` controls how many events each session keeps for a reconnect.
  The default stays at 2,048. Set it to zero for live delivery only. `host.configure` applies
  changes to existing sessions immediately.

### Fixed

- A committed action answer now restores its reducer state after a worker dies mid-turn. When a
  reducer is configured, the answer record carries an optional `sessionState` checkpoint. Upgrade
  readers before writers, since older readers reject the extra field.
- Under step commits, a completed side effect can commit while an earlier parallel call is
  still running. The event stream keeps proposal order.
- `merge` bounds the sources waiting behind a stalled head when concurrency is finite.
- A duplicate send to a settled session respects the host's idle residency limit.
- Slot imaging uses the native SQLite driver on both Bun and Node.
- The process-model example asks the operator to check an uncertain page before retrying.

### Performance

- Small SQLite searches check ranked candidates first, falling back to the full live filter
  when needed. The loop resolves hits without building a map of the entire session.
- Each slotted `host.recover()` scan reads up to four slots concurrently, including when
  restoring cold slots from blob storage.
- Saving a resident session skips a scan of its live entries. The memory store also skips
  pruning when the retention floor is unchanged.
- Oversized structured action results skip parsing when the result bound drops them whole.

## [0.1.1]

### Fixed

- Package `exports`: add a `default` condition alongside `import` on every entry point so CommonJS
  consumers on Node 24+ and Bun can load `@expediagroup/roke` via `require(esm)`.
- `sqliteStore`: read `PRAGMA user_version`, `sqlite_master` table count, and `PRAGMA page_size` in
  one deferred read transaction when opening a slot file so two processes initializing a brand-new
  slot concurrently cannot observe `version === 0` beside newly created tables and raise a false
  `SLOT_SCHEMA_MISMATCH`.

## [0.1.0]

Initial open-source release of `roke`, the durable execution kernel for decision loops that outlive
their workers: an LLM agent, a rule engine, a controller.

### Added

- **Primitives (`roke/core`, `roke/runtime`, `roke/loop`):**
  - Structured execution scopes, streams, guards (iteration limit, duration limit, token budget,
    consecutive errors, repeated pattern), retries, and typed `RokeError` / `CoreErrors`.
  - Model-agnostic `Model<D, S>` (`{ init, evolve, decide }`) and bounded turn loop (`TurnRequest`,
    `TurnResult`, `TurnOutcome`, `TurnOpening`) with decision-step and turn-level commit points,
    pause/resume, steering, delegate composition, and crash recovery (`outcomeUnknown` for
    unsettled non-idempotent actions).
  - Pure session fold (`session-fold`) projecting state from recorded spine entries.
- **Chat (`roke/chat`):**
  - `chatModel`, `systemPrompt`, transcript projection, token estimation, sliding/budget windowing,
    and pluggable compaction hooks.
- **Durable session log (`roke/session`):**
  - Append-only `SessionLog` over `RecordStore`, with `memoryStore` and local per-slot
    `sqliteStore` (native `bun:sqlite` / `node:sqlite`), fencing, slot imaging/restore, change
    feeds, full-text search, retention, erasure, and session forking.
- **Harness (`roke/harness`):**
  - `openHarness` returning a `Harness` composing the loop, executables, extensions, hooks, and
    durable session log, plus `asExecutable` for delegate branches.
- **Host (`roke/host`):**
  - Multi-session `Host` with per-session turn mailboxes, in-process replay rings, request status
    folds (`seedRequestView` / `foldRequestView`), idempotent request admission, steering,
    cross-node cancel, and graceful drain.
- **Conformance suites:**
  - `roke/loop/conformance` (`modelConformance`), `roke/session/conformance`
    (`recordStoreConformance`), and `roke/host/conformance` (`hostConformance`).
- **Examples:**
  - Runnable examples covering single-host walkthrough (`one-log-host`), browser SSE server
    (`simple-server`), terminal REPL (`cli`), multi-process Postgres and routed SQLite slots
    (`scale-out`), tool crash reconciliation (`tool-reconciliation`), durable non-chat Code Mode
    (`code-mode`), deterministic non-chat rule model (`process-model`), five one-file recipes
    (`recipes`), action policies (`action-policy`), observability and call middleware
    (`observability`), MCP tool bridging (`mcp-tools`), compaction strategies, input framing, and an
    OpenAI Responses API adapter (`examples/integrations/models`).
