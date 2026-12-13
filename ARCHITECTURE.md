# Architecture

Start with `src/index.ts` for package exports and `src/bot.ts` for the application API. `Bot` owns one internal `Client`. Applications supply the signer, authorization policy and business logic.

```text
DM inbox ──────────┐
Public filters ────┼─► verify input ─► claim ID ─► queue by conversation or thread
bot.dispatch() ────┘   unwrap DMs                         │
                                                          ▼
                                               middleware (use)
                                                          │ next()
                                                          ▼
                                               save DM, then route
                                                  ├─ matching command
                                                  └─ otherwise handle()
```

The diagram follows a new, eligible incoming event. Claiming its ID prevents another attempt, even if middleware stops or a handler fails. [History and duplicate rules](docs/API.md#event-processing-flow) determine which inputs reach the queue.

## Module responsibilities

| Layer | Modules | Responsibility |
| --- | --- | --- |
| Application | `examples/live/`, application code | Configuration, ready output, signals, provider adapters and periodic retries |
| Bot | `bot.ts`, `bot-handlers.ts` | Public lifecycle and messaging API, middleware, commands and sessions |
| Internal client | `client.ts` | Lifecycle, verified intake, conversation queues and coordination of lower layers |
| Commands | `nipcd.ts`, `command-schema.ts`, `commands.ts`, `command-discovery.ts` | Pure schemas/parsing, durable public reconciliation, and read-only discovery |
| Signers | `signer.ts`, `signers/`, `signers.ts` | Account capabilities and the internal protocol bridge |
| Protocol | `protocol.ts`, `modes.ts`, `nip4e-compat.ts` | Envelope verification, mode policy and authenticated peer-key evidence |
| Keys and metadata | `keys.ts`, `metadata.ts`, `messaging-metadata.ts`, `announcements.ts` | Identity public key announcements, verified metadata and relay lists |
| Network | `relay-pool.ts`, `relay.ts`, `subscription-manager.ts`, `inbox.ts` | Physical connections, bounded operations, reconnect demand and history recovery |
| Persistence | `store.ts`, `storage.ts`, `storage-sqlite.ts` | Internal SQLite state and replaceable message/state persistence (`message-storage*.ts`) |

Command discovery reads metadata without installing handlers or publishing anything. `command()` resolves kind scopes and validates object definitions before registering them in the same command pipeline.

## Construction and ownership

`new Bot({ signer })` captures configuration. Register handlers on the resulting Bot. Startup resolves the public key and opens persistence. The Bot closes its built-in resources. Injected signers, transports and message storage remain application-owned.

## Startup and shutdown

1. Construct the Bot and register handlers and the full command set.
2. `start()` first reads the account’s verified relay and Blossom announcements. The inbox uses `dmRelays`, shared `relays`, the verified kind 10050 list or the built-in defaults in that order. Omitted read, write and Blossom settings inherit the account lists. It publishes changed lists and key metadata, reconciles the public command catalog when enabled, and merges configured profile fields into the latest verified kind-0 event before publishing any profile changes.
3. Startup opens inbox subscriptions and retries outgoing publications. It never replays claimed business inputs. Command reconciliation, when enabled, must succeed on every write relay. One ready DM replica can serve the Bot while other DM replicas reconnect.
4. After startup the live runner prints the npub, hex public key and Nostr URI.

Stop cancels subscription/reconnect demand and drains intake, handlers and SDK work. Close then releases owned resources. Application timers are stopped and awaited before their injected dependencies are closed. Handler calls to self-draining `idle`, `stop` or `close` reject; `requestStop()` requests shutdown without waiting on the caller.

## Incoming messages

See the [event processing flow](docs/API.md#event-processing-flow) for the complete path from authentication to outgoing publication.

Giftwrap and seal signatures, rumor hash/author, times and one-to-one routing are verified before persistence. After verification, internal SQLite checks the persisted first DM activation time per identity and database against the inner rumor timestamp; both live delivery and catch-up use this guard. Eligible incoming DMs claim their canonical ID in the account/mode scope before any business middleware. Multiple giftwraps for the same rumor do not create multiple attempts.

- Live DMs and DMs recovered since first activation share a serial queue per conversation. Different conversations can proceed concurrently.
- A middleware stop, failure or crash does not reopen the claim. The SDK does not store an incoming callback payload to replay.
- Routing saves the incoming DM in private history. Outgoing self copies can populate history without running handlers. Initial public history normally claims IDs only. See [read-window timing](docs/RELAYS.md#relays-that-omit-eose).
- Conversation history and outgoing publication have separate lifecycles from the ID claim. Applications own durable jobs, session coordination and idempotency for external effects.

## Outgoing messages

A private text reply adds the parent rumor ID as an encrypted `e` tag only when given `replyTo`. Private file replies add that reference automatically. Outgoing kind-7 reactions use the same private envelope and durable outbox. Private history and dispatch accept kind 14 text and kind 15 file messages. Kind 15 uses the normal middleware and fallback handler and bypasses text command matching. Attachment retrieval is explicit, and verified plaintext files are stored by hash in a local per-account cache. Recipient metadata is resolved before queuing. A temporary outgoing message handoff and exact signed envelopes commit together before publication; the message is then inserted into MessageStorage before normal send publication. Each recipient/self envelope requires at least one relay ACK. Failure keeps the bundle pending; retries reuse its IDs and ciphertext.

Relay acceptance does not establish delivery or reading. A new `send()` call creates a new logical message.

## Public commands

`command-schema.ts` derives published argument metadata from a Zod 4 object. Middleware precedes command matching and validation. Invalid arguments skip both the command and fallback. A handler can check the sender and validated arguments before acting.

Each command has one kind `31992` coordinate derived from its local trigger; user-installed kind `10992` lists are untouched. Startup uses broad author-scoped definition snapshots without querying withdrawals; local pending kind 5 operations remain durable. Independent discovery verifies author-scoped definitions and withdrawals without a membership list.

Reconciliation queries each write relay separately, combines signed definitions/deletions with durable retry state, publishes additions/updates/withdrawals, and commits the complete catalog last. Known truncated queries fail rather than becoming deletion evidence. Every write destination must ACK before advancing.

By default `start()` publishes new and changed definitions and withdraws missing ones. With `announceCommands: false`, handlers still run locally and the remote catalog stays untouched.

Startup checks the remote catalog. Runtime registrations schedule a background update. If the registry changes during a scan, the client repeats the scan with the latest definitions. `flushAnnouncements()` waits for outstanding changes or retries pending publications. Command updates do not reopen subscriptions.

## Protocol and keys

Both modes use the signer’s identity key and accept standard and extension envelopes. Replies use the triggering seal's n key or its author's public key. Proactive sends use verified peer evidence. The mode selects the self-copy seal format and local namespace for messages, sessions, checkpoints and business work.

Startup persists the signed identity declaration before publication. A failed publication can retry the same signed event. See [messaging identity](docs/KEYS.md) for upgrade behavior.

A remote signer sees NIP-44 plaintext it processes. Operational signer failures remain retryable and prevent recovery checkpoints from advancing.

## Network and storage limits

One nostr-tools AbstractRelay per configured relay URL shares operations and AUTH; the Node socket adapter preserves exact paths and queries. Connect/EOSE/ACK/AUTH budgets are separate. Inbox owns durable reconnect demand and bounded overlap paging; the physical pool does not independently reconnect.

The NIP-46 signer uses an `AbstractSimplePool` adapter backed by its own `WebSocketTransport` instance. It shares the physical relay implementation with Bot traffic and reopens missing response subscriptions on demand. Closing the signer releases its relay connections, including connections to relays returned by `switch_relays`.

Recovered frames remain history. Saturated timestamp boundaries, page limits or failed reads leave coverage incomplete. No full archive or durable undecryptable-envelope quarantine is promised.

Store applies AES-GCM when a storage key is supplied, otherwise tagged plaintext. MessageStorage owns retained private conversation records and their diagnostic states. Internal SQLite owns atomic inbound ID claims. Its default sqliteMessageStorage uses indexed native queries. Internal SQLite owns outbox, keys, metadata and temporary cross-store handoffs, and accepts only a database path. Failed history handoffs can be repaired without replaying callbacks or replacing existing message state; internal message copies are removed after successful insertion. Use a fresh database for this storage format; no migration from earlier pre-release formats is provided. The SDK supports one active Client/process per account database. Distributed claims, admission/backpressure limits, pruning, forward secrecy and exactly-once external effects remain outside its scope.

## References and validation

Protocol reference: PsstPsst checkout `5e6940fe6daa130d4143bf457078c3768202cc10`. Relay reference: `d7873d66fd1c0e6dbb0aaa2f55475944c4ba57ce`. Committed fixtures record upstream provenance; generation scripts use disposable keys without loading application state.

Tests cover protocol verification, persistence/restart, command reconciliation, lifecycle concurrency and application readiness. Offline examples use memory transport; loopback tests require socket binding. Optional `PSST_RELAY_BIN` and `PSST_SOURCE` tests exercise external reference implementations when configured. These checks do not establish physical-device interoperability or an independent security audit.

See [API](docs/API.md), [command lifecycle](docs/NIP-CD.md), [messaging identity](docs/KEYS.md), [storage](docs/STORAGE.md), [recovery](docs/RECOVERY.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## Sender authorization

`allowlist` returns ordinary middleware over the authenticated input identity. It checks the verified sender after the ID claim, including for recovered DMs. Put it before any middleware that needs protection.

## Public input isolation

The client supplies subscription filters and verified intake callbacks. The subscription manager owns subscription startup and shutdown. Each subscription manages its own relay replicas through `inbox.ts`. With `dm: true`, a separate subscription receives kind 1059 gift wraps addressed to the account on the effective DM relays. Signed relay events are checked against their filter. Direct intake shares the verification and queue paths. Kind 1059 is decrypted and authenticated before its rumor reaches the common handler pipeline. `public-inbox.ts` validates thread structure and claims non-DM event IDs before enqueueing. Per-root queues and `public:` session keys stay separate from private message rows and peer sessions. Message history, state and listing remain DM-only.

`public-thread.ts` parses legacy/NIP-22 topology, batches a root across legacy `#e` and modern `#E` (plus coordinate variants), and follows only the trigger ancestor branch under one deadline and size/lookup/depth limits. Public replies (kind 1111) and NIP-25 reactions (kind 7) share a durable outbox, configured write/source destinations, and exact-ID retries. Kind 1111 additionally targets the deduplicated, verified NIP-65 read relays of its p/P recipients; the outbox keeps the resolved targets for retry. Transport queries have no cancellation API; a timed-out resolver returns while already acquired transport queries settle under transport budgets. Stop drains active processing and cancels subscription/reconnect demand.

## Event-based delayed actions

Reply, reaction and thread calls resolve a detached original input event into either an exact account-bound authenticated incoming DM record or a reverified public target. Bot exposes that path directly, and handler methods capture independent anchor snapshots and use the same execution. Public target lookup retains no new event-body index: a signed supplied event is sufficient, and only the immediate handler context retains known source provenance. Private thread reads retain the original record cutoff. No job queue or idempotency layer is introduced.
