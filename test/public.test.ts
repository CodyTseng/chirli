import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import assert from "node:assert/strict";
import { npubEncode } from "nostr-tools/nip19";
import {
  getPublicKey,
  matchFilter,
  type Event,
  type Filter,
} from "nostr-tools";
import {
  Bot,
  nsecSigner,
  generateSecretKey,
  allowlist,
  type BotOptions,
  type Input,
  type Transport,
} from "../src/index.js";
import {
  localNip17Identity,
  rumor,
  wrap,
  standardEnvelope,
} from "../src/protocol.js";
import {
  PublicThreads,
  threadStructure,
  commentReply,
} from "../src/public-thread.js";
import { testRelay } from "./relay.js";
import { relayFrames } from "./relay-frames.js";
import { MemoryRelay } from "../examples/_support.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const urls = ["ws://one.invalid", "ws://two.invalid"];
const author = localNip17Identity(),
  other = localNip17Identity();
const note = (content: string, tags: string[][] = []) =>
  author.sign({
    kind: 1,
    created_at: Math.floor(Date.now() / 1000),
    content,
    tags,
  });
const comment = async (root: Event, parent: Event, text: string) =>
  author.sign(
    commentReply(
      parent,
      { id: root.id, kind: String(root.kind), author: root.pubkey },
      text,
    ),
  );
function graph(events: Event[], overrides: Partial<Transport> = {}) {
  const queries: Filter[] = [];
  const transport: Transport = {
    query: async (_urls, filter) => {
      queries.push(filter);
      return events
        .filter((event) => matchFilter(filter, event))
        .slice(0, filter.limit);
    },
    publish: async () => {},
    subscribe: () => ({ ready: Promise.resolve(), close() {} }),
    close() {},
    ...overrides,
  };
  return { transport, queries };
}
function setup(
  extra: Partial<
    Pick<
      BotOptions,
      "transport" | "writeRelays" | "discoveryRelays" | "readRelays"
    >
  > = {},
) {
  const network = new MemoryRelay(),
    base = network.transport(),
    published: Event[] = [];
  const transport = {
    ...base,
    publish: async (relays: string[], event: Event) => {
      published.push(event);
      await base.publish(relays, event);
    },
  };
  const frames = relayFrames(
    (extra.transport as Transport | undefined) ?? transport,
  );
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const bot = new Bot({
    signer: nsecSigner(secret),
    database: ":memory:",
    dm: true,
    dmRelays: urls,
    relays: urls,
    readRelays: urls,
    ...extra,
    transport: frames.transport,
  });
  bot.subscribe({
    relays: extra.readRelays ?? urls,
    filters: [
      { kinds: [1, 1111], "#p": [pubkey] },
      { kinds: [1111], "#P": [pubkey] },
    ],
  });
  return {
    bot,
    published,
    transport: frames.transport,
    deliver: frames.deliver,
  };
}

test("one command and input API receives kind 14, 1 and 1111; replies preserve privacy and NIP-22 root/parent", async () => {
  const { bot, published } = setup(),
    inputs: Input[] = [];
  const errors: unknown[] = [];
  bot.onError((error) => {
    errors.push(error);
  });
  bot.command({ command: "ping" }, async (ctx) => {
    inputs.push(ctx.input);
    assert.equal(ctx.sender, author.pubkey);
    await ctx.reply("pong");
  });
  try {
    await bot.start();
    const dm = rumor(author.pubkey, bot.pubkey, "/ping");
    await bot.dispatch(
      await wrap(dm, author, bot.pubkey, bot.pubkey, standardEnvelope),
    );
    await bot.idle();
    const root = await note(`/ping@nostr:${npubEncode(bot.pubkey)}`);
    assert.equal(await bot.dispatch(root), "queued");
    await bot.idle();
    const child = await comment(root, root, `/ping@${npubEncode(bot.pubkey)}`);
    assert.equal(await bot.dispatch(child), "queued");
    await bot.idle();
    assert.deepEqual(errors, []);
    assert.deepEqual(
      inputs.map((input) => input.event.kind),
      [14, 1, 1111],
    );
    assert.equal(inputs[0].id, dm.id);
    const definition = published.find((event) => event.kind === 31992);
    assert.deepEqual(
      definition?.tags.filter(([tag]) => tag === "s"),
      [
        ["s", "kind:14"],
        ["s", "kind:1"],
        ["s", "kind:1111"],
      ],
    );
    assert.ok(published.some((event) => event.kind === 1059));
    const replies = published.filter((event) => event.kind === 1111);
    assert.equal(replies.length, 2);
    assert.equal(threadStructure(replies[0]).root?.id, root.id);
    assert.equal(threadStructure(replies[1]).root?.id, root.id);
    assert.equal(threadStructure(replies[1]).parent?.id, child.id);
    assert.deepEqual(
      replies[1].tags.filter((tag) => tag[0] === "p"),
      [["p", author.pubkey]],
    );
  } finally {
    await bot.close();
  }
});

