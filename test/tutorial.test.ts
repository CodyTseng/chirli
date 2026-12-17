import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the tutorial runs from the first DM through an encrypted session restart", async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const tutorial = await readFile(join(root, "docs/TUTORIAL.md"), "utf8");
  const blocks = [...tutorial.matchAll(/```js\n([\s\S]*?)```/g)].map(
    (match) => match[1],
  );
  assert.equal(blocks.length, 7);
  const [first, hello, middleware, imports, name, save, greet] = blocks;
  const readme = await readFile(join(root, "README.md"), "utf8");
  const shopping = readme.match(/```js\n([\s\S]*?)```/)?.[1];
  assert.ok(shopping);

  // Reproduce the checkout's package self-reference and compiled example imports.
  const cwd = await mkdtemp(join(tmpdir(), "chirli-tutorial-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await copyFile(join(root, "package.json"), join(cwd, "package.json"));
  for (const dir of ["dist", "node_modules"]) {
    await symlink(join(root, dir), join(cwd, dir), "dir");
  }
  // Only generated accounts are visible to the child processes.
  const options = { cwd, env: {}, timeout: 15000, encoding: "utf8" as const };
  function init(file: string, ...args: string[]) {
    return execFileSync(
      process.execPath,
      ["dist/examples/live/setup.js", "--file", file, ...args],
      options,
    );
  }

  const identity = init(".env.sender").match(
    /Bot identity: ([a-f0-9]{64})/,
  )?.[1];
  assert.ok(identity);
  init(".env.other");
  init(".env.tutorial", "--allow", identity);

  // Inject a socket-free transport before startup and drive the same entry point
  // with DMs instead of waiting for Ctrl+C. Reuse the identities on restart.
  const setup = `
    import assert from "node:assert/strict";
    import { MemoryRelay } from "./dist/examples/_support.js";
    import { readFileSync } from "node:fs";
    import { parseEnv } from "node:util";
    const relay = new MemoryRelay();
    const sender = nsecSigner(parseEnv(readFileSync(process.argv[2], "utf8")).CHIRLI_NSEC);
    const peer = new Bot({ signer: sender, dm: true, database: ":memory:", transport: relay.transport() });
    peer.handle(ctx => { console.log(ctx.input.text); });
  `;
  const exchange = `
    try {
      await peer.start();
      for (const text of process.argv.slice(3)) {
        assert.equal((await peer.send(bot.pubkey, text)).status, "relay-accepted");
        await bot.idle();
        await peer.idle();
      }
    } finally {
      await peer.close();
      await sender.close();
    }
  `;
  let handlers = first;
  const run = (...messages: string[]) => runAs(".env.sender", ...messages);
  async function runAs(account: string, ...messages: string[]) {
    const entry = handlers
      .replace("new Bot({", "new Bot({ transport: relay.transport(),")
      .replace('await once(process, "SIGINT");', () => exchange);
    assert.match(
      entry,
      /const bot = new Bot\(\{ transport: relay\.transport\(\),/,
    );
    assert.ok(entry.includes(exchange));
    await writeFile(join(cwd, "bot.mjs"), setup + entry);
    const [ready, ...replies] = execFileSync(
      process.execPath,
      ["--env-file=.env.tutorial", "bot.mjs", account, ...messages],
      options,
    )
      .trim()
      .split(/\r?\n/);
    assert.match(ready, /^Ready: npub1/);
    return replies;
  }

  const received = "Message received.";
  assert.deepEqual(await run("Anyone there?"), [received]);
  assert.deepEqual(await runAs(".env.other", "Message received."), []);
  handlers = handlers.replace("bot.handle(", (line) => hello + line);
  assert.deepEqual(await run("/hello", "hello", "/unknown"), [
    "Hello!",
    received,
    received,
  ]);
  handlers = handlers.replace("bot.command(", (line) => middleware + line);
  const long = "This message is longer than forty characters.";
  const shorter = "Please shorten your message.";
  assert.deepEqual(await run("/hello", long, `/hello ${long}`), [
    "Hello!",
    shorter,
    shorter,
  ]);

  handlers = imports + handlers.replace("bot.handle(", (line) => name + line);
  const usage = "Usage: /name <one word, up to 20 characters>";
  assert.deepEqual(
    await run(
      "/name Ada",
      "/name",
      "/name Ada Lovelace",
      "/name 123456789012345678901",
      "/names",
      "/hello",
    ),
    ["Hi, Ada!", usage, usage, usage, received, "Hello!"],
  );
  handlers = handlers
    .replace("await ctx.reply(`Hi,", (line) => save + line)
    .replace('await ctx.reply("Hello!");', () => greet);
  assert.deepEqual(await run("/hello", "/name Ada", "/name", "/hello"), [
    "Hello!",
    "Hi, Ada!",
    usage,
    "Hello, Ada!",
  ]);
  assert.deepEqual(await run("/name Ada", "/name nostr:", "/hello"), [
    "Hi, Ada!",
    usage,
    "Hello, Ada!",
  ]);
  assert.deepEqual(await run("/hello"), ["Hello, Ada!"]);

  assert.deepEqual(await runAs(".env.other", "/hello", "/name", long), []);

  handlers = shopping;
  assert.deepEqual(
    await runAs(".env.other", "Added milk.", "/list", "/clear"),
    [],
  );
  assert.deepEqual(await run("milk", "bread", "/list", "/clear"), [
    "Added milk.",
    "Added bread.",
    "milk, bread",
    "List cleared.",
  ]);
});
