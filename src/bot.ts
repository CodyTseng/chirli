import type {
  ReplyFileOptions,
  SendFileOptions,
  UploadFileOptions,
} from "./blossom.js";
import type { SessionStore } from "./session.js";
import {
  Client,
  copySubscription,
  type EventSubscription,
  rejectRemovedIntakeOptions,
  type ClientOptions,
  type ErrorHandler,
  type SendOptions,
} from "./client.js";
import { BotHandlers, type Middleware } from "./bot-handlers.js";
import type {
  CommandHandler,
  Context,
  MessageHandler,
} from "./bot-handlers.js";
import type { BotCommandDefinition, DiscoverCommandsOptions } from "./nipcd.js";
import type { Event, EventTemplate } from "nostr-tools";
import { hexKey, type Rumor } from "./protocol.js";
import type { ThreadOptions } from "./public-thread.js";
import type {
  Message,
  MessageListOptions,
  PageOptions,
  PublicReplyListOptions,
} from "./store.js";

export type {
  CommandContext,
  CommandHandler,
  Context,
  MessageHandler,
  Middleware,
  Next,
} from "./bot-handlers.js";
export type { Session, SessionStore } from "./session.js";

export type BotOptions<S = Record<string, unknown>> = ClientOptions & {
  sessionStore?: SessionStore<S>;
};

export class Bot<S = Record<string, unknown>> {
  #client?: Client;
  #opening?: Promise<Client>;
  #starting?: Promise<void>;
  #stopping?: Promise<void>;
  #closing?: Promise<void>;
  #generation = 0;
  #handlers: BotHandlers<S>;
  #errorHandlers = new Set<ErrorHandler>();

  #options: ClientOptions;