test("public replies merge p/P recipients' read relays with write and source relays and keep them on retry", async () => {
  const source = "ws://source.invalid",
    discovery = "ws://discovery.invalid",
    shared = "ws://shared.invalid",
    parentRead = "ws://parent-read.invalid",
    rootRead = "ws://root-read.invalid",
    write = urls[0];
  const announce = (signer: typeof author, tags: string[][]) =>
    signer.sign({ kind: 10002, created_at: 10, tags, content: "" });
  const events = await Promise.all([
    announce(author, [
      ["r", shared],
      ["r", rootRead, "read"],
      ["r", write, "read"],
    ]),
    announce(other, [
      ["r", `${shared}/`, "read"],
      ["r", source, "read"],
      ["r", parentRead, "read"],
      ["r", "ws://write-only.invalid", "write"],
    ]),
  ]);
  const queries: { relays: string[]; authors?: string[] }[] = [];
  const replies: { relays: string[]; event: Event }[] = [];
  let fail = true;
  const { transport } = graph(events, {
    async query(relays, filter) {
      if (filter.kinds?.includes(10002))
        queries.push({ relays, authors: filter.authors });
      return relays.includes(discovery)
        ? events.filter((event) => matchFilter(filter, event))
        : [];
    },
    async publish(relays, event) {
      if (event.kind !== 1111) return;
      replies.push({ relays, event });
      if (fail && relays.includes(write)) throw new Error("no write ACK");
    },
  });
  const { bot, deliver } = setup({
    transport,
    writeRelays: [write],
    discoveryRelays: [discovery],
    readRelays: [source],
  });
  bot.handle(async (ctx) => {
    await ctx.reply("immediate");
  });
  try {
    await bot.start();
    queries.length = 0;
    const root = await note("root");
    const childTemplate = commentReply(
      root,
      { id: root.id, kind: String(root.kind), author: author.pubkey },
      "child",
    );
    childTemplate.tags.push(["p", bot.pubkey]);
    const child = await other.sign(childTemplate);
    deliver(source, child);
    await bot.idle();
    assert.deepEqual(queries, [
      { relays: [discovery], authors: [author.pubkey, other.pubkey] },
    ]);
    assert.deepEqual(
      replies.map(({ relays }) => relays),
      [
        [write, new URL(source).href],
        [shared, rootRead, parentRead],
      ],
    );
    fail = false;
    await bot.flushOutbox();
    assert.equal(queries.length, 1);
    assert.deepEqual(replies.slice(2), replies.slice(0, 2));

    queries.length = 0;
    await bot.reply(root, "delayed");
    assert.deepEqual(queries, [
      { relays: [discovery], authors: [author.pubkey] },
    ]);
    assert.deepEqual(
      replies.slice(4).map(({ relays }) => relays),
      [[write], [shared, rootRead]],
    );
  } finally {
    await bot.close();
  }
});

test("a recipient ACK cannot complete a public retry, and discovered loopback aliases are blocked", async () => {
  const write = await testRelay(),
    read = await testRelay();
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    dm: true,
    dmRelays: [write.url],
    subscriptions: [
      { relays: [write.url, read.url], filters: [{ kinds: [1, 1111] }] },
    ],
    relays: [write.url],
    readRelays: [write.url, read.url],
  });
  try {
    const event = await author.sign({
      kind: 10002,
      created_at: 10,
      tags: [
        ["r", read.url],
        ["r", read.url.replace("127.0.0.1", "localhost")],
      ],
      content: "",
    });
    write.events.set(event.id, event);
    await bot.start();
    write.reject(true);
    const reply = await bot.reply(await note("root"), "hello");
    assert.equal(reply.status, "pending");
    assert.ok(!write.events.has(reply.id));
    assert.ok(read.events.has(reply.id));
    write.reject(false);
    read.reject(true);
    await bot.flushOutbox();
    assert.ok(
      write.events.has(reply.id),
      "write relay gets the original signed reply on retry",
    );
    const next = await bot.reply(await note("another root"), "world");
    assert.equal(next.status, "relay-accepted");
    assert.ok(write.events.has(next.id));
    assert.ok(!read.events.has(next.id));
    assert.equal(read.connections, 1);
  } finally {
    await bot.close();
    await read.close();
    await write.close();
  }
});

