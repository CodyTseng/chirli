# <img src="./docs/logo.svg" alt="" width="24" height="24"> Chirli

Chirli is a **Nostr bot framework for JavaScript and TypeScript**. Build a community bot that posts announcements, answers questions in public threads and handles private requests.

- **Publish** notes or custom signed events, even without an incoming message.
- **Listen** for public notes, comments and other events with relay filters. You can also pass signed events from your app.
- **Respond** with threaded comments, reactions or encrypted direct messages (DMs) and files.
- **Route** commands and ordinary text through middleware, validate arguments and keep state per public thread or private conversation.

Chirli handles relay connections, signature checks and duplicate events. Use a local key or a remote signer.

**Node.js 24+ · ES modules · Experimental**

## A meetup bot

A community organizer wants to share the schedule in public and send directions privately. One bot handles both.

| From an allowed account | Bot action |
| --- | --- |
| Reply to the bot’s post with `/when` | Post a comment with the time |
| Reply with `+1` | Like the reply |
| DM `/when` or `/directions` | Send an encrypted reply |
| Ask for `/directions` in public | Stay silent |

[Set up your TypeScript project and two accounts](docs/TUTORIAL.md#start-with-an-empty-folder) through the `.env` step. Return here and save the following as `bot.ts`. Anyone can read public replies and command descriptions. Keep real secrets out of both.

```ts
import { once } from "node:events";
import { Bot, DEFAULT_READ_RELAYS, allowlist, nsecSigner } from "chirli";
import { decode, npubEncode } from "nostr-tools/nip19";

const { BOT_NSEC, OWNER_NPUB } = process.env;
if (!BOT_NSEC || !OWNER_NPUB) throw new Error("Set BOT_NSEC and OWNER_NPUB in .env");

const signer = nsecSigner(BOT_NSEC);
const owner = decode(OWNER_NPUB);
if (owner.type !== "npub") throw new Error("Expected your public npub");

const bot = new Bot({ signer, dm: true, database: ":memory:" });
bot.use(allowlist([owner.data]));

bot.subscribe({
  // For an existing bot, use the read relays listed in its Nostr client.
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

try {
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
  await once(process, "SIGINT");
} finally {
  await bot.close();
  await signer.close();
}
```

If the bot already advertises read relays, [use those URLs in `bot.subscribe()`](docs/TUTORIAL.md#listen-for-public-replies) so replies reach the bot.

Run `node --env-file=.env bot.ts --post` to **publish a real note**. Open the printed `npub` in your Nostr client and reply to that note with just `/when`. Send the same command by DM and compare where each answer appears. Omit `--post` on restart to avoid another announcement.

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
| Connect an AI assistant | [Mock AI handler](https://github.com/CodyTseng/chirli/blob/main/examples/ai-handler.ts) · [Load context](docs/API.md#handler-context) · [Reply later](docs/API.md#replies-and-context-after-a-handler) |
| Control access and storage | [Sender checks](docs/ACCESS.md) · [Sessions](docs/SESSIONS.md) · [Encrypted storage](docs/STORAGE.md#sqlite-and-encryption) |
| Run a bot reliably | [Signers](docs/SIGNERS.md) · [Relays](docs/RELAYS.md) · [Recovery](docs/RECOVERY.md) · [Delivery and retries](docs/API.md#delivery-and-retries) |

[API reference](docs/API.md) · [Troubleshooting](docs/TUTORIAL.md#troubleshooting) · [All examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) · [Protocol support](docs/INTEROPERABILITY.md) · [Architecture](ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Build the docs site](https://github.com/CodyTseng/chirli/tree/main/website)