  constructor(input: BotOptions<S>) {
    rejectRemovedIntakeOptions(input);
    const { sessionStore, ...options } = input;
    this.#options = {
      ...options,
      profile: structuredClone(options.profile),
      subscriptions: structuredClone(options.subscriptions),
      relays: structuredClone(options.relays),
      dmRelays: structuredClone(options.dmRelays),
      readRelays: structuredClone(options.readRelays),
      writeRelays: structuredClone(options.writeRelays),
      discoveryRelays: structuredClone(options.discoveryRelays),
      blossomServers: options.blossomServers?.slice(),
      blossomDownloadOrigins: options.blossomDownloadOrigins?.slice(),
      publicInbox: options.publicInbox
        ? {
            ...options.publicInbox,
            thread: options.publicInbox.thread
              ? { ...options.publicInbox.thread }
              : undefined,
          }
        : undefined,
      storageKey: options.storageKey?.slice(),
    };
    this.#handlers = new BotHandlers(undefined, { sessionStore });
  }

  #ready(): Client {
    if (!this.#client)
      throw new Error("Call and await bot.start() before accessing bot state");
    return this.#client;
  }

  #open(): Promise<Client> {
    if (this.#closing)
      return Promise.reject(new Error("Bot is closed or closing"));
    if (this.#client) return Promise.resolve(this.#client);
    this.#opening ??= Client.create(this.#options)
      .then((client) => {
        try {
          this.#handlers.attach(client);
        } catch (error) {
          return client.close().then(() => {
            throw error;
          });
        }
        client.onError((error, message) => {
          for (const handler of this.#errorHandlers) {
            void Promise.resolve()
              .then(() => handler(error, message))
              .catch(() => {});
          }
        });
        this.#client = client;
        return client;
      })
      .finally(() => {
        this.#opening = undefined;
      });
    return this.#opening;
  }

  get pubkey() {
    return this.#ready().pubkey;
  }
  get mode() {
    return this.#options.mode ?? "nip17";
  }

  use(fn: Middleware<S>) {
    this.#handlers.use(fn);
    return this;
  }
  catch(fn: (error: unknown, ctx: Context<S>) => unknown) {
    this.#handlers.catch(fn);
    return this;
  }
  command<const D extends BotCommandDefinition>(
    command: D,
    fn: CommandHandler<NoInfer<D>, S>,
  ) {
    // Never silently discard a legacy access check in JavaScript.
    if (arguments.length > 2)
      throw new TypeError(
        "Use command(definition, handler). Check access in the handler or middleware.",
      );
    this.#handlers.command(command, fn);
    return this;
  }

  getCommandDefinitions() {
    return this.#handlers.getCommandDefinitions();
  }

  handle(handler: MessageHandler<S>): () => void {
    return this.#handlers.handle(handler);
  }

  onError(handler: ErrorHandler): () => void {
    this.#errorHandlers.add(handler);
    return () => {
      this.#errorHandlers.delete(handler);
    };
  }

  start(): Promise<void> {
    if (this.#closing)
      return Promise.reject(new Error("Bot is closed or closing"));
    if (this.#stopping) return this.#stopping.then(() => this.start());
    const generation = this.#generation;
    this.#starting ??= this.#open()
      .then((client) => {
        if (this.#generation === generation) return client.start(true);
      })
      .finally(() => {
        this.#starting = undefined;
      });
    return this.#starting;
  }

  async stop(): Promise<void> {
    this.#client?.assertOutsideHandler();
    if (this.#closing) return this.#closing;
    this.#stopping ??= this.#shutdown(false).finally(() => {
      this.#stopping = undefined;
    });
    return this.#stopping;
  }

  async close(): Promise<void> {
    this.#client?.assertOutsideHandler();
    if (this.#closing) return this.#closing;
    const task = this.#shutdown(true);
    this.#closing = task;
    void task.catch(() => {
      if (this.#closing === task) this.#closing = undefined;
    });
    return task;
  }

  async #shutdown(close: boolean) {
    this.#generation++;
    const client =
      this.#client ?? (await this.#opening?.catch(() => undefined));
    if (client) {
      if (close) await client.close();
      else await client.stop();
    }
    if (close) this.#handlers.dispose();
  }

  requestStop() {
    this.#generation++;
    this.#ready().requestStop();
  }
  async reply(event: Event | Rumor, text: string, options?: SendOptions) {
    return this.#ready().reply(event, text, options);
  }
  async replyFile(
    event: Event | Rumor,
    data: Uint8Array,
    options?: ReplyFileOptions,
  ) {
    return this.#ready().replyFile(event, data, options);
  }
  async thread(event: Event | Rumor, options?: ThreadOptions) {
    return this.#ready().thread(event, options);
  }
  async publishEvent(
    template: EventTemplate,
    relays?: readonly string[],
  ): Promise<Event> {
    return this.#ready().publishEvent(template, relays);
  }
  send(peer: string, text: string, options?: SendOptions) {
    return this.#ready().send(peer, text, options);
  }
  uploadFile(data: Uint8Array, options?: UploadFileOptions) {
    return this.#ready().uploadFile(data, options);
  }
  sendFile(peer: string, data: Uint8Array, options?: SendFileOptions) {
    return this.#ready().sendFile(peer, data, options);
  }
  dmHistory(peerPubkey: string, options?: { limit?: number; cursor?: string }) {
    return this.#ready().history(peerPubkey, options);
  }
  async react(event: Event | Rumor, reaction?: string) {
    return this.#ready().react(event, reaction);
  }
  getMessage(id: string): Message | undefined {
    return this.#ready().getMessage(id);
  }
  idle() {
    return this.#ready().idle();
  }
  subscribe(entry: EventSubscription): this {
    if (this.#closing) throw new Error("Bot is closed or closing");
    if (this.#starting || this.#opening || this.#stopping)
      throw new Error(
        "Configure subscriptions before starting the bot or after it stops",
      );
    if (this.#client) this.#client.subscribe(entry);
    else
      this.#options.subscriptions = [
        ...(this.#options.subscriptions ?? []),
        copySubscription(entry),
      ];
    return this;
  }

  async dispatch(event: Event) {
    return this.#ready().dispatch(event);
  }
  getMessageState(id: string) {
    return this.#ready().getMessageState(id);
  }
  listConversations(options?: PageOptions) {
    return this.#ready().listConversations(options);
  }
  getConversation(peer: string) {
    return this.#ready().getConversation(peer);
  }
  listPublicReplies(options?: PublicReplyListOptions) {
    return this.#ready().listPublicReplies(options);
  }
  getPublicReply(id: string) {
    return this.#ready().getPublicReply(id);
  }
  listMessages(options?: MessageListOptions) {
    return this.#ready().listMessages(options);
  }
  listReplies(parentId: string, options: PageOptions = {}) {
    if (!hexKey(parentId)) throw new TypeError("Invalid parent message ID");
    const { limit, cursor } = options;
    return this.#ready().listMessages({ limit, cursor }, parentId);
  }
  async getSession(peer: string): Promise<Partial<S> | undefined> {
    return structuredClone(
      await this.#handlers.sessionStore(this.#ready()).get(peer),
    );
  }

  async setSession(peer: string, value: Partial<S>): Promise<void> {
    await this.#handlers
      .sessionStore(this.#ready())
      .set(peer, structuredClone(value));
  }
  syncHistory() {
    return this.#ready().syncHistory();
  }
  discoverCommands(options: DiscoverCommandsOptions) {
    return this.#ready().discoverCommands(options);
  }
  flushAnnouncements() {
    return this.#ready().flushAnnouncements();
  }
  flushOutbox() {
    return this.#ready().flushOutbox();
  }
  refreshPeer(peer: string) {
    return this.#ready().refreshPeer(peer);
  }
}
