# A shopping list bot

Send one item per direct message (DM). The bot keeps a separate list of up to ten items for each allowed sender.

```text
milk    → Added milk.
bread   → Added bread.
/list   → milk, bread
/clear  → List cleared.
```

[Set up your TypeScript project and two accounts](../docs/TUTORIAL.md#start-with-an-empty-folder) through the `.env` step. Return here and save this as `bot.ts` and run `node --env-file=.env bot.ts`. Send `milk` from your personal account to the printed `npub`.

Only your account gets replies. Lists live in memory until you stop the bot. To keep them, follow [the storage step](../docs/TUTORIAL.md#keep-a-name-across-restarts) with the session type `{ items: string[] }`. Startup may update relay lists and the public command catalog.

```ts
import { once } from "node:events";
import { Bot, allowlist, nsecSigner } from "chirli";
import { decode, npubEncode } from "nostr-tools/nip19";

const { BOT_NSEC, OWNER_NPUB } = process.env;
if (!BOT_NSEC || !OWNER_NPUB) throw new Error("Set BOT_NSEC and OWNER_NPUB in .env");

const signer = nsecSigner(BOT_NSEC);
const owner = decode(OWNER_NPUB);
if (owner.type !== "npub") throw new Error("Expected your public npub");

const bot = new Bot<{ items: string[] }>({
  signer,
  dm: true,
  database: ":memory:",
});
bot.use(allowlist([owner.data]));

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