test("explicit scopes, verified source, target and allowlist gate public handlers", async () => {
  const { bot, deliver } = setup();
  let calls = 0,
    middleware = 0,
    fallback = 0;
  bot.use(allowlist([author.pubkey]));
  bot.command({ command: "ping", scopes: ["kind:1", "kind:1111"] }, () => {
    calls++;
  });
  bot.command({ command: "private", scopes: ["kind:14"] }, () =>
    assert.fail("DM command on public"),
  );
  bot.use(async (_ctx, next) => {
    middleware++;
    await next();
  });
  bot.handle(() => {
    fallback++;
  });
  try {
    await bot.start();
    const qualifier = npubEncode(bot.pubkey);
    for (const event of [
      await note("/ping"),
      await note(`/private@${qualifier}`),
      await note(`Hello nostr:${qualifier}`, [["p", other.pubkey]]),
    ])
      deliver(urls[0], event);
    for (const event of [
      await note(" /ping", [["p", bot.pubkey]]),
      await note("ordinary reply", [["p", bot.pubkey]]),
      await note(`/ping@${npubEncode(other.pubkey)}`, [["p", bot.pubkey]]),
      await note(`/private@${qualifier}`, [["p", bot.pubkey]]),
      await note("/ping", [
        ["p", bot.pubkey],
        ["p", other.pubkey],
      ]),
    ])
      assert.equal(await bot.dispatch(event), "queued");
    const valid = await note(`/ping@${qualifier}`);
    await assert.rejects(
      bot.dispatch({ ...valid, sig: "0".repeat(128) }),
      /valid signed/,
    );
    deliver("ws://untrusted.invalid", valid);
    const forbidden = await other.sign({
      kind: 1,
      created_at: 1,
      tags: [["p", bot.pubkey]],
      content: "/ping",
    });
    assert.equal(await bot.dispatch(forbidden), "queued");
    await bot.idle();
    assert.equal(await bot.dispatch(forbidden), "duplicate");
    assert.equal(await bot.dispatch(valid), "queued");
    assert.equal(
      await bot.dispatch(await note("/ping", [["p", bot.pubkey]])),
      "queued",
    );
    await bot.idle();
    assert.equal(calls, 2);
    assert.equal(middleware, 7);
    assert.equal(fallback, 5);
    assert.equal(bot.dmHistory(author.pubkey).messages.length, 0);
  } finally {
    await bot.close();
  }
});
test("the public inbox delivers p-tagged posts and comments to handle without commands", async () => {
  const { bot, published, transport, deliver } = setup();
  const received: string[] = [];
  bot.handle(async (ctx) => {
    received.push(ctx.input.id);
    await ctx.reply("hello");
  });
  try {
    await bot.start();
    const tags = [["p", bot.pubkey]];
    const root = await note("Plain text", tags);
    const template = commentReply(
      root,
      { id: root.id, kind: "1", author: root.pubkey },
      "A tagged comment without an inline mention",
    );
    template.tags.push(...tags);
    const child = await author.sign(template);
    const history = await note("Earlier public post", tags);
    for (const event of [
      await note("Tagged someone else", [["p", other.pubkey]]),
      await note(`Hi nostr:${npubEncode(bot.pubkey)}`),
      { ...root, sig: "0".repeat(128) },
    ])
      deliver(urls[0], event);
    deliver("ws://untrusted.invalid", root);
    deliver(urls[0], history, "history");
    assert.equal(await bot.dispatch(history), "duplicate");
    await transport.publish([urls[0]], root);
    await transport.publish([urls[0]], child);
    assert.equal(await bot.dispatch(root), "duplicate");
    await bot.idle();
    assert.deepEqual(received, [root.id, child.id]);
    assert.ok(!published.some((event) => event.kind === 31992));
    const replies = published.filter(
      (event) => event.kind === 1111 && event.pubkey === bot.pubkey,
    );
    assert.deepEqual(
      replies.map((event) => threadStructure(event).parent?.id),
      [root.id, child.id],
    );
    assert.ok(
      replies.every((event) => threadStructure(event).root?.id === root.id),
    );
  } finally {
    await bot.close();
  }
});

