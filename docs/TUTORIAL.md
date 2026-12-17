# Build your first Chirli bot

In this lesson you’ll write one handler for `/hello` and try it in two conversations. Chirli sends the reply back to the conversation where the command arrived.

| Where you send `/hello` | Where you see `Hello!` |
| --- | --- |
| In an encrypted direct message (DM) | In the same private conversation |
| As a reply to the bot’s public post | In a public comment under your reply |

Keep editing one file, `bot.mjs`. Next you’ll [route commands](#2-command-routing), [check access](#3-middleware), [validate arguments](#4-arguments-and-validation), [remember a name privately](#5-sessions) and [read public threads](#6-thread-context).

## 1. Your first bot

Use **Node.js 24+** and a Nostr client that supports NIP-17 DMs, notes and NIP-22 comments. Chirli connects to public relays for you.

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

Create `bot.mjs` in the repository root. Your checkout resolves the import from `"chirli"` to the SDK you just built.

```js
import { once } from "node:events";
import { Bot, DEFAULT_READ_RELAYS, allowlist, nsecSigner } from "chirli";
import { npubEncode } from "nostr-tools/nip19";

const { CHIRLI_NSEC, CHIRLI_STORAGE_KEY, CHIRLI_ALLOWLIST } = process.env;
if (!CHIRLI_ALLOWLIST) throw new Error("Set CHIRLI_ALLOWLIST in .env.tutorial");

const signer = nsecSigner(CHIRLI_NSEC);
const bot = new Bot({
  signer,
  dm: true,
  storageKey: Buffer.from(CHIRLI_STORAGE_KEY, "hex"),
});
bot.subscribe({
  relays: DEFAULT_READ_RELAYS,
  filters: [{ kinds: [1, 1111], "#p": [await signer.getPublicKey()] }],
});
bot.use(allowlist(CHIRLI_ALLOWLIST.split(",")));

bot.command({ command: "hello" }, async (ctx) => {
  await ctx.reply("Hello!");
});

try {
  await bot.start();
  console.log("Ready:", npubEncode(bot.pubkey));
  if (process.argv.includes("--post")) {
    await bot.publishEvent({
      kind: 1,
      content: "Bot demo. Reply /hello to say hi.",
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

### Two inputs, one handler

- **Private messages.** `dm: true` opens the bot’s [DM inbox](RELAYS.md#how-the-bot-chooses-a-dm-inbox). Chirli decrypts the message and verifies the sender.
- **Public posts.** `bot.subscribe()` registers a filter for notes (kind 1) and comments (kind 1111) tagged with the bot’s public key. `#p` matches a lowercase `p` tag in the event. Typing a username alone may not add that tag.

Both paths pass through the optional `allowlist` middleware. For an allowed sender, `bot.command()` routes `/hello` to a function called a handler. Its context, `ctx`, carries the original event. **`ctx.reply()` encrypts a DM reply and publishes a threaded comment for public input.** The storage key protects local data. It cannot make a public conversation private.

### Try both conversations

Run this once to **publish a real note** from the dedicated bot account. The `--post` flag tells this script to call `bot.publishEvent()` after startup. Startup can also update [account announcements](RELAYS.md#account-announcements) and replace the public command catalog.

```sh
node --env-file=.env.tutorial bot.mjs --post
```

Sign in to your Nostr client with the personal account you allowed. Search for the bot using the printed `npub`.

1. **Send a DM.** Start a private conversation with the bot and send `/hello`. Look for `Hello!` in that chat.
2. **Reply in public.** Find “Bot demo. Reply /hello to say hi.” on the bot’s profile. Reply directly with just `/hello`. Keep the bot as the only tagged recipient. Look for `Hello!` under your reply. Anyone reading the thread can see it.

**After each edit**, stop with Ctrl+C and restart without `--post`. Wait for `Ready:` and send a new reply. Old posts from the initial relay history normally do not run handlers.

```sh
node --env-file=.env.tutorial bot.mjs
```

**Building your own bot?** Both listeners are off by default. For DMs alone, remove `bot.subscribe(...)` and omit `--post`. For public posts alone, remove `dm: true`. Keep both for the rest of this tutorial.

## 2. Command routing

### React to comments

Reply to the same note with `+1`. Nothing happens yet. The subscription accepts the event, but it matches no command. Add one fallback after the `/hello` registration and before `try`.

```js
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

### Compare the routes

Send `hello` without the slash in each conversation. Only the DM gets a text reply. Use the table to check which branch ran.

| Input | Handler | Result |
| --- | --- | --- |
| Public reply `/hello` | Command | Public comment `Hello!` |
| DM `/hello` | Same command | Encrypted reply `Hello!` |
| Public reply `+1` | Fallback | Public like |
| Public reply `hello` | Fallback | No action |
| DM `hello` or `/unknown` | Fallback | Encrypted reply `Message received.` |

**Receiving and routing are separate.** The subscription and DM switch determine what arrives. Commands run before the fallback regardless of registration order. Without explicit `scopes`, a command accepts notes, comments and text DMs (kind 14). A public command must also [target the bot](PUBLIC.md#will-a-public-command-run). A matched command skips the fallback.

## 3. Middleware

The [allowlist](ACCESS.md) from chapter 1 is **middleware**, a function that runs before routing. Add a second rule to reject long text DMs before they reach any handler. Leave public posts alone.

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

Restart the bot. DM `/hello` to check that the command still works. Then DM `/hello this message is longer than forty characters.` The reply should be `Please shorten your message.` The middleware stopped the message before the command parser saw it.

```text
Verified public event or DM
  └─ Middleware
       ├─ Stops here → no handler runs
       └─ Calls next() → matching command or fallback
```

Call `await next()` once to pass control on. Code after it runs when the downstream work finishes successfully. If you reply and want to stop, return without calling `next()`.

Order matters. Keeping the allowlist first means an unknown sender won’t even get the length warning.

## 4. Arguments and validation

Add a DM-only command, `/name Ada`. Accept one word of 1 to 20 characters. If the name is missing, empty or too long, show the sender how to try again.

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

The `kind:14` scope limits this command to text DMs. Restart the bot and send these DMs.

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

**Check privacy.** Now reply to the public post with `/hello`. You should see `Hello!`, without Ada. A public session belongs to a thread and may be shared by multiple authors. A private session belongs to one conversation. Never ask someone to put personal data in a public command.

## 6. Thread context

How far down a discussion did someone ask a question? A session holds values your bot saved. In contrast, `ctx.thread()` fetches the chain of posts that led to this event. You can use this chapter with just the public bot from chapter 1.

Add this command before the startup block.

```js
bot.command(
  { command: "depth", scopes: ["kind:1", "kind:1111"] },
  async (ctx) => {
    const { entries, complete } = await ctx.thread();
    await ctx.reply(complete ? `Depth: ${entries.length}` : "Thread incomplete.");
  },
);
```

Restart without `--post`. Reply `/depth` directly to the bot’s original note. Expect `Depth: 1`. Reply `/depth` to the bot’s answer. If the bot is still the only tagged recipient and the relays return the full chain, expect `Depth: 3`.

```text
Bot’s note
├── You: /hello             ← separate branch
└── You: /depth             ← one ancestor
    └── Bot: Depth: 1
        └── You: /depth     ← three ancestors
```

The result excludes the triggering command and other branches. A missing parent or a lookup limit can make it [incomplete](PUBLIC.md#lazy-ancestor-context). Check `complete` before presenting a count as exact.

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
| A public command never runs | Check the [subscription, target and scopes](PUBLIC.md#public-listening-and-registration). Check that your client publishes to a relay the bot listens on and displays kind 1111 comments. A `readRelays` list alone opens no listener. |
| A repeated event does nothing | Chirli records the ID before middleware. Even after a failure, the same ID won’t run twice. Save your own job for business retries. |
| A send returns `"pending"` | Call `await bot.flushOutbox()` to retry the original signed message. Calling `send()` again creates a new one. |
