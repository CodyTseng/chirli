import type { UploadFileResult } from "./blossom.js";
import type { Event, EventTemplate } from "nostr-tools";
import { hexKey, signChecked, type Identity } from "./protocol.js";
import {
  commandRelayURL,
  parseCommandHead,
  matchesCommandScopes,
  type CommandDefinition,
} from "./nipcd.js";
import { InboxSubscription, type ReconnectOptions } from "./inbox.js";
import { relayUnion } from "./relay-roles.js";
import {
  PublicThreads,
  publicEvent,
  threadStructure,
  referenceKey,
  commentReply,
  type PublicThreadOptions,
  type ThreadOptions,
} from "./public-thread.js";
import type { Store } from "./store.js";
import {
  localReadBoundary,
  publishDiscoveredRelays,
  type Transport,
} from "./relay.js";
import type { MessagingMetadata } from "./messaging-metadata.js";
export interface PublicInboxOptions {
  thread?: PublicThreadOptions;
}
export interface PublicInput {
  event: Event;
  relay: string;
  conversation: string;
}
type Outbox = { event: Event; relays: string[]; recipientRelays?: string[] }[];
type Journal = { version: 2; outbox: Outbox };

/** Public subscriptions on read relays, isolated from private message handling. */
export class PublicInbox {
  private state: Journal;
  private subscriptions?: InboxSubscription;
  private running = false;
  private broadSubscription?: boolean;
  private initialReady = false;
  private starting?: Promise<void>;
  private generation = 0;
  private queues = new Map<string, Promise<void>>();
  private flushing?: Promise<void>;
  private relays: string[];
  readonly threads: PublicThreads;
  constructor(
    private identity: Identity,
    private store: Store,
    private transport: Transport,
    options: PublicInboxOptions & { relays: readonly string[] },
    private writes: string[],
    private reconnect: false | ReconnectOptions | undefined,
    private definitions: () => CommandDefinition[],
    private process: (input: PublicInput) => Promise<void>,
    private report: (error: unknown) => void,
    private metadata?: Pick<
      MessagingMetadata,
      "configuredRelays" | "recipientReadRelays"
    >,
  ) {
    if (!Array.isArray(options.relays) || !options.relays.length)
      throw new TypeError("A public inbox requires nonempty readRelays");
    this.relays = [...new Set(options.relays.map(commandRelayURL))];
    this.threads = new PublicThreads(transport, this.relays, options.thread);
    const existing = store.metadata<Journal>("public-inputs");
    if (
      existing &&
      (existing.version !== 2 || !Array.isArray(existing.outbox))
    ) {
      throw new Error("Unsupported public input journal; use a fresh database");
    }
    this.state = existing ?? { version: 2, outbox: [] };
  }
  private save() {
    this.store.saveMetadata("public-inputs", this.state);
  }
  private conversation(event: Event) {
    const structure = threadStructure(event);
    return `public:${structure.root ? referenceKey(structure.root) : `e:${event.id}`}`;
  }
  private accepted(event: Event, relay: string) {
    if (
      ![1, 1111].includes(event.kind) ||
      event.pubkey === this.identity.pubkey ||
      !this.relays.includes(commandRelayURL(relay))
    )
      return false;
    try {
      threadStructure(event);
    } catch {
      return false;
    }
    const executor = this.identity.pubkey;
    if (
      event.tags.some(([name, target]) => name === "p" && target === executor)
    )
      return true;
    return this.definitions().some((definition) => {
      const result = parseCommandHead(
        event.content,
        definition.command,
        executor,
      );
      return (
        result.status === "matched" &&
        result.qualifier === executor &&
        matchesCommandScopes(definition.scopes ?? [], event, { relay })
      );
    });
  }
  start(commandKinds: number[]): Promise<void> {
    // Qualified commands can target the bot without a p tag.
    const broad = commandKinds.length > 0;
    // initialReady gates inbox initialization only. A failed REQ still needs retry even
    // on an OPEN socket; an active REQ does not become disconnected while awaiting EOSE.
    const reusable =
      this.initialReady &&
      (this.reconnect !== false || this.subscriptions?.hasUsableSubscription());
    if (
      this.running &&
      broad === this.broadSubscription &&
      (reusable || this.starting)
    )
      return this.starting ?? Promise.resolve();
    this.subscriptions?.close();
    this.subscriptions = undefined;
    this.running = true;
    this.broadSubscription = broad;
    this.initialReady = false;
    const generation = ++this.generation;
    const current = () =>
      this.running &&
      this.generation === generation &&
      this.subscriptions === subscription;
    const initialize = async () => {
      if (!current()) return;
      this.initialReady = true;
      await this.flush();
    };
    const subscription = new InboxSubscription({
      transport: this.transport,
      store: this.store,
      relays: this.relays,
      filter: {
        kinds: [1, 1111],
        ...(broad ? {} : { "#p": [this.identity.pubkey] }),
        limit: 500,
      },
      recovery: false,
      localReadWindow: true,
      reconnect: this.reconnect,
      receive: async (event, source, relay) => {
        this.receive(event, source, relay);
      },
      error: this.report,
      reconnected: initialize,
    });
    this.subscriptions = subscription;
    const task = (async () => {
      try {
        await subscription.ready;
      } catch (error) {
        if (current()) {
          this.initialReady = false;
          if (this.reconnect === false) {
            this.subscriptions = undefined;
            this.running = false;
            subscription.close();
          }
          // Otherwise retain managed automatic retries. A same-filter start after rejection
          // can replace this unready owner, unless it has already recovered.
        }
        throw error;
      }
      await initialize();
    })().finally(() => {
      if (this.starting === task) this.starting = undefined;
    });
    this.starting = task;
    return task;
  }
  receive(input: Event, source: "live" | "history", relay?: string): boolean {
    if (!this.running || !relay) return false;
    const boundary = localReadBoundary(input),
      event = publicEvent(input);
    if (!event || !this.accepted(event, relay)) return false;
    if (
      source === "history" &&
      boundary !== undefined &&
      event.created_at > boundary
    )
      source = "live";
    if (!this.store.claimInput(event.id)) return false;
    if (source === "live")
      this.enqueue({ event, relay, conversation: this.conversation(event) });
    return true;
  }
  private enqueue(input: PublicInput) {
    const { event, relay, conversation } = input;
    const task = (this.queues.get(conversation) ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (this.accepted(event, relay)) await this.process(input);
      })
      .catch((error) => this.report(error))
      .finally(() => {
        if (this.queues.get(conversation) === task)
          this.queues.delete(conversation);
      });
    this.queues.set(conversation, task);
  }
  /** A delayed signed event is sufficient but does not carry verified relay provenance. */
  target(input: Event): PublicInput {
    const event = publicEvent(input);
    if (!event || ![1, 1111].includes(event.kind))
      throw new TypeError("Expected a valid signed kind 1/1111 event");
    threadStructure(event);
    return { event, relay: "", conversation: this.conversation(event) };
  }
  async reply(input: PublicInput, text: string) {
    if (typeof text !== "string" || !text.length)
      throw new TypeError("Nonempty reply text required");
    const root = await this.threads.rootForReply(input.event);
    return this.publishOutput(
      input,
      commentReply(input.event, root, text, input.relay),
    );
  }
  async replyFile(input: PublicInput, upload: () => Promise<UploadFileResult>) {
    const root = await this.threads.rootForReply(input.event);
    // Validate the reply structure before exposing any bytes to an upload endpoint.
    const template = commentReply(input.event, root, "attachment", input.relay);
    const { url, mimeType, sha256, size } = await upload();
    template.content = url;
    template.created_at = Math.floor(Date.now() / 1000);
    template.tags.push([
      "imeta",
      `url ${url}`,
      `m ${mimeType}`,
      `x ${sha256}`,
      `size ${size}`,
    ]);
    return this.publishOutput(input, template);
  }
  async react(input: PublicInput, reaction = "+") {
    if (typeof reaction !== "string" || !reaction.trim())
      throw new TypeError("Nonempty reaction required");
    const target = input.event,
      hint = this.sourceRelay(input);
    const tags = [
      ["e", target.id, hint, target.pubkey],
      ["p", target.pubkey],
    ];
    if (target.kind !== 1) tags.push(["k", String(target.kind)]);
    return this.publishOutput(input, {
      kind: 7,
      content: reaction,
      tags,
      created_at: Math.floor(Date.now() / 1000),
    });
  }
  private sourceRelay(input: PublicInput) {
    if (!input.relay) return "";
    const relay = commandRelayURL(input.relay);
    return this.relays.includes(relay) ? relay : "";
  }
  private async publishOutput(input: PublicInput, template: EventTemplate) {
    const event = await signChecked(this.identity, template);
    const source = this.sourceRelay(input);
    const relays = relayUnion(this.writes, source ? [source] : []);
    const recipients =
      event.kind === 1111
        ? [
            ...new Set(
              event.tags
                .filter(
                  ([name, key]) =>
                    (name === "p" || name === "P") && hexKey(key),
                )
                .map((tag) => tag[1]),
            ),
          ]
        : [];
    const recipientRelays =
      await this.metadata?.recipientReadRelays(recipients);
    this.state.outbox.push({
      event,
      relays,
      ...(recipientRelays?.length ? { recipientRelays } : {}),
    });
    try {
      this.save();
    } catch (error) {
      this.state.outbox.pop();
      throw error;
    }
    try {
      await this.flush();
    } catch (error) {
      this.report(error);
    }
    return {
      id: event.id,
      status: this.state.outbox.some((item) => item.event.id === event.id)
        ? ("pending" as const)
        : ("relay-accepted" as const),
    };
  }
  flush(): Promise<void> {
    if (this.flushing) return this.flushing.then(() => this.flush());
    const task = (async () => {
      while (this.state.outbox.length) {
        const item = this.state.outbox[0];
        const required = new Set(item.relays.map((url) => new URL(url).href));
        const extra = item.recipientRelays?.filter(
          (url) => !required.has(new URL(url).href),
        );
        if (extra?.length) {
          // Recipient copies are best effort. A configured write/source relay
          // must still accept the event before it can leave the outbox.
          const [primary] = await Promise.allSettled([
            Promise.resolve().then(() =>
              this.transport.publish(item.relays, item.event),
            ),
            Promise.resolve().then(() =>
              publishDiscoveredRelays(
                this.transport,
                extra,
                item.event,
                this.metadata?.configuredRelays ?? required,
              ),
            ),
          ]);
          if (primary.status === "rejected") throw primary.reason;
        } else {
          await this.transport.publish(item.relays, item.event);
        }
        this.state.outbox.shift();
        try {
          this.save();
        } catch (error) {
          this.state.outbox.unshift(item);
          throw error;
        }
      }
    })().finally(() => {
      if (this.flushing === task) this.flushing = undefined;
    });
    this.flushing = task;
    return task;
  }
  thread(input: PublicInput, options?: ThreadOptions) {
    return this.threads.resolve(input.event, options);
  }
  stop() {
    this.running = false;
    this.generation++;
    this.initialReady = false;
    this.starting = undefined;
    this.subscriptions?.close();
    this.subscriptions = undefined;
  }
  async idle() {
    while (this.queues.size) await Promise.all(this.queues.values());
    await this.flushing?.catch(() => {});
  }
}