test("public replay and replicas deduplicate durably across stop/start and reopen; public sessions stay separate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-public-")),
    database = join(directory, "test.sqlite"),
    signer = nsecSigner(generateSecretKey()),
    network = new MemoryRelay();
  const wire = network.transport();
  let calls = 0;
  const make = () =>
    new Bot<{ count: number }>({
      signer,
      database,
      transport: network.transport(),
      dm: true,
      dmRelays: urls,
      subscriptions: [{ relays: urls, filters: [{ kinds: [1, 1111] }] }],
      relays: urls,
      readRelays: urls,
    });
  const register = (bot: ReturnType<typeof make>) =>
    bot.command({ command: "ping", scopes: ["kind:1"] }, async (ctx) => {
      assert.ok(ctx.conversation.startsWith("public:"));
      assert.equal("message" in ctx, false);
      assert.equal("history" in ctx, false);
      assert.equal("getMessage" in ctx, false);
      ctx.session.setItem(
        "count",
        ((await ctx.session.getItem("count")) ?? 0) + 1,
      );
      calls++;
    });
  let bot = make();
  register(bot);
  try {
    const old = await note("historical", [["p", await signer.getPublicKey()]]);
    await wire.publish(urls, old);
    await bot.start();
    await bot.setSession(author.pubkey, { count: 99 });
    assert.equal(await bot.dispatch(old), "duplicate");
    const live = await note("/ping", [["p", bot.pubkey]]);
    assert.equal(await bot.dispatch(live), "queued");
    assert.equal(await bot.dispatch(live), "duplicate");
    await bot.idle();
    assert.equal(calls, 1);
    assert.deepEqual(await bot.getSession(author.pubkey), { count: 99 });
    await bot.stop();
    await bot.start();
    assert.equal(await bot.dispatch(live), "duplicate");
    await bot.close();
    bot = make();
    register(bot);
    await bot.start();
    assert.equal(await bot.dispatch(live), "duplicate");
    await bot.idle();
    assert.equal(calls, 1);
  } finally {
    await bot.close();
    await rm(directory, { recursive: true, force: true });
  }
});
test("explicit scopes require supported, distinct kinds and can be registered without read relays", async () => {
  const { bot } = setup();
  try {
    for (const scopes of [
      [],
      [`author:${author.pubkey}`],
      ["kind:1", "kind:1"],
      ["kind:7"],
      ["kind:15"],
    ])
      assert.throws(
        () => bot.command({ command: "bad", scopes }, () => {}),
        /supported kind scopes/,
      );
    assert.throws(
      () => bot.command("ping" as never, () => {}),
      /definition object/,
    );
  } finally {
    await bot.close();
  }
  const privateBot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    dm: true,
    dmRelays: urls,
    relays: urls,
    readRelays: [],
    transport: graph([]).transport,
  });
  privateBot.command({ command: "ping" }, () => {});
  await privateBot.start();
  assert.deepEqual(privateBot.getCommandDefinitions()[0]?.scopes, [
    "kind:14",
    "kind:1",
    "kind:1111",
  ]);
  await privateBot.close();
});

