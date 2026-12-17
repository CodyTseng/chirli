import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdir,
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
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { nsecEncode, npubEncode } from "nostr-tools/nip19";

test("the tutorial runs public threads and private conversations side by side", async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  async function snippets(file: string) {
    const md = (await readFile(join(root, file), "utf8")).replaceAll(
      "\r\n",
      "\n",
    );
    return [...md.matchAll(/```ts\n([\s\S]*?)```/g)].map((match) => match[1]);
  }
  const blocks = await snippets("docs/TUTORIAL.md");
  assert.equal(blocks.length, 13);
  const first = blocks.slice(0, 4).join("\n");
  const [
    fallback,
    middleware,
    imports,
    name,
    typed,
    save,
    greet,
    persistent,
    depth,
  ] = blocks.slice(4);
  const [meetup] = await snippets("README.md");
  const [shopping] = await snippets("examples/shopping.md");

  // Use the reader's package.json and the local SDK as an installed dependency.
  const cwd = await mkdtemp(join(tmpdir(), "chirli-tutorial-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const tutorial = await readFile(join(root, "docs/TUTORIAL.md"), "utf8");
  const configs = [...tutorial.matchAll(/```json\s+([^`]+)```/g)];
  assert.equal(configs.length, 2);
  await writeFile(join(cwd, "package.json"), configs[0][1]);
  await writeFile(join(cwd, "tsconfig.json"), configs[1][1]);
  const modules = join(cwd, "node_modules");
  await mkdir(modules);
  await symlink(root, join(modules, "chirli"), "dir");
  for (const dep of ["nostr-tools", "zod", "@types"]) {
    await symlink(join(root, "node_modules", dep), join(modules, dep), "dir");
  }
  const owner = generateSecretKey();
  await writeFile(
    join(cwd, ".env"),
    [
      `BOT_NSEC=${nsecEncode(generateSecretKey())}`,
      `OWNER_NPUB=${npubEncode(getPublicKey(owner))}`,
      `STORAGE_KEY=${randomBytes(32).toString("hex")}`,
    ].join("\n"),
  );
  const options = { cwd, env: {}, timeout: 15000, encoding: "utf8" as const };
  const programs = new Set<string>();

  // Inject a socket-free transport before startup and drive the same entry point
  // with real signed events. Reuse the identities on restart.
  const setup = `
    import assert from "node:assert/strict";
    import { MemoryRelay } from "./node_modules/chirli/dist/examples/_support.js";
    const relay = new MemoryRelay();
    const sender = nsecSigner(process.env.TEST_SENDER);
    const peer = new Bot({ signer: sender, dm: true, database: ":memory:", transport: relay.transport() });
    peer.handle(ctx => { console.log(ctx.input.text); });
  `;
  const exchange = `
    try {
      await peer.start();
      const wire = relay.transport();
      const [root] = await wire.query([], { authors: [bot.pubkey], kinds: [1] });
      const posting = process.argv.includes("--post");
      assert.equal(Boolean(root), posting);
      let lastReply;
      for (const text of process.argv.slice(posting ? 3 : 2)) {
        if (posting && !text.startsWith("dm:")) {
          const note = text.startsWith("note:");
          const parent = text.startsWith("nested:") ? lastReply : root;
          const event = await peer.publishEvent({
            kind: note ? 1 : 1111,
            created_at: Math.floor(Date.now() / 1000),
            content: text.replace(/^(note|nested):/, ""),
            tags: [
              ["p", bot.pubkey], ["test", crypto.randomUUID()],
              ...(note ? [] : [
                ["E", root.id, "", bot.pubkey], ["K", "1"], ["P", bot.pubkey],
                ["e", parent.id, "", bot.pubkey], ["k", String(parent.kind)],
              ]),
            ],
          });
          await bot.idle();
          const outputs = await wire.query([], {
            authors: [bot.pubkey], kinds: [7, 1111], "#e": [event.id],
          });
          for (const output of outputs) {
            if (output.kind === 1111) {
              assert.equal(output.tags.find(t => t[0] === "E")[1], note ? event.id : root.id);
            }
            console.log(output.kind, output.content);
          }
          lastReply = outputs[0];
          continue;
        }
        assert.equal((await peer.send(bot.pubkey, text.replace(/^dm:/, ""))).status, "relay-accepted");
        await bot.idle();
        await peer.idle();
      }
    } finally {
      await peer.close();
      await sender.close();
    }
  `;
  let handlers = first;
  const run = (...messages: string[]) => runAs(owner, ...messages);
  const other = generateSecretKey();
  async function runAs(account: Uint8Array, ...messages: string[]) {
    programs.add(handlers);
    // In the tutorial, the reader posts the original note in a Nostr client.
    // The README example publishes its own note instead.
    const note =
      messages.includes("--post") && handlers !== meetup
        ? `await relay.transport().publish([], await signer.signEvent({
          kind: 1, tags: [], content: "Reply /hello to say hi.",
          created_at: Math.floor(Date.now() / 1000),
        }));`
        : "";
    const entry = handlers
      .replace(
        /const bot = new Bot(?:<[^>]+>)?\(\{/,
        (line) => `${line} transport: relay.transport(),`,
      )
      .replace("await bot.start();", () => `${note}await bot.start();`)
      .replace('await once(process, "SIGINT");', () => exchange);
    assert.ok(entry.includes("transport: relay.transport()"));
    assert.ok(entry.includes(exchange));
    await writeFile(join(cwd, "bot.ts"), setup + entry);
    const [ready, ...replies] = execFileSync(
      process.execPath,
      ["--env-file=.env", "bot.ts", ...messages],
      { ...options, env: { TEST_SENDER: nsecEncode(account) } },
    )
      .trim()
      .split(/\r?\n/);
    assert.match(ready, /^Ready: npub1/);
    return replies;
  }

  const received = "Message received.";
  assert.deepEqual(
    await run("--post", "dm:/hello", "/hello", "+1", "note:/hello"),
    ["Hello!", "1111 Hello!", "1111 Hello!"],
  );
  assert.deepEqual(await run("/hello"), ["Hello!"]);
  handlers = first.replace("try {", (line) => fallback + line);
  assert.deepEqual(await run("--post", "+1", "hello", "/hello"), [
    "7 +",
    "1111 Hello!",
  ]);
  assert.deepEqual(await runAs(other, "--post", "/hello", "+1"), []);
  assert.deepEqual(await runAs(other, "Message received."), []);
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
    .replace(/^const bot = new Bot.*$/m, () => typed)
    .replace("await ctx.reply(`Hi,", (line) => save + line)
    .replace('await ctx.reply("Hello!");', () => greet);
  assert.deepEqual(await run("/hello", "/name Ada", "/name", "/hello"), [
    "Hello!",
    "Hi, Ada!",
    usage,
    "Hello, Ada!",
  ]);
  assert.deepEqual(await run("/hello"), ["Hello!"]);
  handlers = handlers.replace(typed, () => persistent);
  assert.deepEqual(await run("/name Ada", "/name nostr:", "/hello"), [
    "Hi, Ada!",
    usage,
    "Hello, Ada!",
  ]);
  assert.deepEqual(await run("/hello"), ["Hello, Ada!"]);
  handlers = handlers.replace("try {", (line) => depth + line);
  assert.deepEqual(
    await run("--post", "/name Bob", "/hello", "/depth", "nested:/depth"),
    ["1111 Hello!", "1111 Depth: 1", "1111 Depth: 3"],
  );
  assert.deepEqual(await run("/hello", "/depth"), ["Hello, Ada!", received]);

  assert.deepEqual(await runAs(other, "/hello", "/name", long), []);

  handlers = meetup;
  assert.deepEqual(await run("--post", "/when", "+1", "/directions"), [
    "1111 Friday at 18:00 UTC.",
    "7 +",
  ]);
  assert.deepEqual(await run("/when", "/directions"), [
    "Friday at 18:00 UTC.",
    "Use the courtyard entrance.",
  ]);
  assert.deepEqual(await runAs(other, "/directions"), []);

  handlers = shopping;
  assert.deepEqual(await runAs(other, "Added milk.", "/list", "/clear"), []);
  assert.deepEqual(await run("milk", "bread", "/list", "/clear"), [
    "Added milk.",
    "Added bread.",
    "milk, bread",
    "List cleared.",
  ]);

  // Type-check every step as printed, without test instrumentation.
  let index = 0;
  for (const program of programs) {
    await writeFile(join(cwd, `chapter-${index++}.ts`), program);
  }
  await writeFile(join(cwd, "bot.ts"), first);
  execFileSync(
    process.execPath,
    [join(root, "node_modules/typescript/bin/tsc")],
    options,
  );
});
