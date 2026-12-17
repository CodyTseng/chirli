import assert from "node:assert/strict";
import { createDemo } from "./_support.js";

const demo = createDemo<{ items: string[] }>();
const bot = demo.service;

bot.command({ command: "list", scopes: ["kind:14"] }, async (ctx) => {
  const items = (await ctx.session.getItem("items")) ?? [];
  await ctx.reply(items.join(", ") || "Your list is empty.");
});

bot.command({ command: "clear", scopes: ["kind:14"] }, async (ctx) => {
  ctx.session.removeItem("items");
  await ctx.reply("List cleared.");
});

bot.handle(async (ctx) => {
  if (ctx.input.kind !== 14) return;
  const item = ctx.input.text.trim();
  if (!item || item.startsWith("/") || item.length > 80) {
    await ctx.reply("Send a short item, /list or /clear.");
    return;
  }
  const items = (await ctx.session.getItem("items")) ?? [];
  if (items.length >= 10) {
    await ctx.reply("List full. Use /clear to start over.");
    return;
  }
  ctx.session.setItem("items", [...items, item]);
  await ctx.reply(`Added ${item}.`);
});

try {
  await demo.start();
  for (const [message, expected] of [
    ["milk", "Added milk."],
    ["bread", "Added bread."],
    ["/list", "milk, bread"],
    ["/unknown", "Send a short item, /list or /clear."],
    ["/clear", "List cleared."],
    ["/list", "Your list is empty."],
  ]) {
    const reply = await demo.request(message);
    assert.equal(reply, expected);
    console.log(`${message} -> ${reply}`);
  }
} finally {
  await demo.close();
}
