# Chirli tutorial

## 1. Your first bot

Write one `/hello` command that answers both public replies and encrypted direct messages (DMs). Use Node.js 24+.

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

bot.command({ command: "hello" }, async (ctx) => {
  await ctx.reply("Hello!");
});

await bot.start();
console.log("Ready:", npubEncode(bot.pubkey));
```

If the bot already [advertises read relays](RELAYS.md#account-announcements), replace `DEFAULT_READ_RELAYS` in `bot.subscribe()` with those URLs. Include relays used for both reading and writing. Otherwise, keep the defaults.

Start the bot. It connects to public relays and may update the bot’s relay lists and public commands.

```sh
node bot.ts
```

### Test a DM and a public reply

When you see `Ready: npub1...`, use your **personal account** to try both paths.

| Send | Expected reply |
| --- | --- |
| Find the printed `npub` in your Nostr client and DM `/hello` | `Hello!` in the same private conversation |
| Reply to one of the bot’s posts with just `/hello` | A public comment saying `Hello!` under your reply |

If the bot has no posts yet, publish a note from its account first. Switch back to your personal account and use **Reply** so the client tags the bot. Your client needs NIP-17 for DMs and NIP-22 for comments.

### How it works

- `nsecSigner` gives the bot its identity. `allowlist` lets only your account trigger handlers.
- `dm: true` opens the private inbox. `bot.subscribe()` listens for public notes (kind 1) and comments (kind 1111) that tag the bot (`#p`).
- `bot.command()` matches `/hello` in either place. `ctx.reply()` answers in the conversation where it arrived.

**Why install both packages?** This example imports `nostr-tools` directly to read and display `npub` keys. If you only import from `chirli`, run `npm install chirli` alone.

## 2. Command routing

Keep editing the same `bot.ts`. After each change, stop with Ctrl+C, run `node bot.ts` again and send a new message.

Reply to the same note with `+1`. The bot receives it and stays silent because it only knows `/hello`. Add a **fallback** to handle messages that match no command. Put it before `await bot.start()`.

```ts
bot.handle(async (ctx) => {
  if ([1, 1111].includes(ctx.input.kind) && ctx.input.text === "+1") {
    await ctx.react();
  }
  if (ctx.input.kind === 14) {
    await ctx.reply("Message received.");
  }
});
```

Restart and send a new `+1` reply. Look for a like on your reply. Other public text stays unanswered. A thread can tag the bot even when nobody addressed it, so avoid automatically replying to every comment.

### Which handler runs?

Send `hello` without the slash in each conversation. Only the DM gets a text reply. Use the table to check which branch ran.

| Input | Handler | Result |
| --- | --- | --- |
| Public reply `/hello` | Command | Public comment `Hello!` |
| DM `/hello` | Same command | Encrypted reply `Hello!` |
| Public reply `+1` | Fallback | Public like |
| Public reply `hello` | Fallback | No action |
| DM `hello` or `/unknown` | Fallback | Encrypted reply `Message received.` |

