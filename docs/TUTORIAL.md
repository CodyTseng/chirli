# Build your first Chirli bot

In this lesson you’ll write one handler for `/hello` and try it in two conversations. Chirli sends the reply back to the conversation where the command arrived.

| Where you send `/hello` | Where you see `Hello!` |
| --- | --- |
| In an encrypted direct message (DM) | In the same private conversation |
| As a reply to the bot’s public post | In a public comment under your reply |

## 1. Your first bot

You need **Node.js 24+**, a text editor and a Nostr client that supports encrypted DMs (NIP-17) and public comments (NIP-22). Chirli connects to public relays.

### Start with an empty folder

In your editor, create a folder called `my-bot`. Open it and create a file named `package.json` with these contents.

```json
{
  "private": true,
  "type": "module"
}
```

`private` prevents accidental publication to npm. `type` lets you use `import` and top-level `await` in `bot.ts`.

Open a terminal in `my-bot` and install the dependencies.

```sh
npm install chirli nostr-tools
npm install -D typescript @types/node
```

Chirli runs the bot. `nostr-tools` reads and displays Nostr public keys. The second command installs TypeScript and Node types for your editor.

Create `tsconfig.json` next to `package.json`. This tells TypeScript to use Node’s module rules and check your code without writing JavaScript files.

```json
{
  "compilerOptions": {
    "module": "NodeNext",
    "target": "ES2023",
    "types": ["node"],
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  }
}
```

### Set up the accounts

Use a dedicated bot account in your Nostr client. If you need one, create it in the client. Keep your personal account for testing.

Create `.gitignore` in `my-bot` so your secrets and local data stay out of Git.

```text
.env
chirli.sqlite*
node_modules/
```

Next, create `.env` beside `package.json`. Replace both placeholders with values from your Nostr client.

```dotenv
BOT_NSEC=nsec1...
OWNER_NPUB=npub1...
```

- `BOT_NSEC` is the **bot’s private key**. It lets Chirli sign events and decrypt messages. Never use your personal private key here or share this file.
- `OWNER_NPUB` is **your personal public key**. The bot will only answer you. Paste the `npub` as it appears in your client.

### Create the bot

