# <img src="./docs/logo.svg" alt="" width="24" height="24"> Chirli

Chirli is a **Nostr bot framework for JavaScript and TypeScript**. Build a community bot that posts announcements, answers questions in public threads and handles private requests.

- **Publish** notes or custom signed events, even without an incoming message.
- **Listen** for public notes, comments and other events with relay filters. You can also pass signed events from your app.
- **Respond** with threaded comments, reactions or encrypted direct messages (DMs) and files.
- **Route** commands and ordinary text through middleware, validate arguments and keep state per public thread or private conversation.

Chirli handles relay connections, signature checks and duplicate events. Use a local key or a remote signer.

**Node.js 24+ · ES modules · Experimental**

## A meetup bot

The bot announces a meetup, answers `/when` in public or by DM, and gives directions only in private.

```sh
npm install chirli nostr-tools
```

Save this as `bot.ts`. Replace `BOT_NSEC` with a **test bot’s private key** and `OWNER_NPUB` with **your personal public key**. Never commit the filled-in file.

```ts
import { Bot, DEFAULT_READ_RELAYS, allowlist, nsecSigner } from "chirli";
import { decode, npubEncode } from "nostr-tools/nip19";

const BOT_NSEC = "nsec1...";
const OWNER_NPUB = "npub1...";

const signer = nsecSigner(BOT_NSEC);
const owner = decode(OWNER_NPUB);
if (owner.type !== "npub") throw new Error("Expected your public npub");

const bot = new Bot({ signer, dm: true, database: ":memory:" });
bot.use(allowlist([owner.data]));

bot.subscribe({
  // Use the bot’s own read relays if it already has a list.
  relays: DEFAULT_READ_RELAYS,
  filters: [{ kinds: [1, 1111], "#p": [await signer.getPublicKey()] }],
});

bot.command({ command: "when" }, async (ctx) => {
  await ctx.reply("Friday at 18:00 UTC.");
});

bot.command({ command: "directions", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply("Use the courtyard entrance.");
});

bot.handle(async (ctx) => {
  if ([1, 1111].includes(ctx.input.kind) && ctx.input.text === "+1") {
    await ctx.react();
  }
});

await bot.start();
console.log("Ready:", npubEncode(bot.pubkey));

if (process.argv.includes("--post")) {
  await bot.publishEvent({
    kind: 1,
    content: "Meetup demo. Reply /when for the time.",
    tags: [],
    created_at: Math.floor(Date.now() / 1000),
  });
}
```

If the bot already [advertises read relays](docs/RELAYS.md#account-announcements), use those URLs in `bot.subscribe()`. Run `node bot.ts --post` once to publish the announcement. On later runs, use `node bot.ts`.

From your personal account, try these messages. The [allowlist](docs/ACCESS.md) limits who can trigger a reply. Anyone can read public comments and command descriptions.

| Send | Result |
| --- | --- |
| Reply to the announcement with `/when` | A public comment with the time |
| Reply with `+1` | A like on your reply |
| DM `/when` or `/directions` | An encrypted reply |
| Ask for `/directions` in public | No reply |

If your editor can’t find `process`, run `npm install -D @types/node@24` for type hints. Running the bot doesn’t require this step.

## Tutorial

1. [Your first bot](docs/TUTORIAL.md#1-your-first-bot) · Answer the same command in an encrypted DM and a public thread.
2. [Command routing](docs/TUTORIAL.md#2-command-routing) · React to comments and handle ordinary messages.
3. [Middleware](docs/TUTORIAL.md#3-middleware) · Control who reaches your handlers.
4. [Arguments and validation](docs/TUTORIAL.md#4-arguments-and-validation) · Restrict a command to private input and check its arguments.
5. [Sessions](docs/TUTORIAL.md#5-sessions) · Keep a name private across restarts.
6. [Thread context](docs/TUTORIAL.md#6-thread-context) · Follow the chain of replies back to the original post.

## More examples and guides

| I want to… | Start here |
| --- | --- |
| Answer public mentions | [Subscribe to notes and comments](docs/PUBLIC.md) · [Public replies and privacy](docs/PUBLIC.md#shared-context-and-privacy) |
| Send a notification or a file | [Send a DM](docs/API.md#sending-and-history) · [Send a file](docs/API.md#send-a-private-file) · [Publish a post](docs/API.md#publish-events-and-public-posts) |
| Build a dashboard | [DM conversations](docs/API.md#browse-private-conversations) · [Messages and replies](docs/API.md#query-messages-and-replies) · [Public replies](docs/API.md#query-public-replies) |
| Connect an AI assistant | [Mock AI handler](https://github.com/CodyTseng/chirli/blob/main/examples/ai-handler.ts) · [Load context](docs/API.md#handler-context) · [Reply later](docs/API.md#replies-and-context-after-a-handler) |
| Control access and storage | [Sender checks](docs/ACCESS.md) · [Sessions](docs/SESSIONS.md) · [Encrypted storage](docs/STORAGE.md#sqlite-and-encryption) |
| Run a bot reliably | [Signers](docs/SIGNERS.md) · [Relays](docs/RELAYS.md) · [Recovery](docs/RECOVERY.md) · [Delivery and retries](docs/API.md#delivery-and-retries) |

[API reference](docs/API.md) · [Troubleshooting](docs/TUTORIAL.md#troubleshooting) · [All examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) · [Protocol support](docs/INTEROPERABILITY.md) · [Architecture](ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Build the docs site](https://github.com/CodyTseng/chirli/tree/main/website)