A matching command runs first and skips the fallback. The order in which you register them doesn’t change that. A [public command](PUBLIC.md#will-a-public-command-run) must also target the bot.

## 3. Middleware

Middleware runs before commands and the fallback. You already use it to [check the sender](ACCESS.md). Now reject DMs longer than 40 characters while leaving public posts alone.

Insert this block after `bot.use(allowlist(...))` and before the first `bot.command(...)` in `bot.ts`.

```ts
bot.use(async (ctx, next) => {
  if (ctx.input.kind === 14 && ctx.input.text.length > 40) {
    await ctx.reply("Please shorten your message.");
    return;
  }
  await next();
});
```

Restart the bot. DM `/hello` to check that the command still works. Then DM `/hello this message is longer than forty characters.` The reply should be `Please shorten your message.` The length check ran before the command handler.

Call `await next()` to let a message through. Returning without it stops processing. Keep the allowlist first so strangers never receive the length warning.

## 4. Arguments and validation

Let a sender introduce themselves by DM with `/name Ada`. Accept one word of 1 to 20 characters.

Install Zod to describe the input your command accepts.

```sh
npm install zod@4
```

Add these imports at the **top of `bot.ts`**.

```ts
import { InvalidArgsError } from "chirli";
import { z } from "zod";
```

Add the command and an error handler just before `bot.handle(...)`.

```ts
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

The `kind:14` scope limits this command to text DMs. Restart the bot and send these DMs.

| Message | What happens |
| --- | --- |
| `/name Ada` | Chirli passes the validated value `Ada` to the handler. It replies `Hi, Ada!` |
| `/name` or `/name Ada Lovelace` | The command matches, but an argument is missing or extra. Only the usage hint is sent. |
| `/names` | This command is unknown. The fallback replies `Message received.` |
| `/hello` | Still replies `Hello!` The name belongs to the previous message. |

Chirli checks [arguments](API.md#supported-argument-types) before calling the handler. Invalid arguments go to `bot.catch()` and skip the fallback.

## 5. Sessions

How can `/hello` use the name from an earlier message? A variable shared by the whole bot would mix up different senders. A **session** keeps values for one conversation.

Replace the `const bot = new Bot(...)` line with the following. The type tells TypeScript that the session key `name` holds a string. Keep the allowlist on the next line.

```ts
const bot = new Bot<{ name: string }>({ signer, dm: true, database: ":memory:" });
```

In the `/name` handler, insert this line immediately before its reply.

```ts
ctx.session.setItem("name", name);
```

In the `/hello` handler, replace `await ctx.reply("Hello!");` with these two lines.

```ts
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

The invalid command left the saved name unchanged. Chirli saves [session changes](SESSIONS.md) when processing succeeds.

**Check privacy.** Reply to the public post with `/hello`. Expect `Hello!` without Ada. Public sessions are shared by everyone in the thread. A DM has its own session.

### Keep a name across restarts

The name currently lives in memory. To keep it, add a constant beside `BOT_NSEC` at the top of `bot.ts`. Replace the placeholder with 64 random hex characters (32 bytes). Use a separate key for storage.

```ts
const STORAGE_KEY = "your-64-random-hex-characters";
```

Replace the `const bot = new Bot...` line again. Omitting `database` selects the default `chirli.sqlite` file. The storage key [encrypts local messages and session data](STORAGE.md#sqlite-and-encryption).

```ts
const bot = new Bot<{ name: string }>({
  signer,
  dm: true,
  storageKey: Buffer.from(STORAGE_KEY, "hex"),
});
```

Restart and send `/name Ada` again. Stop with Ctrl+C, restart from the same folder and send `/hello` privately. This time you should still see `Hello, Ada!`. Keep the database and storage key together when moving the bot.

## 6. Thread context

How far down a public discussion did someone ask a question? Use `ctx.thread()` to fetch the chain of posts leading to their reply. You can try this directly after chapter 1.

Add this command before `await bot.start()`.

```ts
bot.command(
  { command: "depth", scopes: ["kind:1", "kind:1111"] },
  async (ctx) => {
    const { entries, complete } = await ctx.thread();
    await ctx.reply(complete ? `Depth: ${entries.length}` : "Thread incomplete.");
  },
);
```

Restart the bot. Reply `/depth` directly to the bot’s original note. Expect `Depth: 1`. Reply `/depth` to the bot’s answer. If the bot is still the only tagged recipient and the relays return the full chain, expect `Depth: 3`.

```text
Bot’s note
├── You: /hello             ← separate branch
└── You: /depth             ← one ancestor
    └── Bot: Depth: 1
        └── You: /depth     ← three ancestors
```

The result excludes the triggering command and other branches. A missing parent or a lookup limit can make it [incomplete](PUBLIC.md#lazy-ancestor-context). Check `complete` before presenting a count as exact.

## Where to go next

- [Lifecycle](API.md#lifecycle) covers draining pending work and closing the bot. [Close the signer](SIGNERS.md#ownership) after the bot.
- [Public notes and comments](PUBLIC.md) explains subscriptions, command targets and public replies.
- [Sending and history](API.md#sending-and-history) shows how to send a notification when there is no incoming message to reply to.
- [Complete examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) include a shopping list, message history and delayed replies.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| My editor can’t find `Buffer` or `process` | For type hints, run `npm install -D @types/node@24`. You can run `node bot.ts` without it. |
| A command gets no reply | Check that middleware calls `next()`. For invalid arguments, check `bot.catch()`. |
| Startup fails | Check the signer and relay settings. By default [command sync](NIP-CD.md#automatic-startup-reconciliation) needs every write relay. |
| No DM arrives | Check that `OWNER_NPUB` is the sending account’s public key. Then check `dm: true` and [inbox relays](RELAYS.md). Send a new DM after startup. [Earlier messages](RECOVERY.md#live-messages-and-recovered-history) may predate activation. |
| A public command never runs | Check that `bot.subscribe()` listens on the bot’s advertised read relays. Send a fresh reply that [tags only the bot](PUBLIC.md#will-a-public-command-run). |
| A repeated event does nothing | Chirli records the ID before middleware. Even after a failure, the same ID won’t run twice. Save your own job for business retries. |
| A send returns `"pending"` | Call `await bot.flushOutbox()` to retry the original signed message. Calling `send()` again creates a new one. |
