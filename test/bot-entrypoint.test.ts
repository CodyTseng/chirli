import { z } from "zod";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Bot,
  generateSecretKey,
  nsecSigner,
  Nip4eCompatibilityError,
  type Transport,
} from "../src/index.js";
import { MemoryRelay } from "../examples/_support.js";

test("new Bot registers commands before start and publishes discovery before subscribing", async () => {
  const relay = new MemoryRelay();
  const local = nsecSigner(generateSecretKey()),
    peerSigner = nsecSigner(generateSecretKey());
  const wire = relay.transport(),
    peerWire = relay.transport();
  let pubkeyReads = 0;
  const signer = {
    ...local,
    getPublicKey: () => {
      pubkeyReads++;
      return local.getPublicKey();
    },
  };
  const published = new Set<number>();
  const commandScopes = new Map<string, string[][]>();
  let inboxes = 0;
  const transport: Transport = {
    ...wire,
    async publish(relays, event) {
      await wire.publish(relays, event);
      published.add(event.kind);
      if (event.kind === 31992) {
        const name = event.tags.find((tag) => tag[0] === "command")?.[1];
        assert.ok(name);
        commandScopes.set(
          name,
          event.tags.filter((tag) => tag[0] === "s"),
        );
      }
    },
    subscribe(relays, filter, receive) {
      if (filter.kinds?.includes(1059)) {
        inboxes++;
        for (const kind of [10044, 10002, 10050, 10063, 31992])
          assert.ok(published.has(kind), String(kind));
      }
      return wire.subscribe(relays, filter, receive);
    },
  };
  const options = {
    database: ":memory:",
    relays: ["wss://demo.invalid"],
    dm: true,
    dmRelays: ["wss://demo.invalid"],
    recovery: false as const,
  };
  const bot = new Bot({ ...options, signer, transport });
  const peer = new Bot({ ...options, signer: peerSigner, transport: peerWire });
  let replies = 0;
  let authorizationChecks = 0;
  const routedMessages: string[] = [];
  const fallbackMessages: string[] = [];
  peer.handle(({ input }) => {
    if (input.text === "pong") replies++;
  });
  bot.handle(({ input }) => {
    fallbackMessages.push(input.text);
  });
  bot.command(
    {
      command: "ping",
      title: "ping",
      description: "Run /ping in a private message.",
      scopes: ["kind:14"],
      args: z.object({
        text: z.string().optional().meta({ label: "Text", nipcdType: "text" }),
      }),
    },
    async (ctx) => {
      assert.equal(
        routedMessages.at(-1),
        "/ping",
        "middleware runs before command routing",
      );
      await assert.rejects(bot.close(), /inside a message handler/);
      await ctx.reply("pong");
    },
    {
      authorize: (ctx) => {
        authorizationChecks++;
        return ctx.sender === peer.pubkey;
      },
    },
  );
  assert.throws(
    () =>
      bot.command(
        {
          command: "ping",
          title: "ping",
          description: "Run /ping in a private message.",
          scopes: ["kind:14"],
          args: z.object({
            text: z
              .string()
              .optional()
              .meta({ label: "Text", nipcdType: "text" }),
          }),
        },
        () => {},
      ),
    /Duplicate/,
  );
  bot.command(
    {
      command: "denied",
      title: "denied",
      description: "Run /denied in a private message.",
      scopes: ["kind:14"],
      args: z.object({
        text: z.string().optional().meta({ label: "Text", nipcdType: "text" }),
      }),
    },
    () => {
      assert.fail("An unauthorized command must not run");
    },
    { authorize: () => false },
  );
  bot.use(async ({ input }, next) => {
    routedMessages.push(input.text);
    await next();
  });
  const author = await peerSigner.getPublicKey();
  const restricted = {
    command: "restricted",
    title: "Restricted",
    description: "Reply to an allowed author.",
  };
  assert.throws(
    () =>
      bot.command({ ...restricted, scopes: ["kind:14", "kind:7"] }, () => {}),
    /supported kind scopes/,
  );
  assert.throws(
    () =>
      bot.command({ ...restricted, scopes: ["kind:14", "kind:14"] }, () => {}),
    /distinct/,
  );
  bot.command(
    { ...restricted, scopes: ["kind:14", `author:${author}`] },
    () => {},
  );
  bot.command(
    {
      scopes: ["kind:14"],
      command: "help",
      title: "Help",
      description: "Show help.",
    },
    () => {},
  );
  try {
    assert.equal(pubkeyReads, 0);
    assert.equal(inboxes, 0);
    assert.equal(bot.getCommandDefinitions()[0].command, "ping");
    const starting = bot.start();
    assert.equal(bot.start(), starting);
    await starting;
    assert.deepEqual(commandScopes.get("ping"), [["s", "kind:14"]]);
    assert.deepEqual(commandScopes.get("help"), [["s", "kind:14"]]);
    assert.deepEqual(commandScopes.get("restricted"), [
      ["s", "kind:14"],
      ["s", `author:${author}`],
    ]);
    await peer.start();
    assert.equal(pubkeyReads, 1);
    assert.equal(inboxes, 1);
    const ping = await peer.send(bot.pubkey, "/ping");
    assert.equal(ping.status, "relay-accepted");
    await bot.idle();
    await peer.idle();
    assert.equal(replies, 1);
    assert.equal(bot.getMessageState(ping.id), "done");
    assert.equal(authorizationChecks, 1);
    assert.deepEqual(fallbackMessages, []);
    await peer.send(bot.pubkey, "hello");
    await bot.idle();
    const denied = await peer.send(bot.pubkey, "/denied");
    await bot.idle();
    assert.equal(bot.getMessageState(denied.id), "done");
    assert.deepEqual(fallbackMessages, ["hello"]);
    assert.deepEqual(routedMessages, ["/ping", "hello", "/denied"]);
    await bot.stop();
    await bot.start();
    assert.equal(inboxes, 2);
    assert.equal(bot.getCommandDefinitions()[0].command, "ping");
    await bot.close();
    await assert.rejects(bot.start(), /closed/);
    assert.equal(await local.getPublicKey(), bot.pubkey);
  } finally {
    await Promise.all([bot.close(), peer.close()]);
    wire.close();
    peerWire.close();
    await Promise.all([local.close(), peerSigner.close()]);
  }
});

