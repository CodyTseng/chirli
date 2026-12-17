# <img src="./docs/logo.svg" alt="" width="52" height="52" align="middle"> Chirli

Chirli is a **Nostr bot framework for JavaScript and TypeScript**. Use it to build a private assistant, answer public support questions or send a DM when an order ships.

- Send and receive **encrypted one-to-one messages and files** with NIP-17 and NIP-4E.
- Respond to **public notes and comments**, read a thread, react or publish a post.
- Handle **slash commands and ordinary messages**, validate arguments, restrict access and remember each conversation.

Chirli connects to relays, verifies senders and filters duplicate messages. You can sign locally or use a remote signer.

**Node.js 24+ · ES modules · Experimental**

## A shopping list bot

Send one item per direct message (DM). The bot keeps a separate list of up to ten items for each allowed sender.

```text
milk    → Added milk.
bread   → Added bread.
/list   → milk, bread
/clear  → List cleared.
```

[Set up a bot account and allow your own public key](docs/TUTORIAL.md#set-up-the-accounts). Save the code below as `bot.mjs` and run `node --env-file=.env.tutorial bot.mjs`. From the account you allowed, send `milk` to the printed `npub`.

The bot connects to public relays and only replies to allowed accounts. Keep other auto-reply bots off the list to avoid reply loops. Startup can update the bot’s relay lists and public command catalog.

```js
import { once } from "node:events";
import { Bot, allowlist, nsecSigner } from "chirli";
import { npubEncode } from "nostr-tools/nip19";

const { CHIRLI_NSEC, CHIRLI_STORAGE_KEY, CHIRLI_ALLOWLIST } = process.env;
if (!CHIRLI_ALLOWLIST) throw new Error("Set CHIRLI_ALLOWLIST in .env.tutorial");

const signer = nsecSigner(CHIRLI_NSEC);
const bot = new Bot({
  signer,
  dm: true,
  storageKey: Buffer.from(CHIRLI_STORAGE_KEY, "hex"),
});
bot.use(allowlist(CHIRLI_ALLOWLIST.split(",")));

bot.command({ command: "list", scopes: ["kind:14"] }, async (ctx) => {
  const items = (await ctx.session.getItem("items")) ?? [];
  await ctx.reply(items.join(", ") || "Your list is empty.");
});

bot.command({ command: "clear", scopes: ["kind:14"] }, async (ctx) => {
  ctx.session.removeItem("items");
  await ctx.reply("List cleared.");
});

bot.handle(async (ctx) => {
  if (ctx.input.kind !== 14) return;
  const item = ctx.input.text.trim();
  if (!item || item.startsWith("/") || item.length > 80) {
    await ctx.reply("Send a short item, /list or /clear.");
    return;
  }
  const items = (await ctx.session.getItem("items")) ?? [];
  if (items.length >= 10) {
    await ctx.reply("List full. Use /clear to start over.");
    return;
  }
  ctx.session.setItem("items", [...items, item]);
  await ctx.reply(`Added ${item}.`);
});

try {
  await bot.start();
  console.log("Ready:", npubEncode(bot.pubkey));
  await once(process, "SIGINT");
} finally {
  await bot.close();
  await signer.close();
}
```

## Tutorial

Start with one file and send your bot a real DM on Nostr. Chirli connects to public relays for you.

1. [Your first bot](docs/TUTORIAL.md#1-your-first-bot) · Receive a message and send a reply.
2. [Command routing](docs/TUTORIAL.md#2-command-routing) · Decide which handler runs.
3. [Middleware](docs/TUTORIAL.md#3-middleware) · Apply a rule across handlers.
4. [Arguments and validation](docs/TUTORIAL.md#4-arguments-and-validation) · Accept input and explain mistakes.
5. [Sessions](docs/TUTORIAL.md#5-sessions) · Remember a name across messages and restarts.

## More examples and guides

| I want to… | Start here |
| --- | --- |
| Answer public mentions | [Subscribe to notes and comments](docs/PUBLIC.md) · [Public replies and privacy](docs/PUBLIC.md#shared-context-and-privacy) |
| Send a notification or a file | [Send a DM](docs/API.md#sending-and-history) · [Send a file](docs/API.md#send-a-private-file) · [Publish a post](docs/API.md#publish-events-and-public-posts) |
| Connect an AI assistant | [Mock AI handler](https://github.com/CodyTseng/chirli/blob/main/examples/ai-handler.ts) · [Load context](docs/API.md#handler-context) · [Reply later](docs/API.md#replies-and-context-after-a-handler) |
| Control access and storage | [Sender checks](docs/ACCESS.md) · [Sessions](docs/SESSIONS.md) · [Encrypted storage](docs/STORAGE.md#sqlite-and-encryption) |
| Run a bot reliably | [Signers](docs/SIGNERS.md) · [Relays](docs/RELAYS.md) · [Recovery](docs/RECOVERY.md) · [Delivery and retries](docs/API.md#delivery-and-retries) |

[API reference](docs/API.md) · [Troubleshooting](docs/TUTORIAL.md#troubleshooting) · [All examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) · [Protocol support](docs/INTEROPERABILITY.md) · [Architecture](ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)