test("public input can use the same relays that NIP-65 advertises for reading", async () => {
  const { WebSocketTransport } = await import("../src/index.js");
  const read = await testRelay(),
    write = await testRelay(),
    publisher = new WebSocketTransport(1000);
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    dm: true,
    subscriptions: [{ relays: [read.url], filters: [{ kinds: [1, 1111] }] }],
    dmRelays: [write.url],
    writeRelays: [write.url],
    readRelays: [read.url],
    discoveryRelays: [],
  });
  const seen: string[] = [];
  let resolve!: () => void;
  const received = new Promise<void>((done) => {
    resolve = done;
  });
  bot.handle(({ input }) => {
    seen.push(input.text);
    resolve();
  });
  try {
    await bot.start();
    const list = [...write.events.values()].find(
      (event) => event.kind === 10002,
    );
    assert.deepEqual(list?.tags, [
      ["r", new URL(read.url).href, "read"],
      ["r", new URL(write.url).href, "write"],
    ]);
    const tags = [["p", bot.pubkey]];
    await publisher.publish([write.url], await note("on write", tags));
    await publisher.publish([read.url], await note("on read", tags));
    await Promise.race([
      received,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("No public event on readRelays")),
          2000,
        ).unref(),
      ),
    ]);
    await bot.idle();
    assert.deepEqual(seen, ["on read"]);
  } finally {
    publisher.close();
    await bot.close();
    await read.close();
    await write.close();
  }
});
test("lazy root batch selects only mixed legacy/comment ancestors and ignores siblings, mentions and quotes", async () => {
  const root = await note("root"),
    legacy = await note("legacy", [["e", root.id, "", "root"]]),
    middle = await comment(root, legacy, "middle"),
    sibling = await comment(root, root, "sibling"),
    trigger = await comment(root, middle, "/summarize");
  const { transport, queries } = graph([
    root,
    legacy,
    middle,
    sibling,
    trigger,
  ]);
  const threads = new PublicThreads(transport, urls);
  const result = await threads.resolve(trigger);
  assert.equal(result.complete, true);
  assert.deepEqual(
    result.entries.map((input) => input.text),
    ["root", "legacy", "middle"],
  );
  assert.ok(
    queries.some(
      (filter) => filter.kinds?.[0] === 1 && filter["#e"]?.[0] === root.id,
    ),
  );
  assert.ok(
    queries.some(
      (filter) => filter.kinds?.[0] === 1111 && filter["#E"]?.[0] === root.id,
    ),
  );
  const positional = await note("positional", [
    ["e", root.id],
    ["e", legacy.id],
    ["e", sibling.id, "", "mention"],
  ]);
  assert.equal(threadStructure(positional).parent?.id, legacy.id);
  assert.deepEqual(
    (await threads.resolve(positional)).entries.map((input) => input.id),
    [root.id, legacy.id],
  );
  const lone = await note("lone", [["e", middle.id]]);
  assert.equal((await threads.rootForReply(lone)).id, root.id);
  const quote = await note(
    `quoted nostr:${(await import("nostr-tools/nip19")).noteEncode(root.id)}`,
    [["e", root.id]],
  );
  assert.equal(threadStructure(quote).parent, undefined);
});
test("thread bounds report missing data, timeout, size and mismatched roots without exposing unrelated branches", async () => {
  const root = await note("root"),
    missing = "a".repeat(64),
    trigger = await author.sign({
      kind: 1111,
      created_at: 1,
      content: "/ping",
      tags: [
        ["E", root.id, "", root.pubkey],
        ["K", "1"],
        ["P", root.pubkey],
        ["e", missing],
        ["k", "1"],
        ["p", author.pubkey],
      ],
    });
  let resolver = new PublicThreads(graph([root]).transport, urls);
  let result = await resolver.resolve(trigger);
  assert.equal(result.complete, false);
  assert.equal(result.reason, "missing-parent");
  resolver = new PublicThreads(
    graph([], { query: async () => new Promise(() => {}) }).transport,
    urls,
    { timeoutMs: 10 },
  );
  result = await resolver.resolve(trigger);
  assert.equal(result.reason, "timeout");
  const otherRoot = await note("unrelated"),
    bad = await comment(otherRoot, otherRoot, "bad branch"),
    mismatch = await comment(root, bad, "trigger");
  result = await new PublicThreads(
    graph([root, otherRoot, bad]).transport,
    urls,
  ).resolve(mismatch);
  assert.equal(result.reason, "root-mismatch");
  assert.deepEqual(result.entries, []);
  const malformed = {
    ...trigger,
    tags: trigger.tags.filter((tag) => tag[0] !== "K"),
  };
  assert.throws(() => threadStructure(malformed), /reference/);
  const legacy = await note("missing root", [["e", missing, "", "root"]]);
  await assert.rejects(resolver.rootForReply(legacy));
});
test("coordinate roots batch both coordinate kinds and direct replies preserve the address", async () => {
  const root = await author.sign({
      kind: 30023,
      created_at: 1,
      tags: [["d", "article"]],
      content: "article",
    }),
    address = `30023:${root.pubkey}:article`,
    child = await author.sign({
      kind: 1111,
      created_at: 2,
      content: "comment",
      tags: [
        ["A", address],
        ["K", "30023"],
        ["P", root.pubkey],
        ["a", address],
        ["e", root.id, "", root.pubkey],
        ["k", "30023"],
        ["p", root.pubkey],
      ],
    });
  const { transport, queries } = graph([root]);
  const resolver = new PublicThreads(transport, urls);
  const result = await resolver.resolve(child);
  assert.deepEqual(
    result.entries.map((input) => input.text),
    ["article"],
  );
  assert.ok(queries.some((filter) => filter["#A"]?.[0] === address));
  assert.ok(queries.some((filter) => filter["#a"]?.[0] === address));
  assert.equal(
    commentReply(child, await resolver.rootForReply(child), "ok").tags[0][0],
    "A",
  );
});