Create `bot.ts` in the same folder. You’ll build this file in four parts. Start by reading the two keys from `.env`.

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
```

The signer gives the bot its identity. `dm: true` opens its private inbox. We keep data in memory for now. The [allowlist](ACCESS.md) checks the sender before any handler runs. `decode` gives it the public key in the format it expects.

### Listen for public replies

Append this block to `bot.ts`. It listens for notes (kind 1) and comments (kind 1111) that tag the bot’s public key.

```ts
bot.subscribe({
  // For an existing bot, use the read relays listed in its Nostr client.
  relays: DEFAULT_READ_RELAYS,
  filters: [{ kinds: [1, 1111], "#p": [await signer.getPublicKey()] }],
});
```

**Choose where to listen.** If the bot has no relay list yet, keep `DEFAULT_READ_RELAYS`. Otherwise, open the bot account’s relay settings in your Nostr client. Replace `DEFAULT_READ_RELAYS` in `bot.subscribe()` with the URLs marked for reading, including those used for both reading and writing. For example, use `relays: ["wss://read.example"],` with your own URL. Remove the unused `DEFAULT_READ_RELAYS` import.

Other clients use the bot’s [advertised read relays](RELAYS.md#account-announcements) to deliver public replies. Chirli reuses an existing read list at startup, but `subscribe()` listens only on the URLs you give it.

A reply in a Nostr client usually adds the `p` tag for you. Typing a username alone may leave it out.

### Answer a command

Append the handler below. Chirli calls it when an allowed sender sends `/hello`. The context, `ctx`, tells `reply()` where to answer. A private message gets an encrypted reply. A public reply gets a public comment.

```ts
bot.command({ command: "hello" }, async (ctx) => {
  await ctx.reply("Hello!");
});
```

### Start and stop the bot

Finish `bot.ts` with this block. `start()` connects to relays and activates both listeners. It can also update the bot’s [account announcements](RELAYS.md#account-announcements) and public command catalog. Pressing Ctrl+C sends `SIGINT`, so the program closes the bot and signer.

```ts
try {
  await bot.start();
  console.log("Ready:", npubEncode(bot.pubkey));
  await once(process, "SIGINT");
} finally {
  await bot.close();
  await signer.close();
}
```

Save `bot.ts`. Your project should now look like this, excluding installed dependencies and the lockfile.

```text
my-bot/
├── package.json
├── tsconfig.json
├── .gitignore
├── .env
└── bot.ts
```

Run this in `my-bot`. Node reads `.env` and runs the TypeScript file directly.

```sh
node --env-file=.env bot.ts
```

### Try both conversations

Wait for `Ready: npub1...`. That is the bot’s public address.

1. **Prepare a public post.** In your Nostr client, use the bot account to post “Reply /hello to say hi.” You can also use an existing note by the bot.
2. **Send a DM.** Switch to your personal account. Find the bot by its printed `npub`, send `/hello` privately and look for `Hello!` in the chat.
3. **Reply in public.** From the same personal account, reply to the bot’s note with just `/hello`. Keep the bot as the only tagged recipient. Anyone reading the thread can see the comment `Hello!` under your reply.

Keep editing the same `bot.ts` in the next chapters. After each edit, stop with Ctrl+C, rerun `node --env-file=.env bot.ts` and send a fresh message. Earlier replies normally do not trigger handlers on startup.

## 2. Command routing

### React to comments

Reply to the same note with `+1`. Nothing happens yet. The subscription accepts the event, but it matches no command. Add one fallback after the `/hello` registration and before `try`.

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

Chirli validates arguments **before** calling the command handler. Invalid arguments skip the fallback too. Without an error handler, the sender would get no hint. Use [argument types](API.md#supported-argument-types) to accept other values such as numbers or a final phrase with spaces.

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

The invalid command never reached the write. Chirli saves [session changes](SESSIONS.md) when processing succeeds.

**Check privacy.** Now reply to the public post with `/hello`. You should see `Hello!`, without Ada. A public session belongs to a thread and may be shared by multiple authors. A private session belongs to one conversation. Never ask someone to put personal data in a public command.

### Keep a name across restarts

Right now the name disappears when the process stops. To save it on disk, add `STORAGE_KEY` to `.env`. Use a password manager to supply **64 random hexadecimal characters** (32 bytes). Keep this separate from the bot’s private key.

Replace the `const bot = new Bot...` line again. Omitting `database` selects the default `chirli.sqlite` file. The storage key encrypts local message and session payloads.

```ts
const key = process.env.STORAGE_KEY;
if (!key || !/^[0-9a-f]{64}$/i.test(key)) throw new Error("Check STORAGE_KEY");

const bot = new Bot<{ name: string }>({
  signer,
  dm: true,
  storageKey: Buffer.from(key, "hex"),
});
```

Restart and send `/name Ada` again. Stop with Ctrl+C, restart from the same folder and send `/hello` privately. This time you should still see `Hello, Ada!`. Keep the database and storage key together when moving the bot.

## 6. Thread context

How far down a discussion did someone ask a question? A session holds values your bot saved. In contrast, `ctx.thread()` fetches the chain of posts that led to this event. You can use this chapter with just the public bot from chapter 1.

Add this command before the startup block.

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

- [Public notes and comments](PUBLIC.md) explains subscriptions, command targets and public replies.
- [Sending and history](API.md#sending-and-history) shows how to send a notification when there is no incoming message to reply to.
- [Complete examples](https://github.com/CodyTseng/chirli/blob/main/examples/README.md) include a shopping list, message history and delayed replies.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| A command gets no reply | Check that middleware calls `next()`. For invalid arguments, check `bot.catch()`. |
| Startup fails | Check the signer and relay settings. By default [command sync](NIP-CD.md#automatic-startup-reconciliation) needs every write relay. |
| No DM arrives | Check that `OWNER_NPUB` is the sending account’s public key. Then check `dm: true` and [inbox relays](RELAYS.md). Send a new DM after startup. [Earlier messages](RECOVERY.md#live-messages-and-recovered-history) may predate activation. |
| A public command never runs | Check the [subscription, target and scopes](PUBLIC.md#public-listening-and-registration). Check that your client publishes to a relay the bot listens on and displays kind 1111 comments. A `readRelays` list alone opens no listener. |
| A repeated event does nothing | Chirli records the ID before middleware. Even after a failure, the same ID won’t run twice. Save your own job for business retries. |
| A send returns `"pending"` | Call `await bot.flushOutbox()` to retry the original signed message. Calling `send()` again creates a new one. |
