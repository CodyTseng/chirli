import { z } from "zod";
import { runLive } from "./runtime.js";

await runLive("commands", "Send /help, /ping or /whoami in a DM.", (bot) => {
  bot.command(
    {
      command: "help",
      title: "help",
      description: "Run /help in a private message.",
      scopes: ["kind:14"],
      args: z.object({
        text: z.string().optional().meta({ label: "Text", nipcdType: "text" }),
      }),
    },
    async (ctx) => {
      await ctx.reply("Commands: /ping, /whoami, /help");
    },
  );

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
      await ctx.reply("pong");
    },
  );

  bot.command(
    {
      command: "whoami",
      title: "whoami",
      description: "Run /whoami in a private message.",
      scopes: ["kind:14"],
      args: z.object({
        text: z.string().optional().meta({ label: "Text", nipcdType: "text" }),
      }),
    },
    async (ctx) => {
      await ctx.reply(`Your authenticated identity: ${ctx.sender}`);
    },
  );

  bot.handle(async (ctx) => {
    await ctx.reply("Send /help for commands.");
  });
});
