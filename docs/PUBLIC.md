# Public notes, comments and private input

A subscription selects events. A command selects which of those events should run its handler. Register both before `start()`. For an offline demonstration, run `npm run example:public` after building.

## Public listening and registration

This bot listens for notes and comments tagged with its public key. Supply a signer and the relay URLs you want to listen on.

```ts
import { Bot } from "chirli";

const readRelays = ["wss://your-read.example"];
const bot = new Bot({ signer, readRelays });
const pubkey = await signer.getPublicKey();

bot.subscribe({
  relays: readRelays,
  filters: [
    { kinds: [1, 1111], "#p": [pubkey] },
    { kinds: [1111], "#P": [pubkey] },
  ],
});
bot.command(
  { command: "ping", scopes: ["kind:1", "kind:1111"] },
  async (ctx) => {
    await ctx.reply("pong");
  },
);
await bot.start();
```

Use `signer.getPublicKey()` to build filters before startup. `bot.pubkey` is available after startup. The same relay list serves two purposes here. `subscribe()` opens the listener, while `readRelays` sets the advertised read list and thread lookup destinations.

### Will a public command run?

Assume a fresh, valid live event and the filters above. A command must begin at the start of the content.

| Content | Tags | Result |
| --- | --- | --- |
| `/ping` | The bot is the only distinct lowercase `p` target | Replies `pong` publicly |
| `/ping` | Lowercase `p` targets include the bot and someone else | Received, but no unambiguous command target |
| `/ping` | A comment with only the bot's uppercase `P` as a target | Received, but the command needs a lowercase `p` or a qualifier |
| `/ping@npub…` naming the bot | No matching tag | Outside these filters. Can run via `dispatch()` or a wider subscription |
| `/ping@npub…` naming another bot | Lowercase `p` includes this bot | Received, but the qualifier selects the other bot |

Use the full npub in actual messages. `/ping@nostr:npub…` also works. A qualifier selects the executor independently of `p` tags. These targeting rules are Chirli policy. Unmatched input can reach a fallback if you register one.

