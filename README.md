# Chirli

Build a Nostr bot in TypeScript or JavaScript. Handle encrypted direct messages (DMs), public notes and comments with the same commands and middleware. Your application chooses which events to process and which services to call.

**Node.js 24+ · ESM · Experimental**

## Try a bot offline

From the repository root, run:

```sh
npm ci --ignore-scripts
npm run build
npm run example:commands
```

Look for `/ping -> pong` and `hello -> Text handler received: hello`. The [demo](https://github.com/CodyTseng/chirli/blob/main/examples/commands.ts) creates two temporary accounts, exchanges encrypted messages in memory and exits. It needs no credentials or public relays.

- **Write your first handler** in the [offline tutorial](docs/TUTORIAL.md).
- **Try public commands** with `npm run example:public` after building.
- **Message a live bot** after checking [account settings](https://github.com/CodyTseng/chirli/blob/main/examples/live/README.md) and startup effects below. `npm run bot:commands` reads any existing `.env.chirli` and uses public relays by default. When ready, send `/ping` to the printed npub from another account. Press Ctrl+C to stop.

## Build your own bot

These examples target this checkout. [Install the local package](docs/TUTORIAL.md#install-this-checkout) for an exact match, or use `npm install chirli` for a published release. Check that your version supports the APIs below.

**Use a dedicated bot account.** Even with no incoming subscriptions, `start()` can publish the account's public key, relay lists, file server list and configured profile. By default it also publishes command definitions, including DM-only commands, and withdraws old definitions missing from your code. Set `announceCommands: false` to leave the [command catalog](docs/NIP-CD.md#automatic-startup-reconciliation) alone. Other account announcements still run. [Existing account migration](docs/KEYS.md#upgrading-an-existing-account)

Save this as `bot.mjs`. Supply the bot's private Nostr key (nsec) through the `CHIRLI_NSEC` environment variable. Keep it out of source control.

```js
import { Bot, nsecSigner } from "chirli";

const nsec = process.env.CHIRLI_NSEC;
if (!nsec) throw new Error("Set CHIRLI_NSEC for the bot account");

const signer = nsecSigner(nsec);
const bot = new Bot({ signer, dm: true });

bot.command({ command: "ping", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply("pong");
});

bot.handle(async (ctx) => {
  if (ctx.input.kind === 14) await ctx.reply("Try /ping");
});

try {
  await bot.start();
  console.log("Ready. Bot public key:", bot.pubkey);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
} finally {
  await bot.close();
  await signer.close();
}
```

Run `node bot.mjs`. Send a new DM after the public key appears. `/ping` replies `pong`, and `hello` replies `Try /ping`. The bot accepts all senders unless you [restrict access](docs/ACCESS.md).

DMs are encrypted in transit. Chirli stores messages and sessions in `chirli.sqlite` in the working directory, **in plaintext by default**. Keep the same account, database and optional `storageKey` across restarts. Run one process per account database. [Storage](docs/STORAGE.md) · [Remote signers](docs/SIGNERS.md#remote-bunker)

## Choose how events reach the Bot

The SDK starts with DM reception off and no custom subscriptions. Combine any of these inputs.

| Input | What to configure | When |
| --- | --- | --- |
| Encrypted DMs | `dm: true` uses the account's existing inbox or announces the [defaults](docs/RELAYS.md) for a new account. Set `dmRelays` to change the inbox. | In the constructor |
| Public events | `bot.subscribe({ relays, filters })` or a `subscriptions` array. See [tagged notes and comments](docs/PUBLIC.md#public-listening-and-registration). | Before `start()` or after `await bot.stop()` |
| A signed event you already have | `await bot.dispatch(event)`. For a DM pass the signed outer envelope (kind 1059). | After `await bot.start()` |

`readRelays` controls thread lookups and the advertised read list. Use `subscribe()` or `subscriptions` to listen for public events. [Relay roles](docs/RELAYS.md) · [Dispatch results](docs/API.md#subscriptions-and-direct-intake)

## Choose a handler

| Goal | API |
| --- | --- |
| Check access, count inputs or time the whole handler | `bot.use(async (ctx, next) => { await next(); })`. Return early to stop routing. |
| Handle a slash command | `bot.command(definition, handler)`. Use the name without `/`. |
| Handle other inputs, including private files | `bot.handle(handler)`. Register one fallback. |
| Respond later | Save `ctx.input.event` securely and use [`bot.reply(event, text)`](docs/API.md#replies-and-context-after-a-handler). |

`scopes` limits where a command can run. Omit it to allow DM text (14), notes (1) and comments (1111). Registering a command never adds a subscription. Check `ctx.sender` in the handler to restrict one command. Returning early skips the fallback. For checks before argument validation, use [middleware](docs/ACCESS.md).

`ctx.reply()` and `ctx.react()` follow the input's visibility. **A reply to a public event is public.** A private file reply is encrypted. A public file reply uploads the bytes in cleartext.

The SDK records the input ID before middleware runs. A crash or error does not cause a second attempt. For business retries, save your own job keyed by `ctx.input.id`. For a pending outgoing message, `await bot.flushOutbox()` retries the original signed event.

## Find the next step

| Task | Guide |
| --- | --- |
| Configure a Bot or check a method | [API reference](docs/API.md) · [Event processing](docs/API.md#event-processing-flow) |
| Add parameters or authorize commands | [Zod arguments](docs/API.md#zod-command-arguments) · [Command lifecycle](docs/NIP-CD.md) · [Sender access](docs/ACCESS.md) |
| Remember state or load context | [Sessions](docs/SESSIONS.md) · [DM history](docs/API.md#local-history) · [Public threads](docs/PUBLIC.md#shared-context-and-privacy) |
| Send messages, files or posts | [Sending](docs/API.md#sending-and-history) · [Attachments](docs/API.md#send-a-private-file) · [Public posts](docs/API.md#publish-events-and-public-posts) |
| Diagnose missing events or retries | [Troubleshooting](docs/TUTORIAL.md#troubleshooting) · [Recovery](docs/RECOVERY.md) · [Delivery](docs/API.md#delivery-and-retries) |
| Connect an AI service | [Offline mock adapter](https://github.com/CodyTseng/chirli/blob/main/examples/ai-handler.ts). Your app decides what to share. Chirli sends no history to a model automatically. |
| Explore or change the SDK | [Examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) |

Chirli supports one-to-one DMs. It cannot guarantee complete relay history or exactly-once business effects. [Protocol compatibility](docs/INTEROPERABILITY.md)

For development, run `npm run check` from the checkout. It checks style, build, types, tests, offline demos and the packed SDK. Loopback tests require local socket access.
