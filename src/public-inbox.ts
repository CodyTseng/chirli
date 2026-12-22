import type { UploadFileResult } from "./blossom.js";
import type { Event, EventTemplate } from "nostr-tools";
import { hexKey, signChecked, type Identity } from "./protocol.js";
import { commandRelayURL } from "./nipcd.js";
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
import { publishDiscoveredRelays, type Transport } from "./relay.js";
import type { MessagingMetadata } from "./messaging-metadata.js";
export interface PublicInboxOptions {
  thread?: PublicThreadOptions;
}
export interface PublicInput {
  event: Event;
  relay: string;
  conversation: string;
}
export type DispatchResult = "queued" | "duplicate" | "ignored";
type Outbox = { event: Event; relays: string[]; recipientRelays?: string[] }[];
type Journal = { version: 2; outbox: Outbox };

/** Signed event admission, thread operations and public outbox. */
export class PublicInbox {
  private state: Journal;
  private queues = new Map<string, Promise<void>>();
  private flushing?: Promise<void>;
  readonly threads: PublicThreads;
  constructor(
    private identity: Identity,
    private store: Store,
    private transport: Transport,
    options: PublicInboxOptions & { relays: readonly string[] },
    private writes: string[],
    private process: (input: PublicInput) => Promise<void>,
    private report: (error: unknown) => void,
    private metadata?: Pick<
      MessagingMetadata,
      "configuredRelays" | "recipientReadRelays"
    >,
    private sourceRelays: readonly string[] = options.relays,
  ) {
    const relays = [...new Set(options.relays.map(commandRelayURL))];
    this.threads = new PublicThreads(transport, relays, options.thread);
    const existing = store.metadata<Journal>("public-inputs");
    if (
      existing &&
      (existing.version !== 2 || !Array.isArray(existing.outbox))
    ) {
      throw new Error("Unsupported public input journal; use a fresh database");
    }
    this.state = existing ?? { version: 2, outbox: [] };
    for (const { event } of this.state.outbox) {
      if (event.kind === 1111) store.indexPendingReply(event, identity.pubkey);
    }
  }
  private save(event: Event) {
    if (event.kind === 1111) {
      const pending = this.state.outbox.some(
        (item) => item.event.id === event.id,
      );
      this.store.savePublicJournal(
        this.state,
        event,
        pending ? "pending" : "relay-accepted",
      );
    } else {
      this.store.saveMetadata("public-inputs", this.state);
    }
  }
  private conversation(event: Event) {
    const structure = threadStructure(event);
    return `public:${structure.root ? referenceKey(structure.root) : `e:${event.id}`}`;
  }
  /** The caller has verified the event and, for relay intake, its filter and source. */
  admit(
    event: Event,
    source: "live" | "history",
    relay = "",
    boundary?: number,
  ): DispatchResult {
    let conversation: string;
    try {
      conversation = this.conversation(event);
    } catch {
      return "ignored";
    }
    if (!this.store.claimInput(event.id)) return "duplicate";
    if (
      source === "history" &&
      (boundary === undefined || event.created_at <= boundary)
    )
      return "ignored";
    this.enqueue({ event, relay, conversation });
    return "queued";
  }
  private enqueue(input: PublicInput) {
    const { conversation } = input;
    const task = (this.queues.get(conversation) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.process(input))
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
    if (!event) throw new TypeError("Expected a valid signed public event");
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
    return this.sourceRelays.some((url) => commandRelayURL(url) === relay)
      ? relay
      : "";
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
      this.save(event);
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
          this.save(item.event);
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
  async idle() {
    while (this.queues.size) await Promise.all(this.queues.values());
    await this.flushing?.catch(() => {});
  }
}