test("loopback replicas reconnect without replaying old public commands or duplicating live ones", {
  timeout: 10000,
}, async () => {
  const one = await testRelay(),
    two = await testRelay();
  const { WebSocketTransport } = await import("../src/index.js");
  const relays = [one.url, two.url],
    bot = new Bot({
      signer: nsecSigner(generateSecretKey()),
      database: ":memory:",
      dm: true,
      subscriptions: [{ relays: relays, filters: [{ kinds: [1, 1111] }] }],
      dmRelays: relays,
      readRelays: relays,
      writeRelays: relays,
      discoveryRelays: [],
      reconnect: { initialDelayMs: 10, maxDelayMs: 10, jitter: 0 },
    }),
    publisher = new WebSocketTransport(1000);
  let calls = 0;
  const until = async (check: () => boolean) => {
    const end = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > end) throw new Error("Local test deadline");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  bot.command({ command: "ping", scopes: ["kind:1"] }, async (ctx) => {
    calls++;
    await ctx.reply("pong");
  });
  try {
    await bot.start();
    const event = await note(`/ping@nostr:${npubEncode(bot.pubkey)}`, [
      ["p", bot.pubkey],
    ]);
    await publisher.publish(relays, event);
    await until(() => calls === 1);
    await bot.idle();
    one.disconnect();
    two.disconnect();
    await until(() => one.connections >= 3 && two.connections >= 3);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await bot.idle();
    assert.equal(calls, 1);
    await publisher.publish(relays, await note("/ping", [["p", bot.pubkey]]));
    await until(() => calls === 2);
    await bot.idle();
    assert.equal(
      [...one.events.values()].filter((e) => e.kind === 1111).length,
      2,
    );
  } finally {
    await bot.close();
    publisher.close();
    await one.close();
    await two.close();
  }
});
test("failed public processing is not replayed; outgoing reply retries retain the signed ID", async () => {
  const { bot, transport, published } = setup();
  let calls = 0;
  bot.command({ command: "ping", scopes: ["kind:1"] }, async (ctx) => {
    calls++;
    ctx.session.setItem("value", "public");
    await ctx.reply("ok");
    throw new Error("business failure");
  });
  const publish = transport.publish;
  let rejected = true;
  transport.publish = async (relays, event) => {
    if (event.kind === 1111 && rejected) {
      published.push(event);
      throw new Error("local ACK unavailable");
    }
    await publish(relays, event);
  };
  try {
    await bot.start();
    const event = await note("/ping", [["p", bot.pubkey]]);
    assert.equal(await bot.dispatch(event), "queued");
    await bot.idle();
    assert.equal(calls, 1);
    assert.equal(await bot.dispatch(event), "duplicate");
    const replies = () => published.filter((event) => event.kind === 1111);
    const original = replies()[0];
    assert.ok(original);
    const attempts = replies().length;
    rejected = false;
    await bot.flushOutbox();
    assert.equal(replies().length, attempts + 1);
    assert.ok(replies().every((reply) => reply.id === original.id));
    await bot.stop();
    await bot.start();
    assert.equal(calls, 1);
    assert.equal(await bot.getSession(author.pubkey), undefined);
  } finally {
    await bot.close();
  }
});

test("middleware mutation cannot rewrite authenticated public routing; a failing input stays claimed", async () => {
  let calls = 0;
  const { bot } = setup();
  bot.use(async (ctx, next) => {
    ctx.input.event.content = "/forged";
    ctx.input.event.pubkey = other.pubkey;
    await next();
  });
  bot.command({ command: "ping", scopes: ["kind:1"] }, () => {
    calls++;
    throw new Error("business failure");
  });
  try {
    await bot.start();
    const event = await note("/ping", [["p", bot.pubkey]]);
    assert.equal(await bot.dispatch(event), "queued");
    await bot.idle();
    assert.equal(calls, 1);
    assert.equal(await bot.dispatch(event), "duplicate");
    await bot.stop();
    await bot.start();
    assert.equal(calls, 1);
  } finally {
    await bot.close();
  }
});
test("targeted fallback, truncation and depth bounds are explicit and never include sibling context", async () => {
  const root = await note("root"),
    parent = await comment(root, root, "parent"),
    trigger = await comment(root, parent, "trigger"),
    queries: Filter[] = [];
  const fallback = graph([], {
    query: async (_urls, filter) => {
      queries.push(filter);
      return filter.ids?.includes(parent.id)
        ? [parent]
        : filter.ids?.includes(root.id)
          ? [root]
          : [];
    },
  }).transport;
  assert.deepEqual(
    (await new PublicThreads(fallback, urls).resolve(trigger)).entries.map(
      (input) => input.text,
    ),
    ["root", "parent"],
  );
  assert.ok(queries.some((filter) => filter.ids?.[0] === parent.id));
  const short = await new PublicThreads(graph([root, parent]).transport, urls, {
    maxDepth: 1,
  }).resolve(trigger);
  assert.equal(short.complete, false);
  assert.equal(short.reason, "depth-limit");
  const window = await new PublicThreads(
    graph([root, parent]).transport,
    urls,
    { maxEvents: 1 },
  ).resolve(trigger);
  assert.equal(window.complete, false);
});

