# Architecture

Chirli is a Node.js SDK for Nostr private messages with text or attachments and explicitly scoped public commands. Applications own authorization, business effects, signer credentials and deployment. `src/index.ts` is the public entry point.

## Module responsibilities

| Layer | Modules | Responsibility |
| --- | --- | --- |
| Application | `examples/live/`, application code | Configuration, ready output, signals, provider adapters and periodic retries |
| Bot | `bot.ts`, `bot-handlers.ts` | Public lifecycle and messaging API, middleware, commands and sessions |
| Internal client | `client.ts` | Lifecycle, verified intake, conversation queues and coordination of lower layers |
| Commands | `nipcd.ts`, `commands.ts`, `command-discovery.ts` | Pure schemas/parsing, durable public reconciliation, and read-only discovery |
| Signers | `signer.ts`, `signers/`, `signers.ts` | Account capabilities and the internal protocol bridge |
| Protocol | `protocol.ts`, `modes.ts`, `nip4e-compat.ts` | Envelope verification, mode policy and authenticated peer-key evidence |
| Keys and metadata | `keys.ts`, `key-sync.ts`, `metadata.ts`, `messaging-metadata.ts`, `announcements.ts` | Key custody, device sync, verified metadata views and relay-list publication |
| Network | `relay-pool.ts`, `relay.ts`, `subscription-manager.ts`, `inbox.ts` | Physical connections, bounded operations, reconnect demand and history recovery |
| Persistence | `store.ts`, `storage.ts`, `storage-sqlite.ts` | Internal SQLite state and replaceable message/state persistence (`message-storage*.ts`) |

Bot owns one internal client. Each queued message runs middleware before routing to a matching command or to the optional text fallback. AI/model adapters belong to applications.

Command execution, publication and discovery are independent: discovery never installs a handler or publishes metadata. `command()` resolves kind scopes and validates object definitions before registering them in the same command pipeline.

## Construction and ownership

`new Bot({ signer })` accepts configuration and handlers synchronously. Startup resolves the public key and opens persistence. The Bot closes its built-in resources. Injected signers, transports and message storage remain application-owned.

## Startup and shutdown

1. Construct the Bot and register handlers and the full command set.
2. `start()` first reads the account’s verified relay and Blossom announcements. Omitted settings inherit them. It publishes changed lists and key metadata, reconciles the public command catalog when enabled, and merges configured profile fields into the latest verified kind-0 event before publishing any profile changes.
3. Startup opens inbox subscriptions and retries outgoing publications. It never replays claimed business inputs. Command reconciliation, when enabled, must succeed on every write relay. One ready DM replica can serve the Bot while other DM replicas reconnect.
4. The live runner prints the identity and QR after startup succeeds.

Stop cancels subscription/reconnect demand and drains intake, handlers and SDK work. Close then releases owned resources. Application timers are stopped and awaited before their injected dependencies are closed. Handler calls to self-draining `idle`, `stop` or `close` reject; `requestStop()` requests shutdown without waiting on the caller.

## Incoming messages

