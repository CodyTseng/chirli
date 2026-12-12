import { z } from "zod";
import { localIdentity, localNip17Identity } from "../src/protocol.js";
import { identityFromSigner } from "../src/signers.js";
import { Client } from "./client.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { nsecEncode } from "nostr-tools/nip19";
import {
  nsecSigner,
  bunkerSigner,
  generateSecretKey,
  getPublicKey,
} from "../src/index.js";
import { BotHandlers as Bot } from "../src/bot-handlers.js";
import {
  rumor,
  splitEnvelope,
  standardEnvelope,
  unwrap,
  wrap,
} from "../src/protocol.js";
import { mockBunker } from "./bunker.js";
import { MemoryRelay } from "../examples/_support.js";
const relays = ["ws://memory.invalid"];
async function drain(...clients: Client[]) {
  for (let i = 0; i < 8; i++) {
    for (const c of clients) await c.idle();
    await new Promise<void>((r) => setImmediate(r));
  }
}
for (const mode of ["nip17", "nip4e"] as const)
  for (const signerKind of ["local", "nsec", "bunker"] as const) {
    test(`${mode}/${signerKind}: same Bot handles standard identity recipients and split-key recipients`, async () => {
      const remote = signerKind === "bunker" ? await mockBunker() : undefined;
      const signer = remote
        ? bunkerSigner(remote.uri, {
            clientSecret: generateSecretKey(),
            timeoutMs: 1000,
          })
        : signerKind === "nsec"
          ? nsecSigner(nsecEncode(generateSecretKey()))
          : undefined;
      const identity = signer
          ? await identityFromSigner(signer)
          : localNip17Identity(),
        relay = new MemoryRelay();
      const client = new Client({
          mode,
          identity,
          relays,
          transport: relay.transport(),
          database: ":memory:",
        }),
        standard = localNip17Identity(),
        split = localIdentity(),
        wire = relay.transport();
      const failures: unknown[] = [];
      client.onError((e) => {
        failures.push(e);
      });
      const bot = new Bot(client);
      let calls = 0;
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
          calls++;
          await ctx.reply(`pong ${calls}`);
        },
      );
      try {
        await client.announce();
        for (const peer of [standard, split])
          await wire.publish(
            relays,
            await peer.sign({
              kind: 10050,
              created_at: 10,
              tags: [["relay", relays[0]]],
              content: "",
            }),
          );
        await wire.publish(
          relays,
          await split.sign({
            kind: 10044,
            created_at: 10,
            tags: [["n", getPublicKey(split.encryptionKey)]],
            content: "",
          }),
        );
        await bot.start();
        const standardEvent = await wrap(
          rumor(standard.pubkey, identity.pubkey, "/ping"),
          standard,
          identity.pubkey,
          identity.pubkey,
          standardEnvelope,
        );
        const splitToIdentity = await wrap(
          rumor(split.pubkey, identity.pubkey, "/ping"),
          split,
          identity.pubkey,
          identity.pubkey,
          splitEnvelope,
        );
        for (const event of [standardEvent, splitToIdentity])
          await wire.publish(relays, event);
        await drain(client);
        assert.equal(calls, 2);
        assert.deepEqual(failures, []);
        const replies = await wire.query(relays, {
          kinds: [1059],
          "#p": [standard.pubkey, split.pubkey],
        });
        const standardReply = replies.find(
          (e) => e.tags[0][1] === standard.pubkey,
        );
        assert.ok(standardReply);
        assert.ok(unwrap(standardReply, standard, standardEnvelope));
        const splitReplies = replies.filter(
          (e) => e.tags[0][1] === split.pubkey,
        );
        assert.equal(splitReplies.length, 1);
        for (const reply of splitReplies)
          assert.equal(
            unwrap(reply, split, splitEnvelope)?.encryptionPubkey,
            identity.pubkey,
          );
        if (remote) {
          assert.equal(identity.pubkey, remote.accountPubkey);
          assert.notEqual(identity.pubkey, remote.transportPubkey);
        }
      } finally {
        await bot.client.close();
        bot.dispose();
        wire.close();
        await signer?.close();
        await remote?.close();
      }
    });
  }