test("public journal write failures neither lose admission nor forget an ACKed exact outbox event", async () => {
  const { PublicInbox } = await import("../src/public-inbox.js");
  let saves = 0,
    failAt = 0,
    calls = 0,
    failClaim = true;
  const publications: Event[] = [];
  class UnreliableStore extends Store {
    override saveMetadata(key: string, value: unknown) {
      if (++saves === failAt) throw new Error("local disk unavailable");
      super.saveMetadata(key, value);
    }
    override claimInput(id: string) {
      if (failClaim) throw new Error("local disk unavailable");
      return super.claimInput(id);
    }
  }
  const identity = localNip17Identity();
  const store = new UnreliableStore(
    ":memory:",
    generateSecretKey(),
    identity.pubkey,
  );
  const inbox = new PublicInbox(
    identity,
    store,
    graph([], {
      publish: async (_relays, event) => {
        publications.push(event);
      },
    }).transport,
    { relays: urls },
    urls,
    async () => {
      calls++;
    },
    () => {},
  );
  try {
    const event = await note("/ping", [["p", identity.pubkey]]);
    assert.throws(() => inbox.admit(event, "live", urls[0]), /disk/);
    assert.equal(calls, 0);
    failClaim = false;
    assert.equal(inbox.admit(event, "live", urls[0]), "queued");
    await inbox.idle();
    assert.equal(calls, 1);
    failAt = saves + 1;
    await assert.rejects(
      inbox.reply(
        { event, relay: urls[0], conversation: `public:e:${event.id}` },
        "unsaved",
      ),
      /disk/,
    );
    assert.equal(publications.length, 0);
    assert.deepEqual(store.listPublicReplies(identity.pubkey).entries, []);
    // Reply insertion succeeds, then the ACK checkpoint fails. Retrying must keep the signed ID.
    failAt = saves + 2;
    const result = await inbox.reply(
      { event, relay: urls[0], conversation: `public:e:${event.id}` },
      "pong",
    );
    assert.equal(result.status, "pending");
    assert.equal(publications.length, 1);
    assert.equal(
      store.listPublicReplies(identity.pubkey).entries[0].status,
      "pending",
    );
    await inbox.flush();
    assert.equal(publications.length, 2);
    assert.equal(publications[0].id, publications[1].id);
    assert.deepEqual(
      store.listPublicReplies(identity.pubkey).entries.map((r) => r.status),
      ["relay-accepted"],
    );
  } finally {
    await inbox.idle();
    store.close();
  }
});

test("public middleware exceptions report operational failure without escaping relay callbacks", async () => {
  const network = new MemoryRelay(),
    wire = network.transport(),
    original = new Error("application policy"),
    errors: unknown[] = [];
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    transport: network.transport(),
    subscriptions: [{ relays: urls, filters: [{ kinds: [1] }] }],
    relays: urls,
    readRelays: urls,
  });
  bot.onError((error) => {
    errors.push(error);
  });
  bot.use(() => {
    throw original;
  });
  bot.command({ command: "ping", scopes: ["kind:1"] }, () =>
    assert.fail("must be denied"),
  );
  try {
    await bot.start();
    await wire.publish(urls, await note("/ping", [["p", bot.pubkey]]));
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(errors.includes(original));
    assert.equal(bot.dmHistory(author.pubkey).messages.length, 0);
  } finally {
    await bot.close();
    wire.close();
  }
});

