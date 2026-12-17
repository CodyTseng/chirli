# Build your first Chirli bot

You'll build a bot that replies to encrypted direct messages (DMs) on Nostr. Start with one reply. Then add commands, check inputs and remember each sender’s name. You’ll edit one file, `bot.mjs`, throughout.

[First reply](#1-your-first-bot) · [Routing](#2-command-routing) · [Middleware](#3-middleware) · [Validation](#4-arguments-and-validation) · [Sessions](#5-sessions)

## 1. Your first bot

You need **Node.js 24+** and a Nostr client that supports NIP-17 DMs. Use your regular account to send messages. The bot gets its own account and connects to public relays automatically.

### Set up the accounts

These instructions use the current [Chirli source](https://github.com/CodyTseng/chirli). In a fresh checkout, run the following commands from the repository root.

```sh
npm ci --ignore-scripts
npm run build
```

Copy **your personal account’s public key** from your Nostr client. Use 64 lowercase hex characters. Only this account will get replies, so another bot can’t start an automatic reply loop.

<details>
<summary>My public key starts with <code>npub</code></summary>

Replace `YOUR_NPUB` with your public key and run this in the same directory. Copy the hex result. Never enter a private key (`nsec`).

```sh
node --input-type=module -e 'import { decode } from "nostr-tools/nip19"; console.log(decode("YOUR_NPUB").data)'
```

</details>

Replace `YOUR_PUBLIC_KEY_HEX` with that key and run this once to create a separate account for the bot.

```sh
npm run bot:init -- --file .env.tutorial --allow YOUR_PUBLIC_KEY_HEX
```

Keep `.env.tutorial` private. It contains the bot’s credentials, storage key and your public key in `CHIRLI_ALLOWLIST`. If you already created this file without `--allow`, add `CHIRLI_ALLOWLIST=YOUR_PUBLIC_KEY_HEX` to it. Use a shell without existing `CHIRLI_*` overrides.

### Write the bot

Create `bot.mjs` in the repository root. The checkout resolves `import ... from "chirli"` to the SDK you just built.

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

bot.handle(async (ctx) => {
  if (ctx.input.kind !== 14) return;
  await ctx.reply("Message received.");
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

1. **Create the bot.** The signer uses the bot’s private key. `dm: true` turns on incoming DMs. Chirli uses the account’s advertised inbox or [default public relays](RELAYS.md#how-the-bot-chooses-a-dm-inbox). The storage key encrypts saved messages and sessions.
2. **Choose who can use the bot.** `allowlist` checks the verified sender before any command or handler runs.
3. **Register a handler.** Chirli calls this function for each unmatched message. Its context, `ctx`, gives you the message and a way to reply. Kind `14` means a text DM. The guard skips files.
4. **Start listening.** `bot.start()` connects to relays. Ctrl+C closes the bot and signer.

### Send your first DM

Startup can update [account announcements](RELAYS.md#account-announcements) and replace the public command catalog. Use the dedicated account created above.

```sh
node --env-file=.env.tutorial bot.mjs
```

Wait for `Ready:`. Copy the printed `npub` into your Nostr client and send `Anyone there?` from the personal account you allowed. You should receive `Message received.` in the same private conversation.

**After each edit**, press Ctrl+C and rerun the same command. Send a fresh DM after the bot is ready. You only need to rebuild if you change the SDK itself.

## 2. Command routing

Send `/hello`. Right now you get the same reply as for ordinary text. Give that message its own handler.

In `bot.mjs`, add this block before `bot.handle(...)`. Keep the original handler.

```js
bot.command({ command: "hello", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply("Hello!");
});
```

Restart the bot and send these three DMs in order.

| Message | Reply | Why |
| --- | --- | --- |
| `/hello` | `Hello!` | The command name and input kind match. |
| `hello` | `Message received.` | Ordinary text goes to the fallback. |
| `/unknown` | `Message received.` | No command has that name, so the fallback runs. |

Register the name without the slash. `scopes` limits where the command can run. Here it accepts text DMs only. Receiving messages is a separate choice, made with `dm: true` when creating the Bot.

Chirli checks commands first, even if you register the fallback first. A matching command handles the message once. You can register many commands and one fallback.

## 3. Middleware

The [allowlist](ACCESS.md) from chapter 1 is **middleware**, a function that runs before routing. Add a second rule to reject long messages across all handlers.

Insert this block after `bot.use(allowlist(...))` and before the first `bot.command(...)` in `bot.mjs`.

```js
bot.use(async (ctx, next) => {
  if (ctx.input.kind === 14 && ctx.input.text.length > 40) {
    await ctx.reply("Please shorten your message.");
    return;
  }
  await next();
});
```

Restart the bot. Send `/hello` to check that the command still works. Then send `/hello this message is longer than forty characters.` The reply should be `Please shorten your message.` The middleware stopped the message before the command parser saw it.

```text
Incoming DM
  └─ Middleware
       ├─ Stops here → no handler runs
       └─ Calls next() → matching command or fallback
```

Call `await next()` once to pass control on. Code after it runs when the downstream work finishes successfully. If you reply and want to stop, return without calling `next()`.

Order matters. Keeping the allowlist first means an unknown sender won’t even get the length warning.

## 4. Arguments and validation

Add `/name Ada`. Accept one word of 1 to 20 characters. If the name is missing, empty or too long, show the sender how to try again.

Add these imports at the **top of `bot.mjs`**. Zod is a library for describing valid input. The checkout already includes it.

```js
import { InvalidArgsError } from "chirli";
import { z } from "zod";
```

Add the command and an error handler just before `bot.handle(...)`.

```js
bot.command(
  {
    command: "name",
    scopes: ["kind:14"],
    args: z.object({ name: z.string().min(1).max(20) }),
  },
  async (ctx, { name }) => {
    await ctx.reply(`Hi, ${name}!`);
  },
);

bot.catch(async (error, ctx) => {
  if (error instanceof InvalidArgsError && error.command === "name") {
    await ctx.reply("Usage: /name <one word, up to 20 characters>");
  }
});
```

Restart the bot and compare the replies to these messages.

| Message | What happens |
| --- | --- |
| `/name Ada` | Chirli passes the validated value `Ada` to the handler. It replies `Hi, Ada!` |
| `/name` or `/name Ada Lovelace` | The command matches, but an argument is missing or extra. Only the usage hint is sent. |
| `/names` | This command is unknown. The fallback replies `Message received.` |
| `/hello` | Still replies `Hello!` The name belongs to the previous message. |

Chirli validates arguments **before** calling the command handler. Invalid arguments skip the fallback too. Without an error handler, the sender would get no hint. Use [argument types](API.md#supported-argument-types) to accept other values such as numbers or a final phrase with spaces.

## 5. Sessions

How can `/hello` use the name from an earlier message? A variable shared by the whole bot would mix up different senders. A **session** keeps values for one conversation.

In the `/name` handler, insert this line immediately before its reply.

```js
ctx.session.setItem("name", name);
```

In the `/hello` handler, replace `await ctx.reply("Hello!");` with these two lines.

```js
const name = await ctx.session.getItem("name");
await ctx.reply(name ? `Hello, ${name}!` : "Hello!");
```

Restart the bot. In the same DM conversation, try the following sequence.

| Send | Expected reply |
| --- | --- |
| `/name Ada` | `Hi, Ada!` |
| `/hello` | `Hello, Ada!` |
| `/name` | A usage hint |
| `/hello` | `Hello, Ada!` |

The invalid command never reached the write. Chirli saves [session changes](SESSIONS.md) when processing succeeds.

**Check persistence.** Stop the bot with Ctrl+C. Start it again from the same directory using the same `.env.tutorial`. Send `/hello` from the same account. You should still receive `Hello, Ada!` because Chirli reads that conversation’s session from `chirli.sqlite`. Keep the database and its storage key together when moving the bot.

## Where to go next

- [Public notes and comments](PUBLIC.md) explains subscriptions, command targets and public replies.
- [Sending and history](API.md#sending-and-history) shows how to send a notification when there is no incoming message to reply to.
- [Complete examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) include a shopping list, message history and delayed replies.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| A command gets no reply | Check that middleware calls `next()`. For invalid arguments, check `bot.catch()`. |
| Startup fails | Check the signer and relay settings. By default [command sync](NIP-CD.md#automatic-startup-reconciliation) needs every write relay. |
| No DM arrives | Check that `CHIRLI_ALLOWLIST` contains the sending account’s hex public key. Then check `dm: true` and [inbox relays](RELAYS.md). Send a new DM after startup. [Earlier messages](RECOVERY.md#live-messages-and-recovered-history) may predate activation. |
| A public command never runs | Check the [subscription, target and scopes](PUBLIC.md#public-listening-and-registration). A `readRelays` list alone opens no listener. |
| A repeated event does nothing | Chirli records the ID before middleware. Even after a failure, the same ID won’t run twice. Save your own job for business retries. |
| A send returns `"pending"` | Call `await bot.flushOutbox()` to retry the original signed message. Calling `send()` again creates a new one. |