See the [event processing flow](docs/API.md#event-processing-flow) for the complete path from authentication to outgoing publication.

Giftwrap and seal signatures, rumor hash/author, times and one-to-one routing are verified before persistence. After verification, internal SQLite checks the persisted first DM activation time per identity and database against the inner rumor timestamp; both live delivery and catch-up use this guard. Eligible incoming DMs claim their canonical ID in the account/mode scope before any business middleware. Multiple giftwraps for the same rumor do not create multiple attempts.

- An unseen live claim may enter the serial conversation queue; different conversations can proceed concurrently.
- A middleware stop, failure or crash does not reopen the claim. The SDK does not store an incoming callback payload to replay.
- Routing retains an admitted live DM in private conversation history. Passive historical inputs claim only their IDs, while outgoing self copies can still populate private history.
- Conversation history and outgoing publication have separate lifecycles from the ID claim. Applications own durable jobs, session coordination and idempotency for external effects.

## Outgoing messages

A private reply references its parent rumor ID through an `e` tag inside the encrypted event. Outgoing kind-7 reactions use the same private envelope and durable outbox. Private history and dispatch accept kind 14 text and kind 15 file messages. Kind 15 uses the normal middleware and fallback handler and bypasses text command matching. Attachment retrieval is explicit, and verified plaintext files are stored by hash in a local per-account cache. Recipient metadata is resolved before queuing. A temporary outgoing message handoff and exact signed envelopes commit together before publication; the message is then inserted into MessageStorage before normal send publication. Each recipient/self envelope requires at least one relay ACK. Failure keeps the bundle pending; retries reuse its IDs and ciphertext.

Relay acceptance does not establish delivery or reading. A new `send()` call creates a new logical message.

## Public commands

Each command has one kind `31992` coordinate derived from its local trigger; user-installed kind `10992` lists are untouched. Startup uses broad author-scoped definition snapshots without querying withdrawals; local pending kind 5 operations remain durable. Independent discovery verifies author-scoped definitions and withdrawals without a membership list.

Reconciliation queries each write relay separately, combines signed definitions/deletions with durable retry state, publishes additions/updates/withdrawals, and commits the complete catalog last. Known truncated queries fail rather than becoming deletion evidence. Every write destination must ACK before advancing.

Handler registrations and standalone metadata registrations hold independent references. Public metadata cannot change an attached handler's schema. Revocation removes the coordinate globally and invalidates old handler registrations.

Background announcement retry only reconciles dirty/pending command state. Startup and explicit `syncCommands()` still verify the full remote view. Read-only discovery reports a bounded relay snapshot, not global completeness.

## Protocol and keys

Default NIP-17 uses account-key NIP-44. Explicit NIP-4E mode keeps local split messaging keys while retaining account-key crypto for standard peers. Both modes accept supported standard and extension envelopes.

The account keyring is shared across mode scopes; messages, sessions, checkpoints and business work are scoped separately. Rotation persists the candidate and signed declaration before publication, activates after ACK/durable commit, and retains configured retired keys. Unknown advertised own keys cannot be silently overwritten.

A remote signer sees NIP-44 plaintext it processes. Operational signer failures remain retryable and prevent recovery checkpoints from advancing.

## Network and storage limits

One nostr-tools AbstractRelay per configured relay URL shares operations and AUTH; the Node socket adapter preserves exact paths and queries. Connect/EOSE/ACK/AUTH budgets are separate. Inbox owns durable reconnect demand and bounded overlap paging; the physical pool does not independently reconnect.

The NIP-46 signer uses an `AbstractSimplePool` adapter backed by its own `WebSocketTransport` instance. It shares the physical relay implementation with Bot traffic and reopens missing response subscriptions on demand. Closing the signer releases its relay connections, including connections to relays returned by `switch_relays`.

Recovered frames remain history. Saturated timestamp boundaries, page limits or failed reads leave coverage incomplete. No full archive or durable undecryptable-envelope quarantine is promised.

Store applies AES-GCM when a storage key is supplied, otherwise tagged plaintext. MessageStorage owns retained private conversation records and their diagnostic states. Internal SQLite owns atomic inbound ID claims. Its default sqliteMessageStorage uses indexed native queries. Internal SQLite owns outbox, keys, metadata and temporary cross-store handoffs, and accepts only a database path. Failed history handoffs can be repaired without replaying callbacks or replacing existing message state; internal message copies are removed after successful insertion. Use a fresh database for this storage format; no migration from earlier pre-release formats is provided. The SDK supports one active Client/process per account database. Distributed claims, admission/backpressure limits, pruning, forward secrecy and exactly-once external effects remain outside its scope.

## References and validation

Protocol reference: PsstPsst checkout `5e6940fe6daa130d4143bf457078c3768202cc10`. Relay reference: `d7873d66fd1c0e6dbb0aaa2f55475944c4ba57ce`. Committed fixtures record upstream provenance; generation scripts use disposable keys without loading application state.

Tests cover protocol verification, persistence/restart, command reconciliation, lifecycle concurrency and application readiness. Offline examples use memory transport; loopback tests require socket binding. Optional `PSST_RELAY_BIN` and `PSST_SOURCE` tests exercise external reference implementations when configured. These checks do not establish physical-device interoperability or an independent security audit.

See [API](docs/API.md), [command lifecycle](docs/NIP-CD.md), [key custody](docs/KEYS.md), [storage](docs/STORAGE.md), [recovery](docs/RECOVERY.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

## Sender authorization

`allowlist` returns ordinary middleware over the authenticated input identity. It runs only on a claimed live attempt, like other registered middleware.

## Public input isolation

The client supplies subscription filters and verified intake callbacks. The subscription manager owns the active subscriptions, their manual recovery and shutdown. Each subscription manages its own relay replicas through `inbox.ts`. With `dm: true`, a separate subscription receives kind 1059 gift wraps addressed to the account on the supplied `dmRelays`. Signed relay events are checked against their filter. Direct intake shares the verification and queue paths. Kind 1059 is decrypted and authenticated before its rumor reaches the common handler pipeline. `public-inbox.ts` validates thread structure and claims non-DM event IDs before enqueueing. Per-root queues and `public:` session keys stay separate from private message rows and peer sessions. Message history, state and listing remain DM-only.

`public-thread.ts` parses legacy/NIP-22 topology, batches a root across legacy `#e` and modern `#E` (plus coordinate variants), and follows only the trigger ancestor branch under one deadline and size/lookup/depth limits. Public replies (kind 1111) and NIP-25 reactions (kind 7) share a durable outbox, configured write/source destinations, and exact-ID retries. Kind 1111 additionally targets the deduplicated, verified NIP-65 read relays of its p/P recipients; the outbox keeps the resolved targets for retry. Transport queries have no cancellation API; a timed-out resolver returns while already acquired transport queries settle under transport budgets. Stop drains active processing and cancels subscription/reconnect demand.

## Event-based delayed actions

Reply, reaction and thread calls resolve a detached original input event into either an exact account-bound authenticated incoming DM record or a reverified public target. Bot exposes that path directly, and handler methods capture independent anchor snapshots and use the same execution. Public target lookup retains no new event-body index: a signed supplied event is sufficient, and only the immediate handler context retains known source provenance. Private thread reads retain the original record cutoff. No job queue or idempotency layer is introduced.

Command args use a single Zod 4 object. command-schema.ts projects its supported positional subset into unchanged wire CommandArgument metadata at registration. Ordinary middleware precedes decoding/validation. Only recognized target/scope matches can raise a framework terminal InvalidArgsError. Such errors are consumed after centralized observation; operational/business errors are reported without retrying the callback. Args-dependent authorization suppresses invalid-input response hooks; valid authorization and command-only context use Zod's parsed output.
