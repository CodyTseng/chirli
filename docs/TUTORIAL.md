# Build your first bot

Write and test a DM command locally. Then move the same handler into an application. You need Node.js 24+ and the [Chirli checkout](https://github.com/CodyTseng/chirli).

## 1. Send a test message offline

Run `npm ci --ignore-scripts` in the repository root. Create `examples/first-bot.ts` with this code:

```ts
import { createDemo } from "./_support.js";

const demo = createDemo<{ visits: number }>();
const bot = demo.service;

bot.command({ command: "ping", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply("pong");
});

bot.handle(async (ctx) => {
  await ctx.reply("Try /ping");
});

try {
  await demo.start();
  console.log(await demo.request("/ping"));
  console.log(await demo.request("hello"));
} finally {
  await demo.close();
}
```

Build and run from the repository root. Repeat these two commands after each edit.

```sh
npm run build
node dist/examples/first-bot.js
```

You should see `pong` followed by `Try /ping`. The first input matches the command. The second reaches the fallback.

[`createDemo`](https://github.com/CodyTseng/chirli/blob/main/examples/_support.ts) is a checkout-only helper. It provides two disposable accounts and an in-memory relay. `demo.start()` starts both Bots, and `demo.request(text)` sends a real encrypted DM and expects exactly one reply. Your application will create its own `Bot` instead.

## 2. Add a command

Add this import at the top of the file:

```ts
import { npubEncode } from "nostr-tools/nip19";
```

Insert the handler before the `try` block:

```ts
bot.command({ command: "hello", scopes: ["kind:14"] }, async (ctx) => {
  await ctx.reply(`Hello, nostr:${npubEncode(ctx.sender)}!`);
});
```

Change `demo.request("hello")` to `demo.request("/hello")`. Run again. The greeting includes the sender's public identity. The command name in code has no slash. The message must include it.

### Validate command parameters with Zod

Add these imports at the top of the file.

```ts
import { InvalidArgsError } from "chirli";
import { randomInt } from "node:crypto";
import { bigint, object } from "zod";
```

Add the following before the `try` block. Middleware runs before command routing even if you register it after a command.

```ts
bot.use(async (ctx, next) => {
  try {
    await next();
  } catch (error) {
    if (!(error instanceof InvalidArgsError) || error.command !== "roll") {
      throw error;
    }
    await ctx.reply("Usage: /roll <1..20>");
  }
});

bot.command(
  {
    command: "roll",
    scopes: ["kind:14"],
    args: object({ sides: bigint().min(1n).max(20n) }),
  },
  async (ctx, { sides }) => {
    const rolled = randomInt(1, Number(sides) + 1);
    await ctx.reply(`Rolled ${rolled} on a ${sides}-sided die.`);
  },
);
```

Try each input by changing the last `demo.request(...)` call.

| Input | Expected reply |
| --- | --- |
| `/roll 6` | A roll between 1 and 6 |
| `/roll`, `/roll invalid` or `/roll 21` | `Usage: /roll <1..20>` |
| `roll 6` | `Try /ping` |

Chirli decodes unsigned integers as `bigint` before validation. A matched command with invalid arguments skips both its handler and the fallback. The middleware above supplies the usage reply. For a restricted bot, [check the sender](ACCESS.md) before sending usage replies. [Argument rules](API.md#zod-command-arguments)

## 3. Persist conversation state

The `visits` type in step 1 describes the session. Register this command before the `try` block:

```ts
bot.command({ command: "visit", scopes: ["kind:14"] }, async (ctx) => {
  const visits = ((await ctx.session.getItem("visits")) ?? 0) + 1;
  ctx.session.setItem("visits", visits);
  await ctx.reply(`Visit ${visits}`);
});
```

Replace the two `console.log` calls with:

```ts
console.log(await demo.request("/visit"));
console.log(await demo.request("/visit"));
```

You should see `Visit 1` and `Visit 2`. A fresh run starts over because the demo lives in memory. For a close-and-reopen example, run `npm run example:storage`.

Session changes commit when processing succeeds. An uncaught handler error discards them. Each DM conversation has separate state. [Sessions and custom storage](SESSIONS.md)

## 4. Move the handlers into an application

Choose one of the two paths below. Use a dedicated account. Startup publishes the registered definitions by default and can withdraw missing commands. [Command ownership](NIP-CD.md#automatic-startup-reconciliation)

### Use the live example

1. Open `examples/live/commands.ts`. Add the `import` statements from step 2 **at the top of the file**, alongside the existing imports.
2. Inside the `runLive` callback, add only the new `bot.use(...)` and `bot.command(...)` calls. Keep the existing `/ping` and fallback. The runner handles startup and shutdown.
3. For `/visit`, change `runLive(` to `runLive<{ visits: number }>(` and add the step 3 command in the same callback.

Run `npm run build`. Before going online, check the [credentials and relay settings](https://github.com/CodyTseng/chirli/blob/main/examples/live/README.md). Then run `npm run bot:commands` and send a fresh DM to the printed npub. Reuse the same account, database, mode and storage key to keep the count across restarts.

### Use your own application

Start with the [standalone bot](../README.md#build-your-own-bot). Install `zod@4` for `/roll` and `nostr-tools` for `/hello` as direct dependencies. Add the step 2 imports at the top of the file and the new registrations before `await bot.start()`. Keep just one `ping` and one `handle()`. In TypeScript, use `new Bot<{ visits: number }>(...)` for the same session type.

### Install this checkout

Run `npm run pack:release` in the Chirli repository. It builds and checks a local `chirli-<version>.tgz` without publishing it. From your application directory run `npm install /absolute/path/to/chirli-<version>.tgz`, substituting the actual path and filename. Import from `"chirli"`. The package excludes the demo helpers.

## Troubleshooting

| Symptom | Check first |
| --- | --- |
| Startup fails before the ready message | Check the signer and relay settings. By default [command sync](NIP-CD.md#automatic-startup-reconciliation) needs every write relay. |
| No DM arrives | Set `dm: true`. Check the [relay list](RELAYS.md) and send a new DM after startup. [Earlier messages](RECOVERY.md#live-messages-and-recovered-history) may predate activation. |
| A public command never runs | Check the [subscription, target and scopes](PUBLIC.md#public-listening-and-registration). A `readRelays` list alone opens no listener. |
| `dispatch()` returns `"queued"` but work is unfinished | Call `await bot.idle()` outside handlers to drain queued work. Check middleware and [error callbacks](API.md#processing-and-observations). |
| A repeated event does nothing | Its ID may already be claimed, even after a failure. Send a fresh event to test again. Persist your own job for business retries. |
| A send returns `"pending"` | Call `await bot.flushOutbox()` to retry the original signed message. Calling `send()` again creates a new one. |