Omitting `scopes` allows DM text (14), notes (1) and comments (1111). An explicit list replaces the defaults. [Additional scope checks](NIP-CD.md#scope-rules) use verified input and actual relay provenance. [Publishing a definition](NIP-CD.md#automatic-startup-reconciliation) neither opens a listener nor grants permission. For access control use [middleware or a check in the handler](ACCESS.md).

## Handle tagged public events

An event with a lowercase `p` tag matching the bot's public key can reach `handle()` even if no commands are registered. The tag may come from a mention, a direct reply or the surrounding thread. The SDK treats these alike. For a direct mention, check the body or thread. Add this fallback to the bot above before `await bot.start()`.

```ts
bot.handle(async (ctx) => {
  if (ctx.input.kind === 1 && ctx.input.text === "hello") {
    await ctx.reply("Thanks for the message.");
  }
});
```

This fallback replies only to kind 1 notes with the exact text `hello`. A public reply from Chirli is itself a kind 1111 comment and can carry the other bot's `p` tag. Replying unconditionally to tagged comments can make bots reply to each other indefinitely. Applications can still inspect tagged kind 1111 comments and decide when to reply.

Tagged events pass through the same middleware as public commands. A matching command takes precedence. Otherwise, `handle()` receives the event. Public history is claimed without dispatch.

## Shared context and privacy

`ctx.input` contains `{id,sender,createdAt,kind,text,event}`. `createdAt` is Nostr seconds. `event` is the authenticated decrypted kind 14 or 15 rumor for DMs, or the signature-verified raw public event. A kind-15 input also has `file` and empty `text`. [Receiving private files](API.md#receive-and-download-a-private-file) Anonymous gift-wrap keys are never exposed as the sender.

`ctx.reply(text)` encrypts a DM when the input is private. For public inputs it signs kind 1111 with uppercase root scope and lowercase direct parent references, including mixed legacy kind 1/comment ancestry. Only the root author and direct parent author are copied. Missing/malformed legacy roots cause an error instead of a guessed attachment. An explicit modern root is preserved as declared in the signed comment; this does not prove the root's availability or truthfulness. A relay ACK means relay acceptance, never delivery or reading.

`ctx.replyFile(bytes, options?)` follows the same kind-1111 threading rules. It publishes the file URL and `imeta`; the bytes are uploaded **without encryption** for public input. The same call on a DM instead uploads ciphertext and replies with a kind-15 DM. Use `bot.replyFile(ctx.input.event, bytes, options?)` for delayed replies.

`ctx.react(reaction?)` signs a public [NIP-25](https://nips.nostr.com/25) kind-7 reaction. It references the target ID with an `e` tag and the target author with a `p` tag; kind-1111 targets also have a `k` tag. Omitting the reaction sends `+` (like). For a private input the same call sends an encrypted kind-7 rumor.

Public replies use configured `writeRelays`, the configured inbox relay that supplied the input, and the read relays of the users in the signed reply's `p` and `P` tags. Chirli looks up their verified NIP-65 announcements (`10002`) on `discoveryRelays`, skips read lists with more than eight distinct valid URLs, and deduplicates the combined destinations. Missing announcements or lookup failures leave the configured routes available. Reactions use the configured write and source relays. Relay URL hints in thread tags are ignored for routing. DM send options are rejected for public replies.

`ctx.session` uses separate `public:` thread keys for public input. Default storage namespaces also separate it from private peer sessions. A custom session store receives those prefixed keys and must preserve their separation and account isolation. Legacy unmarked chains may have an intermediate declared root and consequently a different session key until the application chooses a canonical key. Sessions and external side effects are not atomic with business completion.

The handler context has the same fields and methods for both kinds of input. Use `ctx.input` for the current input and `ctx.thread()` for preceding context. `bot.getMessage`, `bot.dmHistory`, message listing/state and `bot.send` remain private-message APIs.

## Lazy ancestor context

```ts
bot.command(
  { command: "summarize", scopes: ["kind:14", "kind:1", "kind:1111"] },
  async (ctx) => {
    const result = await ctx.thread({ limit: 30 });
    const reply = await applicationProcessor(result.entries, {
      complete: result.complete,
    });
    await ctx.reply(reply);
  },
);
```

No history is sent anywhere automatically. `applicationProcessor` belongs to your application. The offline demo uses a deterministic mock.

`thread()` returns `{entries,complete,coverage,reason?}`. Entries have the same shape as `ctx.input`, ordered oldest ancestor to direct parent, excluding the trigger. Limits are 1..100, default 30.

- DMs use up to ten local 100-message pages from the current private conversation. Coverage is `local-conversation`, always `complete:false`/`local-only`; there is no relay archive claim. Equal-second entries use the local history ordering.
- Public input batches its known root: the root event, kind 1 `#e` and kind 1111 `#E`, plus coordinate `#a`/`#A` variants where applicable. Only the current ancestor path is selected, never siblings or descendants. Legacy marked and positional references are supported; marked mentions and embedded NIP-19 quotes are excluded from positional topology. Missing ancestors use bounded targeted lookups. Modern address parents with an exact event ID resolve that version.
- Missing ancestors, inconsistent roots, timeouts, query windows, cycles and entry/size/depth/lookup bounds produce incomplete results with a reason. Set `publicInbox.thread` to change the defaults of `timeoutMs: 3000`, `maxEvents: 500`, `maxLookups: 16` and `maxDepth: 64`. The total timer returns without waiting for an unresponsive custom query; the Transport interface cannot abort acquired queries. Built-in transport operations retain their own finite budgets and are closed with owned resources. A complete ancestor chain means those signed references resolved within the window, not complete relay history or global availability.

## Claims and outgoing retries

The internal SQLite store claims eligible public IDs before middleware. Public input bodies, relay provenance and pending/failed callback work are not retained; the private `MessageStorage` is not involved. Initial historical IDs are also claimed without running commands. See [the local read window](RELAYS.md#relays-that-omit-eose) for how the built-in transport identifies newer events when the relay omits its end-of-history signal. Offline-gap commands received as history are not executed later as live duplicates.

Live attempts are serial per declared public root, and different roots can proceed concurrently. Returning early, failure or restart does not reopen a claim. A crash can interrupt an attempt or occur before its callback starts. Public replies and reactions use an independent outbox: after signing they are stored before publication, and `flushOutbox()` and reconnect retry the same signed event ID. At least one configured write or authenticated source relay must acknowledge a reply before it leaves the outbox. Additional recipient read relays are attempted in parallel on a best-effort basis. Applications own any durable business jobs and idempotency.

Use [public reply queries](API.md#query-public-replies) to inspect the bot's outgoing text and file replies before or after acknowledgment. Filter by direct parent, root event, parent author, time or status. The retained reply includes its signed references. It does not contain a copy of the incoming post.

## Command definitions and references

For a private command use `command({command:'ping',scopes:['kind:14']},handler)`. For trailing text declare `args:z.object({text:z.string().optional().meta({label:'Text',nipcdType:'text'})})`. Custom command identifiers are rejected; `d` is the command name. Renames are removal plus addition. Foreign protocol definitions retain their actual `d` values when decoded.

See [NIP-22](https://nips.nostr.com/22) for comments and the [NIP-CD draft](https://github.com/nostr-protocol/nips/blob/master/CD.md) for commands.

## Application-owned delayed replies

Retain `ctx.input.event` to call `bot.reply(event,text)`, `bot.react(event,reaction?)` or `bot.thread(event,options)` after the handler finishes. Keep the full signed public event, not its ID. The SDK stores no incoming public body. Reverification is mandatory. A delayed reply uses configured write relays and the read relays of its tagged users. A delayed reaction uses configured write relays. An immediate handler action can also use its configured source relay. DM calls require the matching authenticated incoming record in the same account/mode store and protect the retained plaintext event. See [the shared API and offline example](API.md#replies-and-context-after-a-handler).
