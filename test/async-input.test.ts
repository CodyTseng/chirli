import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { getEventHash, getPublicKey, type Event } from "nostr-tools";
import { npubEncode } from "nostr-tools/nip19";
import {
  Bot,
  nsecSigner,
  generateSecretKey,
  type Input,
  type Rumor,
} from "../src/index.js";
import {
  localNip17Identity,
  localIdentity,
  splitEnvelope,
  unwrap,
  rumor,
  wrap,
  standardEnvelope,
} from "../src/protocol.js";
import { commentReply, threadStructure } from "../src/public-thread.js";
import { MemoryRelay } from "../examples/_support.js";
const urls = ["ws://async-memory.invalid"];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

test("delayed DM replies and anchored threads match context before and after same-account database reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chirli-delayed-dm-")),
    database = join(directory, "test.sqlite"),
    storageKey = generateSecretKey(),
    secret = generateSecretKey(),
    peerSecret = generateSecretKey(),
    peer = localNip17Identity(peerSecret),
    network = new MemoryRelay();
  const make = () =>
    new Bot({
      signer: nsecSigner(secret),
      storageKey,
      database,
      dm: true,
      dmRelays: urls,
      relays: urls,
      transport: network.transport(),
    });
  let bot = make();
  const user = new Bot({
      signer: nsecSigner(peerSecret),
      database: ":memory:",
      dm: true,
      dmRelays: urls,
      relays: urls,
      transport: network.transport(),
    }),
    saved = new Map<string, Event | Rumor>(),
    received: Input[] = [];
  let contextThread: unknown;
  const register = () =>
    bot.handle(async (ctx) => {
      saved.set(ctx.input.id, copy(ctx.input.event));
      if (ctx.input.text === "trigger") {
        contextThread = await ctx.thread({ limit: 2 });
        await ctx.reply("from context", { replyTo: ctx.input.id });
      }
    });
  register();
  user.handle((ctx) => {
    received.push(ctx.input);
  });
  try {
    await user.start();
    await bot.start();
    const now = Date.now();
    const events = [
      rumor(peer.pubkey, bot.pubkey, "first", now),
      rumor(peer.pubkey, bot.pubkey, "second", now + 1),
      rumor(peer.pubkey, bot.pubkey, "trigger", now + 2),
      rumor(peer.pubkey, bot.pubkey, "later", now + 3),
    ];
    while (Date.now() <= now + 3)
      await new Promise((resolve) => setTimeout(resolve, 1));
    for (const event of events) {
      await bot.dispatch(
        await wrap(event, peer, bot.pubkey, bot.pubkey, standardEnvelope),
      );
      await bot.idle();
    }
    await user.idle();
    const target = saved.get(events[2].id);
    assert.ok(target);
    assert.deepEqual(
      (contextThread as { entries: Input[] }).entries.map(
        (input) => input.text,
      ),
      ["first", "second"],
    );
    assert.deepEqual(await bot.thread(target, { limit: 2 }), contextThread);
    const result = await bot.reply(target, "after handler", {
      replyTo: target.id,
    });
    assert.equal(result.status, "relay-accepted");
    await user.idle();
    const afterHandler = received.at(-1);
    assert.ok(afterHandler);
    assert.equal(afterHandler.text, "after handler");
    assert.equal(afterHandler.event.kind, 14);
    assert.equal(
      afterHandler.event.tags.find((tag) => tag[0] === "e")?.[1],
      target.id,
    );
    const implicit = await bot.reply(target, "without wire reference");
    await user.idle();
    assert.equal(user.getMessage(implicit.id)?.localReplyTo, undefined);
    assert.equal(user.getMessage(implicit.id)?.replyTo, undefined);
    assert.equal(
      received.at(-1)?.event.tags.some((tag) => tag[0] === "e"),
      false,
    );
    await bot.close();
    bot = make();
    register();
    await bot.start();
    assert.deepEqual(
      await bot.thread(copy(target), { limit: 2 }),
      contextThread,
    );
    await bot.reply(copy(target), "after restart", { replyTo: target.id });
    await user.idle();
    const conversations = bot.listConversations();
    assert.equal(conversations.entries.length, 1);
    const summary = bot.getConversation(peer.pubkey);
    assert.ok(summary);
    assert.equal(summary.messageCount, 8);
    assert.deepEqual(Object.keys(summary).sort(), [
      "conversation",
      "lastMessage",
      "messageCount",
    ]);
    assert.equal(
      summary.lastMessage.id,
      conversations.entries[0].lastMessage.id,
    );
    const query = {
      conversation: summary.conversation,
      order: "newest",
    } as const;
    const page = bot.listMessages({ ...query, limit: 2 });
    assert.equal(page.entries.length, 2);
    assert.equal(page.entries[0].message.id, summary.lastMessage.id);
    assert.ok(page.nextCursor);
    assert.equal(
      bot.listMessages({ ...query, cursor: page.nextCursor }).entries.length,
      6,
    );
    assert.equal(bot.getConversation("0".repeat(64)), undefined);
    assert.throws(() => bot.getConversation("bad"), TypeError);
    const replies = bot.listReplies(target.id);
    assert.deepEqual(
      new Set(replies.entries.map(({ message }) => message.text)),
      new Set([
        "from context",
        "after handler",
        "without wire reference",
        "after restart",
      ]),
    );
    assert.equal(bot.getMessage(implicit.id)?.localReplyTo, target.id);
    assert.equal(bot.getMessage(implicit.id)?.replyTo, undefined);
    const afterRestart = received.at(-1);
    assert.ok(afterRestart);
    assert.equal(afterRestart.text, "after restart");
    assert.equal(afterRestart.event.pubkey, bot.pubkey);
    assert.equal(
      bot
        .dmHistory(peer.pubkey)
        .messages.find((message) => message.text === "after restart")
        ?.conversation,
      peer.pubkey,
    );
    await assert.rejects(bot.thread(target, { limit: 0 }), /limit/);
    await assert.rejects(
      bot.reply(target, "bad", { replyTo: "bad" }),
      /reply|ID/i,
    );
  } finally {
    await bot.close();
    await user.close();
    await rm(directory, { recursive: true, force: true });
  }
});