test("closing during signer resolution prevents subscription and releases the Bot", async () => {
  const local = nsecSigner(generateSecretKey());
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const signer = {
    ...local,
    async getPublicKey() {
      await ready;
      return local.getPublicKey();
    },
  };
  const transport: Transport = {
    async query() {
      assert.fail("Startup queried a relay after close");
    },
    async publish() {
      assert.fail("Startup published after close");
    },
    subscribe() {
      return assert.fail("Startup subscribed after close");
    },
    close() {
      assert.fail("Injected transport is application-owned");
    },
  };
  const bot = new Bot({ signer, database: ":memory:", transport });
  try {
    const starting = bot.start();
    const closing = bot.close();
    release();
    await Promise.all([starting, closing]);
    await assert.rejects(bot.start(), /closed/);
  } finally {
    release();
    await bot.close();
    await local.close();
  }
});

test("startup requires explicit confirmation to replace a declared encryption key just once", async () => {
  const signer = nsecSigner(generateSecretKey());
  const transport = new MemoryRelay().transport();
  const options = {
    signer,
    transport,
    database: ":memory:",
    relays: ["wss://demo.invalid"],
    keySync: false as const,
  };
  const standard = new Bot(options);
  const split = new Bot({ ...options, mode: "nip4e" });
  try {
    await standard.start();
    const identityKey = standard.pubkey;
    await standard.close();
    await assert.rejects(split.start(), Nip4eCompatibilityError);
    await assert.rejects(
      split.start({ replaceEncryptionKey: "0".repeat(64) }),
      /replaceEncryptionKey must match/,
    );
    await split.start({ replaceEncryptionKey: identityKey });
    const splitKey = split.encryptionKeys().currentPublicKey;
    assert.notEqual(splitKey, identityKey);
    await split.stop();
    await split.start();
    const [latest] = await transport.query(options.relays, {
      authors: [identityKey],
      kinds: [10044],
    });
    assert.deepEqual(latest.tags, [["n", splitKey]]);
  } finally {
    await Promise.all([standard.close(), split.close()]);
    transport.close();
    await signer.close();
  }
});

test("retrying an interrupted migration resumes its signed declaration and opens the inbox", async () => {
  const signer = nsecSigner(generateSecretKey());
  const wire = new MemoryRelay().transport();
  const relays = ["wss://demo.invalid"];
  const migration = { replaceEncryptionKey: await signer.getPublicKey() };
  const attempts: string[] = [];
  let inboxes = 0;
  const bot = new Bot({
    signer,
    relays,
    database: ":memory:",
    mode: "nip4e",
    keySync: false,
    dm: true,
    dmRelays: relays,
    recovery: false,
    transport: {
      ...wire,
      async publish(urls, event) {
        if (event.kind === 10044) {
          attempts.push(event.id);
          if (attempts.length === 1) throw new Error("Relay unavailable");
        }
        await wire.publish(urls, event);
      },
      subscribe(urls, filter, receive) {
        if (filter.kinds?.includes(1059)) inboxes++;
        return wire.subscribe(urls, filter, receive);
      },
    },
  });
  try {
    await wire.publish(
      relays,
      await signer.signEvent({
        kind: 10044,
        created_at: 1,
        tags: [["n", migration.replaceEncryptionKey]],
        content: "",
      }),
    );
    await assert.rejects(bot.start(migration), /Relay unavailable/);
    assert.equal(inboxes, 0);
    const pending = bot.encryptionKeys().pending;
    assert.ok(pending);
    await bot.start(migration);
    assert.deepEqual(attempts, [pending.eventId, pending.eventId]);
    assert.equal(bot.encryptionKeys().pending, undefined);
    assert.equal(inboxes, 1);
    await bot.stop();
    await assert.rejects(
      bot.start(migration),
      /replaceEncryptionKey must match/,
    );
  } finally {
    await bot.close();
    wire.close();
    await signer.close();
  }
});