test("public replies persist across failed publication, restart and acceptance without leaking between accounts or modes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-reply-index-"));
  const database = join(directory, "history.sqlite");
  const storageKey = generateSecretKey();
  const signer = nsecSigner(generateSecretKey()),
    second = nsecSigner(generateSecretKey());
  const parent = await note("original public input");
  const network = new MemoryRelay();
  let offline = true;
  const attempts: string[] = [];
  const open = (identity = signer, mode: "nip17" | "nip4e" = "nip17") =>
    new Bot({
      database,
      storageKey,
      signer: identity,
      mode,
      relays: urls,
      transport: {
        ...network.transport(),
        async publish(_relays, event) {
          if (event.kind === 1111) {
            attempts.push(event.id);
            if (offline) throw new Error("offline");
          }
        },
      },
    });
  let bot = open();
  try {
    await bot.start();
    const sent = await bot.reply(parent, "archived answer");
    assert.equal(sent.status, "pending");
    assert.deepEqual(
      bot.listPublicReplies({ status: "pending" }).entries.map((r) => r.id),
      [sent.id],
    );
    await bot.close();
    // Simulate the prior release, which stored only the pending journal.
    const legacy = new DatabaseSync(database);
    try {
      legacy.exec("DROP TABLE public_replies");
    } finally {
      legacy.close();
    }
    bot = open();
    await assert.rejects(bot.start(), /offline/);
    assert.equal(bot.getPublicReply(sent.id)?.status, "pending");
    await bot.close();
    offline = false;
    bot = open();
    await bot.start();
    await bot.flushOutbox();
    assert.ok(attempts.length >= 2 && attempts.every((id) => id === sent.id));
    const record = bot.getPublicReply(sent.id);
    assert.ok(record);
    assert.equal(record.status, "relay-accepted");
    assert.equal(record.parentAuthor, author.pubkey);
    assert.equal(record.parentId, parent.id);
    assert.equal(record.rootId, parent.id);
    assert.equal(record.text, "archived answer");
    record.event.content = "mutated";
    assert.equal(bot.getPublicReply(sent.id)?.event.content, "archived answer");
    await bot.react(parent);
    assert.deepEqual(bot.listMessages().entries, []);
    assert.deepEqual(bot.listConversations().entries, []);
    assert.equal(bot.listPublicReplies().entries.length, 1);
    assert.equal(bot.getPublicReply(parent.id), undefined);
    assert.deepEqual(
      bot.listPublicReplies({ parentAuthor: other.pubkey }).entries,
      [],
    );
    assert.deepEqual(
      bot.listPublicReplies({ since: record.timestamp + 1 }).entries,
      [],
    );
    assert.equal(
      bot.listPublicReplies({
        since: record.timestamp,
        until: record.timestamp,
      }).entries.length,
      1,
    );
    assert.throws(() => bot.getPublicReply("invalid"), TypeError);
    for (const bad of [
      { status: "done" },
      { parentId: "bad" },
      { parentAuthor: "bad" },
      { rootId: "bad" },
      { since: 3, until: 2 },
      { limit: 101 },
      { cursor: "!" },
    ])
      assert.throws(() => bot.listPublicReplies(bad as never), TypeError);
    await bot.close();
    for (const isolated of [open(second), open(signer, "nip4e")]) {
      bot = isolated;
      await bot.start();
      assert.deepEqual(bot.listPublicReplies().entries, []);
      await bot.close();
    }
    bot = open();
    await bot.start();
    assert.equal(bot.getPublicReply(sent.id)?.status, "relay-accepted");
    const db = new DatabaseSync(database);
    try {
      const rows = db.prepare("SELECT payload FROM public_replies").all();
      assert.equal(rows.length, 1);
      assert.ok(!String(rows[0].payload).includes("archived answer"));
      db.prepare("UPDATE public_replies SET parentId=?").run(other.pubkey);
      assert.throws(() => bot.getPublicReply(sent.id), /index/);
    } finally {
      db.close();
    }
  } finally {
    await bot.close();
    await signer.close();
    await second.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy replies with long article addresses recover without resolving the thread", async () => {
  const { PublicInbox } = await import("../src/public-inbox.js");
  const article = await author.sign({
    kind: 30023,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["d", "d".repeat(4026)]],
    content: "article",
  });
  const root = threadStructure(article).root;
  assert.ok(root);
  assert.equal(root.address?.length, 4097);
  const identity = localNip17Identity();
  const pending = await identity.sign(commentReply(article, root, "legacy"));
  // The input parser must still reject oversized thread lookups.
  assert.throws(() => threadStructure(pending), /Malformed thread address/);
  const store = new Store(":memory:", generateSecretKey(), identity.pubkey);
  const published: string[] = [];
  try {
    store.saveMetadata("public-inputs", {
      version: 2,
      outbox: [{ event: pending, relays: urls }],
    });
    const inbox = new PublicInbox(
      identity,
      store,
      graph([], {
        async publish(_relays, event) {
          published.push(event.id);
        },
      }).transport,
      { relays: urls },
      urls,
      async () => {},
      () => {},
    );
    const list = () =>
      store.listPublicReplies(identity.pubkey, { parentId: article.id })
        .entries;
    assert.equal(list()[0].status, "pending");
    await inbox.flush();
    const fresh = await inbox.reply(inbox.target(article), "fresh");
    await inbox.flush();
    assert.deepEqual(published, [pending.id, fresh.id]);
    assert.equal(list().length, 2);
    for (const reply of list()) {
      assert.equal(reply.parentAuthor, article.pubkey);
      assert.equal(reply.rootId, undefined);
      assert.equal(reply.status, "relay-accepted");
    }
  } finally {
    store.close();
  }
});
