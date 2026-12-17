# A shopping list bot

Send one item per direct message (DM). The bot keeps a separate list of up to ten items for each allowed sender.

```text
milk    → Added milk.
bread   → Added bread.
/list   → milk, bread
/clear  → List cleared.
```

[Set up a bot account and allow your own public key](../docs/TUTORIAL.md#set-up-the-accounts). Save the code below as `bot.mjs` and run `node --env-file=.env.tutorial bot.mjs`. From the account you allowed, send `milk` to the printed `npub`.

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
