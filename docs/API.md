# Public API

Use this page to look up a method or option. Follow the [first bot tutorial](TUTORIAL.md) to handle DMs and public posts together. For a complete TypeScript file, see the [meetup bot](../README.md#a-meetup-bot).

## Find a Bot method

| Task | Entry points |
| --- | --- |
| Start or stop | [`new Bot(options)`](#configuration) · [`start`, `idle`, `stop`, `close`](#lifecycle) |
| Receive an event | [`dm`, `subscribe`, `dispatch`](#subscriptions-and-direct-intake) · [Processing order](#event-processing-flow) |
| Route input | [`bot.use`, `bot.command`, `bot.handle`](#routing-methods) · [Zod arguments](#zod-command-arguments) |
| Respond | [Handler context](#handler-context) · [Files](#reply-with-a-private-or-public-file) · [Delayed actions](#replies-and-context-after-a-handler) |
| Send without a trigger | [`send`](#sending-and-history) · [`sendFile`](#send-a-private-file) · [`publishEvent`](#publish-events-and-public-posts) |
| Build a dashboard | [Conversations](#browse-private-conversations) · [Private messages and replies](#query-messages-and-replies) · [Public replies](#query-public-replies) |
| Inspect state | [`dmHistory`](#local-history) · [Messages and sessions](#private-history-inspection-and-sessions) · [Errors](#processing-and-observations) |
| Manage announcements | [Profile](#account-profile) · [Command definitions](#public-commands) · [Relay lists](RELAYS.md#account-announcements) |

For **optional middleware**, import [`allowlist`](#sender-authorization) separately to restrict incoming senders. To restrict [one command](ACCESS.md#restrict-one-command), check `ctx.sender` in its handler.

## Construction

Use Node.js 24+ with ES modules. This example assumes you already have the bot’s private key in `nsecFromYourSecretManager`.

```ts
import { Bot, DEFAULT_READ_RELAYS, nsecSigner } from "chirli";

const signer = nsecSigner(nsecFromYourSecretManager);
const bot = new Bot({ signer, dm: true });
bot.subscribe({
  relays: DEFAULT_READ_RELAYS,
  filters: [{ kinds: [1, 1111], "#p": [await signer.getPublicKey()] }],
});
bot.command({ command: "ping" }, async (ctx) => {
  await ctx.reply("pong");
});
await bot.start();
console.log(bot.pubkey);
```

This example answers any authenticated sender who targets the bot with `/ping`. The reply is private in a DM and public on a note or comment. Choose any combination of these inputs.

| To receive | What to do | When |
| --- | --- | --- |
| Encrypted DMs | Set `dm: true`. Chirli [selects an inbox](RELAYS.md#how-the-bot-chooses-a-dm-inbox) automatically. | In the constructor |
| Public events | Call [`bot.subscribe({ relays, filters })`](PUBLIC.md#public-listening-and-registration) or pass `subscriptions` to the constructor. | Before startup or after `await bot.stop()` |
| A signed event from your app | Call [`await bot.dispatch(event)`](#dispatch-a-signed-event). For a DM, pass the signed outer envelope (kind 1059). | After `await bot.start()` |

Both automatic listeners are off by default. Register handlers before starting. Read `bot.pubkey` after startup. On shutdown, close the Bot before its signer and other resources you supplied.

**Shared account?** Startup treats your registered commands as the complete public catalog by default. Even an empty registry can withdraw existing definitions. Set `announceCommands: false` on instances that should leave the catalog alone. Other [account announcements](RELAYS.md#account-announcements) still run.

## Configuration

| Option | Contract |
| --- | --- |
| `signer` | Required signing and account-key NIP-44 capabilities; see [signers](SIGNERS.md) |
| `database` | SQLite path; default `chirli.sqlite`; `:memory:` is ephemeral |
| `messageStorage` | Retained private conversation history and its diagnostic states; defaults to `sqliteMessageStorage` |
| `sessionStore` | Optional backend for conversation state. See the [custom store example](SESSIONS.md#use-a-custom-session-store). |
| `storageKey` | Optional 32-byte local encryption key; omission selects tagged plaintext |
| `transport` | Injected `Transport`; exclusive with `transportOptions` |
| `transportOptions` | Default WebSocket timeouts and query concurrency |
| `relays` | Shared fallback for relay roles. Setting it alone does not enable DM reception. |
| `dm` | Boolean, off by default. Set `true` to receive DMs and recover missed messages. |
| `dmRelays` | Optional nonempty list of inbox WebSocket URLs. Overrides the shared `relays` setting and the account’s published inbox. |
| `readRelays` | Thread lookups and the advertised NIP-65 read list |
| `subscriptions` | Custom event subscriptions as a list of `{ relays, filters }`. Defaults to an empty list. |
| `writeRelays` | Public metadata/command role; nonempty |
| `announceCommands` | Defaults to true. Set false to leave remote definitions untouched while locally registered commands can still run. |
| `profile` | Optional public account fields: `name`, `bio`, `lightningAddress` |
| `discoveryRelays` | Find peers' NIP-65 relay lists and distribute public account announcements; `[]` omits this role |
| `publicInbox` | Optional `thread` settings for public thread lookups. See [public input](PUBLIC.md). |
| `blossomServers` | Ordered upload servers. Inherits the account list, then falls back to `DEFAULT_BLOSSOM_SERVERS`. Use `[]` to disable uploads |
| `blossomDownloadOrigins` | Additional trusted HTTPS origins for uploaded blob URLs and incoming attachment downloads |
| `attachmentDirectory` | Root directory for verified downloads. Defaults to `<database>.attachments`, or `chirli.sqlite.attachments` for an in-memory database |
| `mode` | `nip17` (default) or `nip4e`. Both use the account key. This setting affects self copies and local storage. See [limited NIP-4E compatibility](INTEROPERABILITY.md). |
| `reconnect` | Retry settings or false; enabled by default |
| `recovery` | Bounded history settings or false; enabled by default |
| `historyLimit` | Initial per-relay giftwrap request limit; default 500 |
| `metadataCache` | Peer cache settings or false; see [relays](RELAYS.md) |

See [relay roles](RELAYS.md) for defaults and account inheritance. The account, mode and storage codec are fixed for a Bot's lifetime. Use a fresh database for this storage format; earlier pre-release databases are not migrated. Preserve credentials, this database and any storage key across restarts.

### Account profile

```ts
const bot = new Bot({
  signer,
  profile: {
    name: "Project Bot",
    bio: "Publishes project updates.",
    lightningAddress: "bot@example.com",
  },
});
await bot.start();
```

`start()` compares configured fields with the latest verified kind-0 event for the account. `name`, `bio`, and `lightningAddress` map to `name`, `about`, and `lud16`. Omitted fields, other metadata keys, and existing event tags are preserved. An explicitly empty string sets that field to an empty string. If all configured fields already match, no new event is published. If no profile is found and there is no local copy, the new event contains the configured fields. A previously verified local copy can restore a missing profile.

Profile lookups use the effective write relays, up to five write relays from the account's previous announcement, and discovery relays. The updated profile goes to the effective write relays. A failed lookup or unparseable profile is reported to `onError` and leaves the remote profile untouched. A publication failure is also reported to `onError`. On the next startup, Chirli reads the profile again before trying an update.

The live examples accept `CHIRLI_PROFILE_NAME`, `CHIRLI_PROFILE_BIO`, and `CHIRLI_PROFILE_LIGHTNING_ADDRESS` in `.env.chirli` or the environment.

## Lifecycle

| Method | Behavior |
| --- | --- |
| `start()` | Resolve the signer, announce the [identity public key](RELAYS.md#account-announcements), sync relay lists, profile and enabled command announcements, open inboxes and retry pending deliveries. |
| `idle()` | Drain ordered crypto intake and currently queued handlers |
| `requestStop()` | Request shutdown from a handler without awaiting its own drain |
| `stop()` | Cancel subscriptions/timers/recovery and drain current work; Bot stays reusable |
| `close()` | Stop and release internally owned resources; idempotent |
| `syncHistory()` | Scan the active DM subscriptions' bounded recovery windows |
| `flushAnnouncements()` | Retry pending account metadata and command changes. [Account list retries](RELAYS.md#account-announcements) pause after an incomplete startup lookup. |
| `flushOutbox()` | Retry persisted message bundles; aggregate failures after attempting the snapshot |

`start()` does not render or return the identity. After it completes, `bot.pubkey` is the bot account’s 64-character lowercase hex public key. Applications can display it as text or derive a link or QR payload:

```ts
import { npubEncode } from "nostr-tools/nip19";

await bot.start();
const uri = `nostr:${npubEncode(bot.pubkey)}`;
```

Concurrent start calls share readiness/failure; a start during stop waits for teardown. Startup waits for at least one relay to be ready for each configured filter with relay destinations. When enabled, command reconciliation requires every write relay. Other replicas can continue recovering. History scans may report incomplete coverage without failing startup. Start does not await every business handler.

`idle()` is not a remote synchronization or delivery barrier. `idle()`, `stop()` and `close()` reject inside message handlers because they would wait on themselves. Use `requestStop()` there, then drain outside the handler. Once stopping begins, `bot.dispatch()` rejects new events before claiming their IDs. Work already queued for processing can finish; inputs still being decrypted are not admitted after stop.

Await application-owned sends and stop/await application timers before closing Bot. SDK shutdown drains its own work; it cannot cancel arbitrary application effects. One active Bot/process per account database is supported.

## Event processing flow

For a new `/ping` in a DM or public reply, Chirli checks the sender, records the event ID, runs middleware and calls the command handler. Here’s where processing can stop.

| Step | What happens |
| --- | --- |
| 1. Verify the event | Chirli checks signatures and event IDs. DMs must pass sender, recipient and first-activation checks. Notes and comments must have valid thread structure. Relay events must match the source relay’s filters. Direct `dispatch()` skips those filters. |
| 2. Record the ID | SQLite records the inner message ID for a DM or the signed event ID for public input, scoped to the account and mode. Duplicate IDs stop here, even after a restart. |
| 3. Run middleware | Each conversation or public thread has its own queue. Middleware runs in registration order. Returning without `next()` stops processing before the DM enters history. |
| 4. Choose a handler | Chirli saves the incoming DM to history. It validates arguments for a matched command and sends unmatched input to the fallback. Public input bodies stay out of local message history. |
| 5. Send the reply | Chirli stores the outgoing event before publishing. Startup, reconnect or `flushOutbox()` can retry the same signed event. Relay acceptance doesn’t confirm that anyone received or read it. |

**If a handler fails**, the ID stays recorded. A crash can prevent a handler from finishing or even starting. For work you need to retry, save a job keyed by `ctx.input.id`. Retrying a reply never runs the handler again.

**During recovery**, incoming DMs follow the same rules as live messages. Eligible copies of your own sent DMs can enter history without running middleware. Initial public history normally stops after step 2, which also suppresses later live duplicates. See [relays that omit EOSE](RELAYS.md#relays-that-omit-eose).

## Routing methods

Use `bot.command()` for names like `/list` and `bot.handle()` for unmatched input. Use `bot.use()` for checks that should run before both.

| Method | Behavior |
| --- | --- |
| `use(fn)` | Append middleware before message routing |
| `command(definition, fn)` | Register a command with optional scopes and an optional typed argument schema |
| `handle(fn)` | Register one fallback. Call the returned unsubscribe function before replacing it |
| `catch(observer)` | Observe uncaught processing errors. See [error hooks](#processing-and-observations) |
| `getCommandDefinitions()` | Detached snapshots of this Bot's active definitions |

### Which handler runs?

Chirli calls the first matching command with `(ctx, args)`. Returning early from that handler skips the fallback. If no command matches, the fallback receives `ctx` alone. See [handler context](#handler-context).

When a command matches but its arguments are invalid, Chirli raises `InvalidArgsError` and skips both handlers. [Show a usage hint](TUTORIAL.md#4-arguments-and-validation).

### Command names and scopes

The published `d` equals the command name; custom `id` and the old string shorthand are rejected. Omit `scopes` to use `["kind:14", "kind:1", "kind:1111"]`. An explicit list replaces the defaults and must contain at least one supported kind. Duplicate kinds are rejected. Kind 15 files go through middleware and `handle()` because their content is an attachment URL.

### Replies and session changes

`ctx.input` and `await ctx.thread({limit})` work across private and public input. `ctx.reply()` and `ctx.react()` stay encrypted for private input and publish kind 1111 and kind 7, respectively, for public input. Use Bot methods for local private history inspection. See [public inputs and threads](PUBLIC.md) for explicit inbox configuration, target rules and coverage limits.

[Session](SESSIONS.md) reads, middleware, handlers and session saves share one error boundary. `catch()` observes failures without reopening the ID, and observer failures do not replace the original error. Session writes are buffered and commit when middleware returns successfully, even after an intentional short-circuit; an uncaught exception skips the session commit.

## Handler context

| Read or call | Meaning |
| --- | --- |
| `ctx.sender` | Verified author’s account public key in lowercase hex |
| `ctx.input.kind`, `ctx.input.text` | DM text (14), file (15, empty text), note (1), comment (1111) or another admitted public kind |
| `ctx.input.id`, `ctx.input.event` | Inner message ID and decrypted rumor for a DM, signed event ID and full event for public input |
| `ctx.input.createdAt` | Unix seconds. Stored DM `Message.timestamp` uses milliseconds. |
| `ctx.input.file` | Optional [private attachment](#receive-and-download-a-private-file). Downloads are explicit. |
| `ctx.args` | Validated arguments in command handlers only. Also passed as the second handler argument. |
| `ctx.session` | State for this DM conversation or public thread. [Session methods](SESSIONS.md) |
| `await ctx.thread({ limit: 10 })` | Earlier context, excluding the current input. Inspect `entries`, `coverage` and `complete`. |
| `await ctx.reply(text)`, `await ctx.react("👍")` | Private on a DM and public on a public event. To quote a DM, [pass `replyTo`](#replies-and-references). |

## Processing and observations

Use `bot.use()` to count inputs or time `await next()` across commands and the fallback. To inspect saved DMs, call `dmHistory()` or `getMessage()`. See [routing methods](#routing-methods) for handler registration.

| Hook | When it runs | Return value of registration |
| --- | --- | --- |
| `bot.use(fn)` | In registration order. Wrap `await next()` in `try/catch` to handle a downstream error. | The Bot |
| `bot.catch((error, ctx) => …)` | Observes uncaught processing errors with handler context. A second registration replaces the first. | The Bot |
| `bot.onError((error, message) => …)` | Receives operational errors and uncaught business failures. Verified DM context is optional. Multiple observers can listen. | An unsubscribe function |

An uncaught business error can reach both `catch` and `onError`. A framework `InvalidArgsError` normally reaches `catch` only. Neither observer retries the handler. Chirli has no default logger. Keep message text and credentials out of diagnostics.

**Migrating from the older API.** Replace `bot.observe()` and `requestTiming()` with application middleware for input counting or processing metrics. Use private history if you need to inspect what was saved. Remove the legacy `nip4eCompatibility` option from your configuration.

## Subscriptions and direct intake

Set `dm: true` to receive DMs. At startup, Chirli publishes changes to an explicitly configured inbox (`dmRelays` or shared `relays`). Otherwise it reuses the account’s verified kind 10050 announcement. If none exists, it uses and announces `DEFAULT_DM_RELAYS`. See [relay selection](RELAYS.md) for lookup sources and empty lists.

The DM switch controls automatic intake and recovery. Sending DMs and direct dispatch also work with reception off. When enabled, Chirli subscribes to kind 1059 with a `#p` filter for the Bot's public key. `historyLimit` sets the initial per-relay fetch size (default 500).

Set `subscriptions` in the constructor for other signed events, or call `bot.subscribe({ relays, filters })` to append one entry at a time. Each filter applies to its item's relays. The Bot starts with no custom subscriptions. Add entries before calling `start()` or after awaiting `stop()`. Registrations persist across restarts of the same Bot instance. `subscribe()` returns the Bot for chaining.

```ts
const bot = new Bot({
  signer,
  dm: true,
  subscriptions: [
    {
      relays: ["wss://notes.example"],
      filters: [{ kinds: [1], "#t": ["chirli"] }],
    },
  ],
});
bot.subscribe({
  relays: ["wss://replies.example"],
  filters: [{ kinds: [1111], "#P": [await signer.getPublicKey()] }],
});
await bot.start();
```

Events only need to match one filter. Gift wraps received by a custom subscription are ignored. Use the private inbox or direct dispatch to process them.

### Dispatch a signed event

After startup, pass a complete signed Nostr event from your application. A direct call skips subscription filters and has no source relay. A command with a `relay:` scope cannot match it. It shares verification, ID claims, middleware and command routing with relay input.

```ts
const result = await bot.dispatch(event);
if (result === "queued") await bot.idle(); // Only outside a handler.
```

| Result | Meaning |
| --- | --- |
| `"queued"` | Accepted for processing. Middleware can still stop the event. The handler may still be running. |
| `"duplicate"` | Already seen, possibly through another relay, a history read or an earlier dispatch. |
| `"ignored"` | No handler work was queued, for example an ineligible private message or an outgoing self copy. |

An invalid outer ID or signature rejects the call. For a DM pass the signed kind 1059 envelope, even with `dm` disabled. Chirli decrypts and authenticates it. The handler receives the inner kind 14 or 15 message. Bare rumors and seals cannot substitute for the envelope. For delayed replies use [the original handler event](#replies-and-context-after-a-handler).

A stored private `Message` contains rumor `id`, identity `sender`, peer `conversation`, `text`, millisecond `timestamp`, `source`, `direction`, verified `rumor`, optional parent `replyTo`, and optional transport `relay`. Relay provenance is not author-signed. Deduplication uses account/mode + rumor ID, not giftwrap ID.

## Sending and history

`send(peerPubkey, nonemptyText, options?)` returns `{id, status}`, where status is `relay-accepted` or `pending`.

### Publish events and public posts

After `await bot.start()`, use `publishEvent(template, relays?)` to sign and publish a Nostr event with the bot's account key. The template contains `kind`, `content`, `tags` and `created_at` in Unix seconds. Set `kind: 1` to publish a text note.

```ts
const template = {
  kind: 1,
  content: "The project wiki is live.",
  tags: [["t", "updates"]],
  created_at: Math.floor(Date.now() / 1000),
};
const note = await bot.publishEvent(template);
```

Omit `relays` to use the bot's effective `writeRelays`. To choose the destinations for one event, pass a nonempty array of `ws://` or `wss://` URLs as the second argument. The list replaces the defaults for that call and duplicate URLs are coalesced.

The method returns the signed event after at least one destination relay accepts it. Signing and publication failures reject, and this call is outside the durable outbox. `stop()` and `close()` wait for in-flight publications to settle and reject new publication requests once shutdown begins. Event contents are sent as supplied. Use `send()` to send an encrypted private message and `reply()` to construct a threaded reply.

### Upload file bytes

```ts
const { url, sha256, size, mimeType } = await bot.uploadFile(bytes, {
  mimeType: "image/png",
});
```

`uploadFile(bytes, options?)` uploads the supplied bytes as-is, without encryption, to the first configured Blossom server that accepts them. If the bytes are plaintext, people who can access the blob URL can read them. Callers can encrypt bytes themselves before uploading. Pass `mimeType` for the uploaded bytes, or omit it to use `application/octet-stream`. The result contains the verified URL, SHA-256, byte count and MIME sent in the request. The URL must end in the blob hash, with an optional extension, and use the accepting server’s origin or an explicit `blossomDownloadOrigins` entry. This upload does not send any Nostr message or publish a note; callers can use the result to build a public note with an `imeta` tag.

### Send a private file

Pass the file bytes, not a URL or a path. Configure the servers when constructing the bot:

```ts
import { readFile } from "node:fs/promises";
import { Bot } from "chirli";

const bot = new Bot({ signer, blossomServers: ["https://files.example.com"] });
await bot.start();
const result = await bot.sendFile(peerPubkey, await readFile("report.pdf"), {
  name: "report.pdf",
  mimeType: "application/pdf",
});
```

`sendFile(peerPubkey, bytes, options?)` accepts a nonempty `Uint8Array` (including a Node.js `Buffer`) up to an encrypted upload size of 64 MiB. It encrypts first, then uses the same `uploadFile()` path. The optional `name`, `mimeType` (default `application/octet-stream`) and `replyTo` stay inside the encrypted attachment message. Like `send()`, it returns the message ID and `relay-accepted` or `pending` after an upload succeeds. The relay outbox retries the same encrypted message without uploading again; if all uploads fail, the call rejects and queues no message. A successful upload can remain on the server if the later message send fails.

An omitted `blossomServers` inherits the latest verified BUD-03 kind 10063 list published by the account. If no list is found, Chirli uses `DEFAULT_BLOSSOM_SERVERS`. An explicit list takes precedence. `start()` publishes changed lists to `writeRelays` and `discoveryRelays`. With `blossomServers: []`, Chirli publishes no Blossom list and does not clear an existing public list. Use HTTPS URLs with no credentials, query or fragment. Explicit HTTP loopback URLs are allowed for development. Chirli tries only the configured servers, in order. After the first upload succeeds, it tries BUD-04 mirroring concurrently on the remaining configured servers. Mirrors are best-effort: failures do not change the successful upload result. Mirror requests reuse the successful upload authorization and have a 10-second HTTP timeout. The authorization is restricted to configured server hostnames; mirrors never ask the signer to sign again. No unconfigured server is used.

The server receives ciphertext, ciphertext size/hash and a signed upload authorization identifying the bot. The recipient gets the URL and decryption metadata inside a NIP-17 kind-15 gift wrap. Chirli stores outgoing file metadata in local message history like other messages; use `storageKey` (and an appropriate custom store, if configured) to protect it at rest. This API sends private files only.

See [NIP-17](https://github.com/nostr-protocol/nips/blob/master/17.md) and [Blossom server lists](https://github.com/hzrd149/blossom/blob/master/buds/03.md).

### Receive and download a private file

File DMs pass through the same middleware and `handle()` callback as text DMs. A kind-15 input has empty `text` and carries a `file` attachment. It bypasses text command matching. Incoming files use the same replay protection and history admission as other private messages.

```ts
bot.handle(async (ctx) => {
  const attachment = ctx.input.file;
  if (!attachment) return;

  const { file, error } = await attachment.download();
  if (error !== null) {
    await ctx.reply(`Unable to read the attachment (${error.code}).`);
    return;
  }
  await ctx.reply(`Received ${file.name} (${file.size} bytes).`);
});
```

`FileAttachment` exposes the sender's URL, MIME type, encrypted SHA-256 (`x`), optional plaintext SHA-256 (`ox`), optional encrypted and plaintext byte counts, and an optional filename. These values describe the attachment as sent. Admitted files are also available on `Message.file` in retained history and on `Input.file` in a private thread. Download after the message is admitted, for example in `handle()` or from retained history.

`download()` resolves to `{ file, error: null }` or `{ file: null, error }`. The returned standard `File` supports `stream()` and `arrayBuffer()`. Its name defaults to the verified plaintext SHA-256 when the message has no usable filename. Errors have a `code`, a message, and an optional HTTP `status`. Codes cover download failure, integrity checks, decryption, storage and attempts to download outside admitted history.

Use `attachment.mimeType` when setting a `Content-Type` header or parsing the file with case-sensitive MIME parameters such as a multipart boundary. The standard `File` constructor lowercases `file.type`, including parameter values. [File API constructor](https://w3c.github.io/FileAPI/#file-constructor)

Downloads use the configured Blossom server origins and additional `blossomDownloadOrigins`. Redirects and fallback URLs must follow the same origin rules. If a source times out or returns ciphertext that fails verification, Chirli tries the next fallback URL. The network budget is 60 seconds, with each source receiving a share of the remaining time. The SDK buffers the attachment in memory without a fixed download size limit. Applications decide whether to call `download()`. The optional size fields are sender declarations and are verified after fetching. Chirli checks the encrypted hash, authenticates and decrypts with AES-GCM, then checks the plaintext hash and size when present. Verified plaintext is saved under the account's public key in `attachmentDirectory`, using the computed hash as its filename. A verified cache entry can be reused for the same sender and encryption metadata. Files on disk are plaintext even when `storageKey` protects the message database.

### Reply with a private or public file

```ts
await ctx.replyFile(bytes, { mimeType: "image/png", name: "report.png" });
await bot.replyFile(event, bytes, { mimeType: "image/png" }); // Outside the handler.
```

`bot.replyFile` takes the same original `ctx.input.event` as `bot.reply`, not an event ID. Both forms return the normal send result. The anchor decides the visibility:

- Authenticated kind-14 or kind-15 DM: encrypt the bytes and send a kind-15 DM with a reference to the triggering rumor. The optional filename is inside the encrypted message.
- Signed public event: **upload the supplied bytes as-is and publicly post the URL**. The reply is kind 1111 with the same root, parent and relay routing as `reply()`, plus an `imeta` tag. The DM filename option is ignored on this path. Only use this form with bytes you intend to publish.

For a new top-level public note rather than a reply, `uploadFile()` supplies the blob metadata; Chirli does not create the kind-1 note.

### Replies and references

Private replies, file replies and reactions use the verified `n` public key from the triggering message's seal. If there is no `n` tag, they use the sender's account public key. These calls skip the sender's `10044` lookup. The Bot can still look up delivery relays.

The stored incoming message retains the optional `sealKey` for delayed replies after a restart. Older records without this field use the sender's account public key. Proactive `send()` and `sendFile()` use peer key discovery, even when attaching a `replyTo` reference.

To reference an earlier DM explicitly, pass its ID:

```ts
await ctx.reply("Got it", { replyTo: ctx.input.id }); // Within a DM handler.
await bot.send(peerPubkey, "Follow-up", { replyTo: earlierMessage.id });
```

`replyTo` is the lowercase hex private message ID. The SDK writes it as an `e` tag inside the encrypted message. Stored private `Message` objects include the optional parent ID as `message.replyTo`. Omit the option for a plain DM. Public replies instead reference the triggering note/comment automatically and do not accept DM options.

`bot.getMessage(id)` looks across the Bot's local private conversations and returns `undefined` if no message is stored. It does not fetch from relays. Use `ctx.thread()` to load context relative to the current input in a shared handler.

### Reactions

Use `ctx.react('👍')` to react to the current input, or pass the original event to `bot.react(event, '👍')`. The Bot method takes an event, not an ID. Omit the reaction string to send `+` (like). Pass a Unicode emoji or other nonblank reaction text; custom image emoji are not supported.

- For an authenticated DM, the reaction is a kind-7 rumor inside an encrypted DM envelope and uses the private outbox.
- For a signed public note or comment, the reaction is a public [NIP-25](https://nips.nostr.com/25) kind-7 event written through the durable public outbox. It tags the target event and author; kind-1111 targets also get a `k` tag.

Both methods return `{id, status}` with the same relay acceptance semantics as `send()`. Incoming encrypted reactions do not enter DM history or trigger handlers. Signed public kind 7 events can reach middleware and the fallback through a custom subscription or `dispatch()`. See [delayed actions](#replies-and-context-after-a-handler) for what the Bot method verifies.

### Delivery and retries

Discovery, signing and pre-commit persistence errors reject. Once committed, network failure retains exact envelopes, reports through `onError`, and returns pending status. At least one relay ACK per recipient/self envelope is needed; it does not prove delivery or reading. A new send call creates a new logical message.

### Local history

```ts
const page = bot.dmHistory(peerPubkey, { limit: 20 });
if (page.nextCursor) {
  const older = bot.dmHistory(peerPubkey, { cursor: page.nextCursor });
}
```

History is synchronous local storage access: newest timestamp first, then ascending ID. Default limit is 30, capped at 100. Each page includes `messages`, optional `nextCursor`, `coverage: 'local-only'`, and `complete: false`. The current incoming message and outgoing replies may be present; select context explicitly.

## Private history inspection and sessions

| Method | Result |
| --- | --- |
| `getMessage(id)` | A stored private message, or undefined |
| `getMessageState(id)` | Diagnostic status of a stored private message, or undefined |
| `listConversations(options?)` | A page of private conversations with counts and latest messages |
| `getConversation(peer)` | The peer’s conversation summary or `undefined` |
| `listMessages(options?)` | A page of stored DMs with processing states |
| `listReplies(parentId, { limit?, cursor? }?)` | Direct replies in the parent’s conversation, oldest first |
| `await getSession(peer)` | Read the saved session from the configured backend |
| `await setSession(peer, value)` | Replace the saved snapshot in the configured backend |

Message list limits are 1..100, default 30. These APIs describe retained private history, not the internal set of claimed IDs. A DM short-circuited by middleware may have a durable ID claim without a history record. Status values never trigger retries.

Arbitrary external effects and session saves are not atomic; applications own idempotency.

### Browse private conversations

Call these methods after `await bot.start()` in the running bot process. Restrict access to private history on the server. A conversation groups stored DMs by peer account, independent of any application state kept by `getSession()`.

```ts
const recent = bot.listConversations({ limit: 20 });
const selected = recent.entries[0];
if (selected) {
  const query = { conversation: selected.conversation, order: "newest" } as const;
  const page = bot.listMessages(query);
  if (page.nextCursor) {
    const older = bot.listMessages({ ...query, cursor: page.nextCursor });
  }
}

// Open a conversation by public key without loading a page of messages.
const summary = bot.getConversation(peerPubkey);
```

- `listConversations({ limit, cursor })` returns `{ entries, nextCursor? }`. Both options are optional. The default limit is 30 and the maximum is 100. Conversations sort by latest message time, newest first, then by ascending peer key. Refresh the first page when a new message moves a conversation to the top.
- `getConversation(peer)` returns the same `ConversationSummary` as one list entry. It contains the peer's hex public key in `conversation`, the total retained `messageCount` in both directions, and the full `lastMessage`. An unknown peer returns `undefined`.
- Load the messages with `listMessages({ conversation: peer, order: "newest" })`. Keep conversation and message cursors separate.

Run `npm run example:history` in a built checkout for an offline example.

### Query messages and replies

After `await bot.start()`, use these synchronous calls on the server behind an access-controlled dashboard. They read this account and mode's retained private messages. Public posts, reactions and public replies are outside this history.

```ts
const inbox = bot.listMessages({
  direction: "incoming",
  order: "newest",
  since: Date.now() - 24 * 60 * 60 * 1000,
  limit: 20,
});

// Load direct replies in both directions when the user expands a row.
function loadReplies(parentId: string, cursor?: string) {
  return bot.listReplies(parentId, { limit: 20, cursor });
}
```

Both methods return `{ entries, nextCursor? }`. Each entry has `message` and `state`.

`listReplies(parentId, options?)` accepts only `limit` and `cursor` in its options. It returns direct replies oldest first, breaking ties by ascending message ID. The stored parent determines the conversation.

`listMessages(options?)` supports the following filters, ordering and pagination options.

| Option | Meaning |
| --- | --- |
| `conversation` | Peer account public key in 64 lowercase hex characters |
| `direction` | `"incoming"` or `"outgoing"` |
| `state` | `"pending"`, `"processing"`, `"failed"` or `"done"` for handler processing. This does not track delivery or reads. |
| `since`, `until` | Inclusive message timestamps in Unix **milliseconds** |
| `order` | `"oldest"` (default) or `"newest"`. Ties use ascending message ID. |
| `limit`, `cursor` | Maximum entries (1–100, default 30) and the previous page's `nextCursor` |

**Pagination.** Keep the filters and order fixed across pages. Direction and reply queries examine up to 100 candidate messages per call to bound synchronous decryption. A short or empty page can still have a `nextCursor`. Continue until that field is absent.

**Reply links.** Pass the original private message ID, such as `ctx.input.id`. An unknown parent returns an empty page. References from other conversations are excluded. Explicit `message.replyTo` references include text and file replies. When you omit `replyTo` on `ctx.reply()` or `bot.reply()`, the sending bot saves `message.localReplyTo` without adding a wire tag. Other clients, relay recovery alone and older unlinked records cannot reconstruct that local relationship. A plain `bot.send()` creates no relationship. Chirli never infers one from timing.

## Query public replies

Use `listPublicReplies()` and `getPublicReply(id)` for the bot's own public text and file replies from `reply()` and `replyFile()`, including delayed calls. These local reads require no relay request.

```ts
// Direct replies to one post or comment.
const direct = bot.listPublicReplies({ parentId: event.id, limit: 20 });
const first = direct.entries[0];
if (first) {
  const saved = bot.getPublicReply(first.id);
}

// All replies in a thread rooted at this event, including nested replies.
const thread = bot.listPublicReplies({ rootId: event.id });
const pending = bot.listPublicReplies({ status: "pending" });
```

The list returns `{ entries, nextCursor? }` newest first, then by ascending reply ID. Combine `parentId`, `parentAuthor` (the direct parent's hex public key), `rootId`, `status`, inclusive `since` and `until` in Unix milliseconds, `limit` (1–100, default 30) and `cursor`. `getPublicReply(id)` takes the **reply** ID and returns one record or `undefined`.

Each record includes `id`, `text`, `timestamp` in milliseconds, `parentId`, `parentAuthor`, optional `rootId`, the signed `event` and `status`. For files, `text` is the URL and the event carries the file tags. Address and external roots have no `rootId`. Inspect their signed tags instead.

- `pending` means the reply is in the retry queue. After relay acceptance is saved, the same record has status `relay-accepted`. This does not establish delivery or reading.
- The archive excludes incoming public bodies, reactions, standalone posts and raw `publishEvent()` calls. It includes pending replies still in the old outbox on upgrade. Earlier replies already removed from that outbox cannot be reconstructed locally.
- A file-backed `database` keeps the archive across restarts. See [storage and privacy](STORAGE.md#public-command-journal) and run `npm run example:public` for an offline example.

## Bot middleware

Register middleware with `bot.use(fn)`. Each function receives the same `ctx` and runs in registration order before routing. Call `await next()` once to continue or return without calling it to stop.

### Sender authorization

Chirli exports `allowlist(pubkeys)` separately. It creates optional middleware that lets only listed senders continue. Register it before any middleware you want to protect.

```ts
import { allowlist } from "chirli";

bot.use(allowlist([trustedIdentityPubkey]));
```

See [sender access](ACCESS.md) for key formats, empty lists and custom checks.

## Public commands

Register each command with `bot.command(definition, handler)`. By default, `await bot.start()` publishes new and changed definitions and withdraws missing ones. To remove a command, omit it from the next startup registry. Closing the Bot leaves published definitions in place. Set `announceCommands: false` to keep handlers active without changing the remote catalog.

Commands added after startup are announced automatically in the background. `await bot.flushAnnouncements()` waits for outstanding changes or retries pending announcements. It also covers account metadata. It does not force a fresh scan of an unchanged catalog or reconnect subscriptions.

Use `await bot.discoverCommands({ authors, relays })` to read verified definitions and withdrawals. This read-only snapshot has `complete: false`. Optional `ids` narrows the definition query only. See [command discovery](NIP-CD.md#discovery) for limits and identifiers.

### Migrating command registrations

- Remove the third argument to `command()`. JavaScript calls with extra arguments now throw at registration so old access checks cannot be silently dropped.
- Move `title` and `description` into the definition. Replace `authorize` with an early return in the handler. Use [sender middleware](ACCESS.md) to block a sender before argument validation or DM history storage.
- Remove `syncCommands()` calls and imports of `BotCommandOptions` and `CommandSyncResult`. Startup and runtime additions synchronize automatically. With `reconnect: false`, [restart the Bot](RELAYS.md#current-subscription-health-and-initial-recovery) to restore disconnected subscriptions.

## Advanced integrations

Use [`bot.dispatch(event)`](#subscriptions-and-direct-intake) to submit a signed event directly. To preserve relay provenance or distinguish historical events from live ones, deliver events through the callback passed to your custom `Transport.subscribe()`. The Bot takes the relay from the subscription and the `"history"` or `"live"` classification from the callback. Public history presented as live can execute commands. DM eligibility uses the authenticated rumor timestamp and first activation time.

Custom `Transport` supplies `query`, `subscribe`, `publish` and `close`. Direct built-in Transport subscriptions and bounded queries require actual EOSE; SDK-owned long-lived inboxes alone permit the local read-window fallback described in the relay reference. Physical socket health is independent of either completion signal. The built-in transport uses nostr-tools for pooled physical connections, REQ, EOSE timers, keepalive and ACK tracking, with bounded connect/EOSE/ACK/AUTH operations; `InboxSubscription` owns reconnect and recovery. See [relays](RELAYS.md) and [recovery](RECOVERY.md).

`MessageStorage` implements `insert(account, entry)`, `query(account, options)` and `updateState(account, id, state)`. Entries include encoded payloads and diagnostic state. `sqliteMessageStorage(path)` supplies the default indexed backend. Bot creates and closes its default instance; supplied instances remain application-owned. Internal outbox, keys and metadata always use the `database` path. See [storage](STORAGE.md) for query and failure semantics.

`refreshPeer(pubkey)` refreshes the peer’s messaging key and DM relays. Replies use the [incoming message](INTEROPERABILITY.md) to choose the key.

Exported `RelayError`, `SignerError`, `StorageEncryptionError` and `Nip4eCompatibilityError` distinguish operational failures. Relay diagnostics sanitize URLs/reasons; application error observers may still see sensitive business context. Optional timing observers cannot alter transport success. See [live diagnostics](https://github.com/CodyTseng/chirli/blob/main/examples/live/README.md#diagnose-slow-replies).

## Replies and context after a handler

`bot.reply(event,text,options?)`, `bot.replyFile(event,bytes,options?)`, `bot.react(event,reaction?)` and `bot.thread(event,options?)` accept the original `ctx.input.event`: a signed public Event or an authenticated decrypted kind 14 or 15 Rumor. No ID/string, outer gift wrap, context wrapper or token overload is accepted. They use the same routing and visibility as their handler counterparts. Private `replyTo` stays optional and is not inserted implicitly. Public replies reject nonempty DM send options.

```ts
// jobs is an application-owned queue; protect plaintext DM events in its storage.
bot.command(
  { command: "work", scopes: ["kind:14", "kind:1", "kind:1111"] },
  async (ctx) => {
    await jobs.add(structuredClone(ctx.input.event));
  },
);

// After the handler finishes, with this Bot started and its account store available:
async function processJob(event: Event | Rumor) {
  const prior = await bot.thread(event, { limit: 30 });
  const text = await applicationProcessor(prior.entries);
  return bot.reply(event, text);
}
```

The application supplies `jobs` and `applicationProcessor`; Chirli does not schedule or retain jobs. Import `Rumor` from `chirli` and `Event` from `nostr-tools`. Run `npm run example:async-reply` for a fully offline three-kind example.

Public events are cloned and independently reverified on every call, including IDs, signatures, eligible kind and thread structure. A retained full signed event works after completion/restart. The SDK stores no public input body or source relay for delayed calls. Delayed replies use configured write relays and the tagged users' advertised read relays. Delayed reactions use configured write relays. Immediate handler calls can also use the configured inbox relay that delivered the input. Thread queries use `readRelays`. See [public reply routing](PUBLIC.md#shared-context-and-privacy).

A rumor has no standalone signature. The SDK requires an exact match with the current account/mode's persisted authenticated incoming DM record: hash, canonical fields/tags, sender, recipient, private conversation, text, timestamp and reply reference. Missing records, outgoing self copies, other accounts, changed rumors and outer envelopes are rejected. Reopen with the same signer, database, message backend, mode and any storage key; retaining a rumor alone cannot reconstruct its authentication. DM thread context remains anchored to the saved trigger and excludes later conversation entries.

Calls snapshot the event before asynchronous work, and handler methods retain separate internal snapshots. Mutating a caller object does not retarget an in-flight operation; supplying an already altered object fails verification. Calls require a started/open Bot instance and reject after close. These methods never invoke inbound handlers or provide a queue, token, idempotency key or exactly-once guarantee. Repeating a reply or reaction call creates a new outgoing action; use application idempotency and `flushOutbox()` for already pending sends. These are explicit application actions, not a second inbound authorization hook; allowlist is not an outbound ACL. Saved DM events contain plaintext and must not be logged or placed in an unprotected job store.

## Zod command arguments

Declare Zod 4 as an application dependency, import `z` from `zod`, and pass one object directly as `args`. No argument-builder API, second schema or per-command error callback is needed.

```ts
import { z } from "zod";
import { InvalidArgsError } from "chirli";

bot.use(async (ctx, next) => {
  try {
    await next();
  } catch (error) {
    if (!(error instanceof InvalidArgsError)) throw error;
    await ctx.reply(`Usage error for /${error.command}`);
  }
});

bot.command(
  {
    command: "pick",
    scopes: ["kind:14", "kind:1", "kind:1111"],
    args: z.object({
      user: z.string().meta({ label: "User", nipcdType: "pubkey" }),
      count: z.bigint().min(1n).max(10n).meta({ label: "Count" }),
      mode: z.enum(["short", "full"]).optional().meta({ label: "Mode" }),
    }),
  },
  async (ctx, args) => {
    // ctx.args and args are the same validated result; count is bigint.
    await ctx.reply(`${ctx.args.mode ?? "short"}: ${args.count}`);
  },
);
```

### TypeScript inference

In a command handler, `ctx.args` and the second parameter contain the same validated values. Middleware and the fallback have no `args` property. The command context keeps the middleware context’s methods, property descriptors and shared session. Required arguments are present, optional ones can be `undefined` and enums keep their declared choices. For a separately declared definition, use `as const satisfies BotCommandDefinition` to preserve literal types. Narrow unknown values from dynamic definitions before use.

### Supported argument types

Field names and insertion order generate NIP-CD positional names/order. `optional()` sets required=false. Labels come from field `.meta({label})`, defaulting to the name. String → word, bigint → number, boolean → bool and string enum → enum/choices are inferred. Annotate strings with `nipcdType:'text'|'pubkey'|'event'|'relay'` when needed. For address use `.meta({nipcdType:'address'})` on `z.object({kind:z.number().int(),pubkey:z.string(),identifier:z.string(),relays:z.array(z.string())})`; decoder output matches the existing CommandAddress structure. Constraints/refinements run on decoded values, including asynchronous refinements.

The supported subset is deliberately bounded: top-level object with no __proto__ field, those scalar types, one optional wrapper per field, and the documented address object. Transforms/pipes, overwrites (including trim/normalize), coercion, defaults, nullable/union/lazy schemas, loose/catchall objects and arbitrary arrays/nested objects are rejected at registration. Validator exceptions are business errors, not normal schema rejection. Existing wire restrictions remain: unsigned protocol number tokens decode as bigint; required fields precede optional ones; at most one optional field; text is final. Zod min/max/refinements are local validation, not extra 31992 tags. No arbitrary transformations are inferred. Metadata should be attached to the field schema; use optional().meta(...) for optional fields.

When catalog management is enabled, synchronization publishes the derived CommandArgument[] in the existing kind 31992 format; encode/decode/discovery and protocol CommandDefinition/CommandArgument stay unchanged. `getCommandDefinitions()` returns derived wire definitions, suitable for the pure `parseCommand()` helper. Old Bot args arrays must migrate to z.object; pure protocol helpers continue accepting wire arrays.

### Validation errors

After middleware, routing first verifies command/target/scopes, then decodes and validates. A matched command's missing/invalid/extra arguments or Zod rejection raises `InvalidArgsError` with command, category (`decode` or `validation`) and bounded safe issues containing only code and registered field path. Submitted values, custom issue messages, raw decoder reasons and arbitrary custom paths are omitted. It never falls through to plain handling. Middleware may catch around await next(); otherwise bot.catch observes it once. With neither handler, it completes silently without an automatic response or retry. An uncaught framework InvalidArgsError skips the session commit; middleware that catches and returns successfully can commit its intentional session writes. The exact framework-generated error is handled separately from application-created errors, which are reported as ordinary failures. Neither path reruns the input.

A handler-level access check runs **after** validation. If your middleware sends a usage reply for invalid input, check access before sending that reply. A validator that throws follows the same error path as a thrown handler error. See [sender checks](ACCESS.md).
