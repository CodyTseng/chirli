# A shopping list bot

Send an item by DM to add it to your list. Use `/list` to read it and `/clear` to start over.

```sh
npm install chirli nostr-tools
```

Save this as `bot.ts`. Replace `BOT_NSEC` with a **test bot’s private key** and `OWNER_NPUB` with **your personal public key**. Never commit the filled-in file.

```ts
import { Bot, allowlist, nsecSigner } from "chirli";
import { decode, npubEncode } from "nostr-tools/nip19";

const BOT_NSEC = "nsec1...";
const OWNER_NPUB = "npub1...";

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

await bot.start();
console.log("Ready:", npubEncode(bot.pubkey));
```

Run `node bot.ts` with Node.js 24+. From your personal account, send these DMs to the printed `npub`.

```text
milk    → Added milk.
bread   → Added bread.
/list   → milk, bread
/clear  → List cleared.
```

Only your account gets replies. Each allowed sender can keep up to ten items. Stopping the bot clears the lists. To save them, follow [the storage step](../docs/TUTORIAL.md#keep-a-name-across-restarts) with the session type `{ items: string[] }`. Startup can update [account announcements](../docs/RELAYS.md#account-announcements).
