import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nsecSigner,
  generateSecretKey,
  type Transport,
  type CommandSyncResult,
} from "../src/index.js";
import { Client } from "../src/client.js";
const urls = ["ws://retry-memory.invalid"];
const wireDefinition = (name: string) => ({
  id: name,
  command: name,
  title: name,
  description: name,
  scopes: ["kind:1", "kind:1111"],
});
test("coalesced result nets completed per-round changes without duplicate or crossed categories", async () => {
  const empty = (): CommandSyncResult => ({
    added: [],
    updated: [],
    removed: [],
  });
  const cases: { rounds: CommandSyncResult[]; expected: CommandSyncResult }[] =
    [
      {
        rounds: [
          { ...empty(), added: ["a", "b"] },
          { ...empty(), updated: ["a", "a"], added: ["b", "c"] },
        ],
        expected: { added: ["a", "b", "c"], updated: [], removed: [] },
      },
      {
        rounds: [
          { ...empty(), added: ["a"] },
          { ...empty(), removed: ["a"] },
        ],
        expected: empty(),
      },
      {
        rounds: [
          { ...empty(), updated: ["a"] },
          { ...empty(), removed: ["a", "a"] },
        ],
        expected: { added: [], updated: [], removed: ["a"] },
      },
      {
        rounds: [
          { ...empty(), removed: ["a"] },
          { ...empty(), added: ["a"] },
        ],
        expected: { added: [], updated: ["a"], removed: [] },
      },
      {
        rounds: [
          { ...empty(), updated: ["a"] },
          { ...empty(), updated: ["a"] },
        ],
        expected: { added: [], updated: ["a"], removed: [] },
      },
    ];
  for (const { rounds, expected } of cases) {
    const wire: Transport = {
      query: async () => [],
      publish: async () => {},
      subscribe: () => ({ ready: Promise.resolve(), close() {} }),
      close() {},
    };
    const client = await Client.create({
      signer: nsecSigner(generateSecretKey()),
      database: ":memory:",
      relays: urls,
      transport: wire,
    });
    let index = 0;
    // Isolate the result contract; real signed catalog/EOSE behavior is covered by command-sync-race.
    Reflect.get(client, "commands").sync = async () => {
      const round = rounds[index++];
      if (index < rounds.length)
        client.registerCommandDefinition({
          ...wireDefinition(`round-${index}`),
          scopes: ["kind:14"],
        });
      return round;
    };
    try {
      assert.deepEqual(await client.syncCommands(), expected);
      assert.equal(index, rounds.length);
    } finally {
      await client.close();
    }
  }
});
