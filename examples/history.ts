import assert from "node:assert/strict";
import { createDemo } from "./_support.js";

// A direct message handler with explicitly selected history.
const demo = createDemo();
demo.service.handle(async (ctx) => {
  const { input } = ctx;
  if (input.text !== "recap") {
    await ctx.reply(`Stored: ${input.text}`);
    return;
  }
  const first = demo.service.dmHistory(ctx.sender, { limit: 2 });
  assert.equal(first.coverage, "local-only");
  assert.equal(first.complete, false);
  assert.ok(first.nextCursor);
  const older = demo.service.dmHistory(ctx.sender, {
    limit: 2,
    cursor: first.nextCursor,
  });
  // Select the application's context explicitly, excluding the current request and self replies.
  const previous = [...first.messages, ...older.messages]
    .filter((item) => item.direction === "incoming" && item.id !== input.id)
    .map((item) => item.text);
  assert.ok(previous.includes("Remember apples"));
  await ctx.reply(`Local context: ${previous.join(", ")}`);
});
try {
  await demo.start();
  const stored = await demo.request("Remember apples");
  assert.equal(stored, "Stored: Remember apples");
  console.log(stored);
  // A dashboard can inspect a retained DM and expand its direct replies.
  const recent = demo.service.listConversations({ limit: 10 });
  const detail = demo.service.getConversation(recent.entries[0].conversation);
  assert.equal(detail?.messageCount, 2);
  const inbox = demo.service.listMessages({
    conversation: detail.conversation,
    direction: "incoming",
    order: "newest",
  });
  assert.equal(inbox.entries.length, 1);
  const request = inbox.entries[0].message;
  const replies = demo.service.listReplies(request.id);
  assert.equal(replies.entries[0].message.text, stored);
  assert.equal(replies.entries[0].message.localReplyTo, request.id);
  const recap = await demo.request("recap");
  assert.equal(recap, "Local context: Remember apples");
  console.log(recap);
  console.log("History: local-only; complete=false; paged with nextCursor");
} finally {
  await demo.close();
}
