import { z } from "zod";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Bot,
  generateSecretKey,
  nsecSigner,
  type Message,
} from "../src/index.js";
import { MemoryRelay } from "../examples/_support.js";
import {
  localNip17Identity,
  rumor,
  standardEnvelope,
  wrap,
} from "../src/protocol.js";

for (const mode of ["nip17", "nip4e"] as const) {
  test(`${mode}: replies use the parent rumor ID through delivery and history`, async () => {
    const relay = new MemoryRelay(),
      relays = ["wss://reply.invalid"];
    const senderSigner = nsecSigner(generateSecretKey()),
      botSigner = nsecSigner(generateSecretKey());
    const senderWire = relay.transport(),
      botWire = relay.transport();
    const sender = new Bot({
      signer: senderSigner,
      mode,
      dm: true,
      dmRelays: relays,
      relays,
      database: ":memory:",
      transport: senderWire,
    });
    const bot = new Bot({
      signer: botSigner,
      mode,
      dm: true,
      dmRelays: relays,
      relays,
      database: ":memory:",
      transport: botWire,
    });
    const received: Message[] = [];
    const parents: (Message | undefined)[] = [];
    sender.handle((ctx) => {
      const message = sender.getMessage(ctx.input.id);
      assert.ok(message);
      received.push(message);
      if (message.replyTo) parents.push(sender.getMessage(message.replyTo));
    });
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
      async (ctx) => {
        await ctx.reply("pong", { replyTo: ctx.input.id });
      },
    );

    try {
      await bot.start();
      await sender.start();

      const original = await sender.send(bot.pubkey, "/ping");
      await bot.idle();
      await sender.idle();
      assert.equal(received[0]?.text, "pong");
      assert.equal(received[0]?.replyTo, original.id);
      assert.deepEqual(
        received[0]?.rumor.tags.find((tag) => tag[0] === "e"),
        ["e", original.id],
      );

      const followUp = await bot.send(sender.pubkey, "Another reply", {
        replyTo: original.id,
      });
      await sender.idle();
      assert.equal(received[1]?.replyTo, original.id);
      assert.deepEqual(
        parents.map((parent) => parent?.text),
        ["/ping", "/ping"],
      );
      assert.equal(sender.getMessage(followUp.id)?.replyTo, original.id);
      assert.equal(bot.getMessage(followUp.id)?.direction, "outgoing");
      assert.equal(
        sender
          .dmHistory(bot.pubkey)
          .messages.find((message) => message.id === followUp.id)?.replyTo,
        original.id,
      );
      assert.equal(
        bot
          .dmHistory(sender.pubkey)
          .messages.find((message) => message.id === followUp.id)?.replyTo,
        original.id,
      );
      assert.equal(
        bot
          .dmHistory(sender.pubkey)
          .messages.find((message) => message.id === original.id)?.replyTo,
        undefined,
      );

      for (const reader of [bot, sender]) {
        const page = reader.listReplies(original.id, { limit: 1 });
        assert.ok(page.nextCursor);
        const next = reader.listReplies(original.id, {
          limit: 1,
          cursor: page.nextCursor,
        });
        assert.deepEqual(
          new Set(
            [...page.entries, ...next.entries].map(({ message }) => message.id),
          ),
          new Set([received[0].id, followUp.id]),
        );
      }
      const wraps = await senderWire.query(relays, { kinds: [1059] });
      assert.ok(wraps.length > 0);
      assert.ok(
        wraps.every((event) => event.tags.every((tag) => tag[0] !== "e")),
      );
      await assert.rejects(
        bot.send(sender.pubkey, "Invalid reply", { replyTo: "not-an-id" }),
        /lowercase hex message ID/,
      );
      assert.equal(
        (await botWire.query(relays, { kinds: [1059] })).length,
        wraps.length,
      );
    } finally {
      await Promise.all([bot.close(), sender.close()]);
      senderWire.close();
      botWire.close();
      await Promise.all([senderSigner.close(), botSigner.close()]);
    }
  });
}

test("recorded live replies resolve by ID on Bot; a handler can explicitly constrain local lookups", async () => {
  const signer = nsecSigner(generateSecretKey());
  const transport = new MemoryRelay().transport();
  const bot = new Bot({
    signer,
    transport,
    dm: true,
    dmRelays: ["wss://reply.invalid"],
    relays: ["wss://reply.invalid"],
    database: ":memory:",
  });
  const peer = localNip17Identity(),
    other = localNip17Identity();
  const parents: (Message | undefined)[] = [];
  bot.handle((ctx) => {
    const replyTo = bot.getMessage(ctx.input.id)?.replyTo;
    if (!replyTo) return;
    const parent = bot.getMessage(replyTo);
    parents.push(
      parent?.conversation === ctx.conversation ? parent : undefined,
    );
  });

  try {
    await bot.start();
    const original = rumor(peer.pubkey, bot.pubkey, "Recorded original");
    const reply = rumor(
      peer.pubkey,
      bot.pubkey,
      "Recorded reply",
      undefined,
      original.id,
    );
    for (const message of [original, reply]) {
      assert.equal(
        await bot.dispatch(
          await wrap(message, peer, bot.pubkey, bot.pubkey, standardEnvelope),
        ),
        "queued",
      );
    }
    await bot.idle();
    const firstPage = bot.dmHistory(peer.pubkey, { limit: 1 });
    assert.equal(firstPage.coverage, "local-only");
    assert.equal(firstPage.complete, false);
    assert.ok(firstPage.nextCursor);
    const secondPage = bot.dmHistory(peer.pubkey, {
      cursor: firstPage.nextCursor,
      limit: 1,
    });
    assert.deepEqual(
      new Set(
        [...firstPage.messages, ...secondPage.messages].map(
          (message) => message.id,
        ),
      ),
      new Set([original.id, reply.id]),
    );
    assert.equal("history" in bot, false);
    assert.equal(bot.getMessage(reply.id)?.source, "live");
    const recordedReply = bot
      .dmHistory(peer.pubkey)
      .messages.find((message) => message.id === reply.id);
    assert.equal(recordedReply?.replyTo, original.id);
    assert.equal(bot.getMessage(original.id)?.text, "Recorded original");
    assert.deepEqual(
      parents.map((parent) => parent?.id),
      [original.id],
    );

    const unrelated = rumor(
      other.pubkey,
      bot.pubkey,
      "Cross-conversation reply",
      undefined,
      original.id,
    );
    await bot.dispatch(
      await wrap(unrelated, other, bot.pubkey, bot.pubkey, standardEnvelope),
    );
    await bot.idle();
    assert.deepEqual(
      parents.map((parent) => parent?.id),
      [original.id, undefined],
    );
    assert.deepEqual(
      bot.listReplies(original.id).entries.map(({ message }) => message.id),
      [reply.id],
    );
    assert.throws(() => bot.listReplies(original.id, { limit: 0 }), TypeError);
    assert.throws(
      () => bot.listReplies(original.id, { cursor: "!" }),
      TypeError,
    );
    assert.deepEqual(bot.listReplies("0".repeat(64)), { entries: [] });
    assert.throws(() => bot.listReplies("invalid"), /parent message ID/);
    assert.throws(
      () => bot.listReplies(undefined as never),
      /parent message ID/,
    );
    assert.equal(bot.getMessage("0".repeat(64)), undefined);
    assert.throws(() => bot.getMessage("invalid"), /Invalid message ID/);
  } finally {
    await bot.close();
    transport.close();
    await signer.close();
  }
});