for (const kind of [1, 1111])
  test(`kind ${kind}: serialized original public event works after completion and reopen without claiming source provenance`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "chirli-delayed-public-")),
      database = join(directory, "test.sqlite"),
      secret = generateSecretKey(),
      author = localNip17Identity(),
      network = new MemoryRelay(),
      source = "ws://source.invalid",
      write = "ws://write.invalid",
      published: { event: Event; relays: string[] }[] = [];
    const transport = () => {
      const wire = network.transport();
      return {
        ...wire,
        publish: async (relays: string[], event: Event) => {
          published.push({ event: copy(event), relays: [...relays] });
          await wire.publish(relays, event);
        },
      };
    };
    const make = () =>
      new Bot({
        signer: nsecSigner(secret),
        database,
        dm: true,
        dmRelays: urls,
        subscriptions: [{ relays: [source], filters: [{ kinds: [1, 1111] }] }],
        relays: urls,
        writeRelays: [write],
        readRelays: [source],
        transport: transport(),
      });
    let bot = make(),
      saved: Event | Rumor | undefined,
      contextThread: unknown;
    const register = () =>
      bot.command(
        { command: "ping", scopes: ["kind:1", "kind:1111"] },
        async (ctx) => {
          saved = copy(ctx.input.event);
          contextThread = await ctx.thread({ limit: 10 });
          await ctx.reply("context reply");
        },
      );
    register();
    try {
      await bot.start();
      const root = await author.sign({
        kind: 1,
        created_at: 1,
        tags: [],
        content: "root",
      });
      await network.transport().publish([source], root);
      const content = `/ping@nostr:${npubEncode(bot.pubkey)}`;
      const template =
        kind === 1
          ? {
              kind: 1,
              created_at: 2,
              tags: [["e", root.id, "", "root"]],
              content,
            }
          : commentReply(
              root,
              { id: root.id, kind: "1", author: root.pubkey },
              content,
            );
      template.tags.push(["p", bot.pubkey]);
      const target = await author.sign(template);
      await network.transport().publish([source], target);
      await bot.idle();
      const anchor = saved;
      assert.ok(anchor);
      const immediate = published.at(-1);
      assert.ok(immediate);
      assert.deepEqual(await bot.thread(anchor, { limit: 10 }), contextThread);
      assert.deepEqual(
        new Set(immediate.relays.map((url) => new URL(url).origin)),
        new Set([source, write]),
      );
      const result = await bot.reply(anchor, "after handler", {});
      assert.equal(result.status, "relay-accepted");
      const afterHandler = published.at(-1);
      assert.ok(afterHandler);
      assert.equal(afterHandler.event.kind, 1111);
      assert.deepEqual(afterHandler.relays, [write]);
      assert.equal(threadStructure(afterHandler.event).parent?.id, target.id);
      await bot.close();
      bot = make();
      register();
      await bot.start();
      const before = published.length;
      assert.equal(await bot.dispatch(target), "duplicate");
      assert.deepEqual(
        await bot.thread(copy(anchor), { limit: 10 }),
        contextThread,
      );
      await bot.reply(copy(anchor), "after restart");
      assert.equal(published.length, before + 1);
      const afterRestart = published.at(-1);
      assert.ok(afterRestart);
      assert.equal(threadStructure(afterRestart.event).root?.id, root.id);
      assert.deepEqual(afterRestart.relays, [write]);
      await assert.rejects(
        bot.reply(anchor, "invalid", { replyTo: target.id }),
        /DM send options/,
      );
      await assert.rejects(bot.thread(anchor, { limit: 101 }), /limit/);
      // An unseen signed event cannot invent source provenance through its relay hint.
      const unseen = await author.sign({
        kind: 1,
        created_at: 4,
        content: "unseen",
        tags: [
          ["p", bot.pubkey, "wss://untrusted.invalid"],
          ["relay", "wss://untrusted.invalid"],
        ],
      });
      await bot.reply(unseen, "explicit application reply");
      const explicit = published.at(-1);
      assert.ok(explicit);
      assert.deepEqual(explicit.relays, [write]);
      const filter = {
        rootId: root.id,
        parentId: target.id,
        parentAuthor: author.pubkey,
        status: "relay-accepted" as const,
        limit: 2,
      };
      const first = bot.listPublicReplies(filter);
      assert.ok(first.nextCursor);
      const next = bot.listPublicReplies({
        ...filter,
        cursor: first.nextCursor,
      });
      assert.equal(next.nextCursor, undefined);
      assert.deepEqual(
        new Set([...first.entries, ...next.entries].map((r) => r.id)),
        new Set([
          immediate.event.id,
          afterHandler.event.id,
          afterRestart.event.id,
        ]),
      );
      assert.equal(bot.getPublicReply(explicit.event.id)?.parentId, unseen.id);
      assert.equal(
        bot.listPublicReplies({ parentId: root.id }).entries.length,
        0,
      );
      assert.equal(bot.listPublicReplies().entries.length, 4);
    } finally {
      await bot.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

test("unsigned/altered DM input, wrong accounts, IDs, wrappers and invalid public signatures are rejected before effects", async () => {
  const network = new MemoryRelay(),
    peer = localNip17Identity(),
    make = () =>
      new Bot({
        signer: nsecSigner(generateSecretKey()),
        database: ":memory:",
        dm: true,
        dmRelays: urls,
        subscriptions: [{ relays: urls, filters: [{ kinds: [1, 1111] }] }],
        relays: urls,
        readRelays: urls,
        transport: network.transport(),
      }),
    bot = make(),
    wrong = make();
  let saved: Event | Rumor | undefined;
  bot.handle((ctx) => {
    saved = copy(ctx.input.event);
  });
  try {
    await bot.start();
    await wrong.start();
    const original = rumor(peer.pubkey, bot.pubkey, "private"),
      outer = await wrap(
        original,
        peer,
        bot.pubkey,
        bot.pubkey,
        standardEnvelope,
      );
    await bot.dispatch(outer);
    await bot.idle();
    const anchor = saved;
    assert.ok(anchor);
    const changed = copy(anchor);
    changed.content = "altered";
    const rehashed = { ...changed, id: getEventHash(changed) };
    const recipient = copy(anchor);
    recipient.tags = [["p", wrong.pubkey]];
    const recipientHash = { ...recipient, id: getEventHash(recipient) };
    for (const event of [
      anchor.id,
      outer,
      changed,
      rehashed,
      recipient,
      recipientHash,
      { ...anchor, sig: "0".repeat(128) },
      rumor(peer.pubkey, bot.pubkey, "never received"),
    ]) {
      await assert.rejects(bot.reply(event as never, "must not send"));
      await assert.rejects(bot.thread(event as never));
    }
    await assert.rejects(
      wrong.reply(anchor, "wrong account"),
      /authenticated incoming/,
    );
    await assert.rejects(wrong.thread(anchor), /authenticated incoming/);
    const signed = await peer.sign({
      kind: 1,
      created_at: 1,
      tags: [],
      content: "public",
    });
    for (const event of [
      { ...signed, content: "changed" },
      { ...signed, sig: "0".repeat(128) },
    ]) {
      await assert.rejects(bot.reply(event, "must not send"), /valid signed/);
      await assert.rejects(bot.thread(event), /valid signed/);
    }
    assert.equal(
      bot
        .dmHistory(peer.pubkey)
        .messages.filter((message) => message.direction === "outgoing").length,
      0,
    );
    assert.equal(wrong.dmHistory(peer.pubkey).messages.length, 0);
  } finally {
    await bot.close();
    await wrong.close();
  }
});

test("context and delayed methods capture safe snapshots before caller mutation", async () => {
  const network = new MemoryRelay(),
    wire = network.transport(),
    author = localNip17Identity(),
    published: Event[] = [];
  const bot = new Bot({
    signer: nsecSigner(generateSecretKey()),
    database: ":memory:",
    dm: true,
    dmRelays: urls,
    subscriptions: [{ relays: urls, filters: [{ kinds: [1, 1111] }] }],
    relays: urls,
    readRelays: urls,
    transport: {
      ...wire,
      publish: async (relays, event) => {
        published.push(event);
        await wire.publish(relays, event);
      },
    },
  });
  let saved: Event | Rumor | undefined;
  bot.command({ command: "ping", scopes: ["kind:1"] }, async (ctx) => {
    saved = copy(ctx.input.event);
    ctx.input.event.content = "mutated";
    await ctx.reply("safe context");
  });
  try {
    await bot.start();
    const event = await author.sign({
      kind: 1,
      created_at: 1,
      tags: [["p", bot.pubkey]],
      content: "/ping",
    });
    await bot.dispatch(event);
    await bot.idle();
    assert.equal(published.filter((event) => event.kind === 1111).length, 1);
    const anchor = saved;
    assert.ok(anchor);
    const request = copy(anchor);
    const task = bot.reply(request, "safe delayed");
    request.content = "changed after call";
    request.tags.length = 0;
    await task;
    const delayed = published.at(-1);
    assert.ok(delayed);
    assert.equal(threadStructure(delayed).parent?.id, event.id);
    await assert.rejects(
      bot.reply(request, "mutated before call"),
      /valid signed/,
    );
  } finally {
    await bot.close();
  }
});

test("immediate and delayed replies use each seal independently of peer declarations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chirli-seal-"));
  const signer = nsecSigner(generateSecretKey());
  const secret = generateSecretKey();
  const standard = localNip17Identity(secret),
    split = localIdentity(secret),
    other = localIdentity(secret);
  const wire = new MemoryRelay().transport();
  const queries: number[][] = [];
  const sent: Event[] = [];
  const open = () =>
    new Bot({
      signer,
      database: join(dir, "db.sqlite"),
      dm: true,
      dmRelays: urls,
      relays: urls,
      transport: {
        ...wire,
        async query(relays, filter) {
          if (filter.authors?.includes(standard.pubkey))
            queries.push(filter.kinds ?? []);
          return wire.query(relays, filter);
        },
        async publish(relays, event) {
          if (event.kind === 1059 && event.tags[0][1] === standard.pubkey)
            sent.push(event);
          await wire.publish(relays, event);
        },
      },
    });
  let bot = open();
  try {
    await wire.publish(
      urls,
      await other.sign({
        kind: 10044,
        created_at: Math.floor(Date.now() / 1000) + 100,
        tags: [["n", getPublicKey(other.encryptionKey)]],
        content: "",
      }),
    );
    bot.handle(async (ctx) => {
      await ctx.reply("immediate");
    });
    await bot.start();
    const first = rumor(split.pubkey, bot.pubkey, "split");
    await bot.dispatch(
      await wrap(first, split, bot.pubkey, bot.pubkey, splitEnvelope),
    );
    await bot.idle();
    assert.equal(
      unwrap(sent[0], split, splitEnvelope)?.rumor.content,
      "immediate",
    );
    assert.deepEqual(queries, [[10002], [10050]]);
    // An inbox-only lookup cannot satisfy subsequent proactive key discovery.
    await bot.send(standard.pubkey, "proactive");
    assert.equal(
      unwrap(sent[1], other, splitEnvelope)?.rumor.content,
      "proactive",
    );
    assert.deepEqual(queries.splice(2), [[10002], [10044, 10050]]);
    queries.length = 0;
    const second = rumor(standard.pubkey, bot.pubkey, "no n");
    await bot.dispatch(
      await wrap(second, standard, bot.pubkey, bot.pubkey, {
        ...standardEnvelope,
        tags: () => [["client", "test"]],
      }),
    );
    await bot.idle();
    assert.equal(
      unwrap(sent[2], standard, standardEnvelope)?.rumor.content,
      "immediate",
    );
    assert.equal(queries.length, 0);
    await bot.close();
    bot = open();
    await bot.start();
    await bot.reply(copy(first), "delayed split");
    await bot.reply(copy(second), "delayed standard");
    assert.equal(
      unwrap(sent[3], split, splitEnvelope)?.rumor.content,
      "delayed split",
    );
    assert.equal(
      unwrap(sent[4], standard, standardEnvelope)?.rumor.content,
      "delayed standard",
    );
    assert.deepEqual(queries, [[10002], [10050]]);
  } finally {
    await bot.close();
    await signer.close();
    wire.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("cold replies share an inbox lookup without waiting for a peer key refresh", async () => {
  const wire = new MemoryRelay().transport();
  const signer = nsecSigner(generateSecretKey());
  const peer = localIdentity();
  const inbox = "ws://peer-inbox.invalid";
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queries: number[][] = [];
  const replies: string[] = [];
  const bot = new Bot({
    signer,
    database: ":memory:",
    dm: true,
    dmRelays: urls,
    relays: urls,
    transport: {
      ...wire,
      async query(relays, filter) {
        if (filter.authors?.includes(peer.pubkey)) {
          queries.push(filter.kinds ?? []);
          if (filter.kinds?.includes(10044)) await gate;
        }
        return wire.query(relays, filter);
      },
      async publish(relays, event) {
        if (event.kind === 1059 && event.tags[0][1] === peer.pubkey) {
          assert.deepEqual(relays, [inbox]);
          const decoded = unwrap(event, peer, splitEnvelope);
          assert.ok(decoded);
          replies.push(decoded.rumor.content);
        }
        await wire.publish(relays, event);
      },
    },
  });
  try {
    await wire.publish(
      urls,
      await peer.sign({
        kind: 10050,
        created_at: 10,
        tags: [["relay", inbox]],
        content: "",
      }),
    );
    await bot.start();
    const message = rumor(peer.pubkey, bot.pubkey, "ping");
    await bot.dispatch(
      await wrap(message, peer, bot.pubkey, bot.pubkey, splitEnvelope),
    );
    await bot.idle();
    const work: Promise<unknown>[] = [bot.refreshPeer(peer.pubkey)];
    try {
      // Only the full lookup is suspended. All other I/O is in memory.
      await setImmediate();
      assert.deepEqual(queries, [[10002], [10044, 10050]]);
      work.push(bot.reply(message, "one"), bot.reply(message, "two"));
      await setImmediate();
      assert.deepEqual(queries.slice(2), [[10002], [10050]]);
      assert.deepEqual(replies.sort(), ["one", "two"]);
    } finally {
      release();
      await Promise.all(work);
    }
  } finally {
    await bot.close();
    await signer.close();
    wire.close();
  }
});
