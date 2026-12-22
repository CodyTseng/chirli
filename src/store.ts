import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Event } from "nostr-tools";
import type { FileAttachment } from "./attachments.js";
import { hexKey, replyTarget, type Rumor } from "./protocol.js";
import type {
  StorageAdapter,
  OutboxState,
  StoragePayload,
  MessageState,
  MessageQuery,
  StoredMessage,
} from "./storage.js";
import { StorageEncryptionError } from "./errors.js";
import type {
  MessageStorage,
  ConversationStorageQuery,
  ConversationStorageEntry,
} from "./message-storage.js";
import { sqliteMessageStorage } from "./message-storage-sqlite.js";
import { publicEvent } from "./public-thread.js";
import { SQLiteStorage, type StoredPublicReply } from "./storage-sqlite.js";

export interface Message {
  id: string;
  sender: string;
  conversation: string;
  text: string;
  timestamp: number;
  source: "live" | "history";
  direction: "incoming" | "outgoing";
  rumor: Rumor;
  /** Authenticated n tag on this incoming message's seal, when present. */
  sealKey?: string;
  file?: FileAttachment;
  relay?: string;
  /** ID of the private parent referenced in the encrypted message. */
  replyTo?: string;
  /** Local parent of a text reply sent without an explicit wire reference. */
  localReplyTo?: string;
}

export interface HistoryPage {
  messages: Message[];
  nextCursor?: string;
  coverage: "local-only";
  complete: false;
}

export interface PageOptions {
  limit?: number;
  cursor?: string;
}

export interface PublicReplyListOptions extends PageOptions {
  parentId?: string;
  parentAuthor?: string;
  rootId?: string;
  status?: OutboxState;
  since?: number;
  until?: number;
}

export interface PublicReply {
  id: string;
  parentId: string;
  parentAuthor: string;
  rootId?: string;
  timestamp: number;
  text: string;
  event: Event;
  status: OutboxState;
}

export interface PublicReplyList {
  entries: PublicReply[];
  nextCursor?: string;
}

export interface ConversationSummary {
  conversation: string;
  messageCount: number;
  lastMessage: Message;
}

export interface ConversationList {
  entries: ConversationSummary[];
  nextCursor?: string;
}

export interface MessageListOptions extends PageOptions {
  conversation?: string;
  direction?: Message["direction"];
  /** Inclusive Unix milliseconds. */
  since?: number;
  /** Inclusive Unix milliseconds. */
  until?: number;
  order?: "oldest" | "newest";
  state?: MessageState;
}

export interface MessageRecord {
  message: Message;
  state: MessageState;
}

export interface MessageList {
  entries: MessageRecord[];
  /** Continue even after an empty page when filtering encrypted payloads. */
  nextCursor?: string;
}

function pageLimit(limit: number = 30) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new TypeError("Page limit must be in 1..100");
  return limit;
}

function encodeCursor(time: number, id: string) {
  return Buffer.from(JSON.stringify([time, id])).toString("base64url");
}

function decodeCursor(
  cursor: string | undefined,
  start: number,
  label: string,
) {
  if (cursor === undefined) return { time: start, id: "" };
  if (
    typeof cursor === "string" &&
    cursor.length <= 256 &&
    /^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    try {
      const value: unknown = JSON.parse(
        Buffer.from(cursor, "base64url").toString(),
      );
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        Number.isSafeInteger(value[0]) &&
        value[0] >= 0 &&
        hexKey(value[1])
      )
        return { time: value[0] as number, id: value[1] };
    } catch {
      // Report malformed JSON like any other invalid cursor.
    }
  }
  throw new TypeError(`Invalid ${label} cursor`);
}

export class Store {
  private adapter: StorageAdapter;
  private ownsStorage: boolean;
  private transactionDepth = 0;
  private flushingMessages = false;
  private closeMessages?: () => void;

  constructor(
    storage: string | StorageAdapter,
    private key: Uint8Array | undefined,
    readonly account: string,
    private messageStorage?: MessageStorage,
  ) {
    if (key !== undefined && key.length !== 32) {
      throw new Error("storageKey must contain 32 bytes");
    }
    if (
      typeof storage !== "string" &&
      typeof storage.claimInput !== "function"
    ) {
      throw new TypeError(
        "StorageAdapter.claimInput must atomically claim canonical input IDs",
      );
    }
    this.ownsStorage = typeof storage === "string";
    this.adapter =
      typeof storage === "string" ? new SQLiteStorage(storage) : storage;
    if (!this.messageStorage && typeof storage === "string") {
      try {
        const messages = sqliteMessageStorage(storage);
        this.messageStorage = messages;
        this.closeMessages = () => messages.close();
      } catch (error) {
        this.adapter.close();
        throw error;
      }
    }
  }

  private encode(value: unknown, aad = this.account): StoragePayload {
    if (!this.key) {
      return ("chirli:plain:v1:" +
        JSON.stringify({
          scope: aad,
          value,
        })) as StoragePayload;
    }
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(aad));
    const data = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString(
      "base64",
    ) as StoragePayload;
  }

  private decode<T>(value: string, aad = this.account): T {
    if (value.startsWith("chirli:plain:v1:")) {
      if (this.key) {
        throw new StorageEncryptionError("STORAGE_MODE_MISMATCH");
      }
      const record = JSON.parse(value.slice("chirli:plain:v1:".length));
      if (record.scope !== aad || !Object.hasOwn(record, "value")) {
        throw new Error("Invalid plaintext storage record scope");
      }
      return record.value as T;
    }
    if (!this.key) {
      throw new StorageEncryptionError("STORAGE_KEY_REQUIRED");
    }
    const b = Buffer.from(value, "base64"),
      cipher = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(b.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString(),
    );
  }

  private decodeMessage(payload: StoragePayload): Message {
    const message = this.decode<Message>(payload);
    // Existing histories already contain the rumor tags even if they predate Message.replyTo.
    const replyTo = replyTarget(message.rumor);
    if (replyTo !== undefined) message.replyTo = replyTo;
    return message;
  }

  insert(
    m: Message,
    state: MessageState = m.source === "live" && m.direction === "incoming"
      ? "pending"
      : "done",
  ) {
    // SQLite stages cross-store writes with metadata/outbox in the same core transaction.
    // The custom backend remains authoritative once that durable handoff completes.
    if (
      this.messageStorage &&
      this.queryMessages({ id: m.id, limit: 1 }).length
    )
      return false;
    const inserted = this.adapter.insert(this.account, {
      collection: "messages",
      record: {
        id: m.id,
        peer: m.conversation,
        time: m.timestamp,
        payload: this.encode(m),
        state,
      },
    });
    if (!this.transactionDepth) this.recoverMessages();
    return this.messageStorage ? true : inserted;
  }

  ensureDmActivation(pubkey: string, proposedAt: number): number {
    const activatedAt = this.adapter.ensureDmActivation(pubkey, proposedAt);
    if (!Number.isSafeInteger(activatedAt) || activatedAt < 0)
      throw new Error("Invalid stored DM activation time");
    return activatedAt;
  }

  claimInput(id: string): boolean {
    const result: unknown = this.adapter.claimInput(this.account, id);
    if (result === true || result === false) return result;
    void Promise.resolve(result).catch(() => {});
    throw new TypeError(
      "StorageAdapter.claimInput must return a boolean synchronously",
    );
  }

  private queryMessages(query: MessageQuery = {}): StoredMessage[] {
    if (!this.messageStorage)
      return this.adapter.queryMessages(this.account, query);
    const order =
      query.order?.time === "desc"
        ? "newest"
        : query.order?.id === "desc"
          ? "recovery"
          : "oldest";
    const rows = this.messageStorage.query(this.account, {
      id: query.id,
      conversation: query.peer,
      states: query.states,
      order,
      cursor: query.cursor
        ? { timestamp: query.cursor.time, id: query.cursor.id }
        : undefined,
      limit: query.limit,
    });
    this.assertSynchronous(rows, "query");
    return rows.map((row) => ({
      id: row.id,
      peer: row.conversation,
      time: row.timestamp,
      payload: row.payload as StoragePayload,
      state: row.state,
    }));
  }

  state(id: string, state: MessageState) {
    if (!this.messageStorage) {
      this.adapter.updateMessageState(this.account, id, state);
      return;
    }
    const result: unknown = this.messageStorage.updateState(
      this.account,
      id,
      state,
    );
    this.assertSynchronous(result, "updateState");
  }

  pending() {
    this.recoverMessages();
    return this.queryMessages({
      states: ["pending", "processing", "failed"],
      order: { time: "asc", id: "desc" },
    }).map((row) => this.decodeMessage(row.payload));
  }

  messageState(id: string): MessageState | undefined {
    return this.queryMessages({ id, limit: 1 })[0]?.state;
  }

  getMessage(id: string, peer?: string): Message | undefined {
    const [row] = this.queryMessages({ id, peer, limit: 1 });
    return row ? this.decodeMessage(row.payload) : undefined;
  }

  private conversationRows(
    query: ConversationStorageQuery,
  ): ConversationStorageEntry[] {
    this.recoverMessages();
    if (this.messageStorage?.queryConversations) {
      const rows = this.messageStorage.queryConversations(this.account, query);
      this.assertSynchronous(rows, "queryConversations");
      return rows;
    }
    // Older custom stores support only message queries. Read in bounded batches,
    // retaining one opaque row per peer, without decrypting the whole archive.
    const peers = new Map<string, ConversationStorageEntry>();
    let cursor: MessageQuery["cursor"];
    for (;;) {
      const rows = this.queryMessages({
        peer: query.conversation,
        order: { time: "desc", id: "asc" },
        cursor,
        limit: 100,
      });
      for (const row of rows) {
        const prior = peers.get(row.peer);
        if (prior) prior.messageCount++;
        else
          peers.set(row.peer, {
            conversation: row.peer,
            timestamp: row.time,
            id: row.id,
            payload: row.payload,
            state: row.state,
            messageCount: 1,
          });
      }
      if (rows.length < 100) break;
      const last = rows[rows.length - 1];
      cursor = { time: last.time, id: last.id };
    }
    return [...peers.values()]
      .filter(
        (row) =>
          row.timestamp < query.cursor.timestamp ||
          (row.timestamp === query.cursor.timestamp &&
            row.conversation > query.cursor.conversation),
      )
      .sort(
        (a, b) =>
          b.timestamp - a.timestamp ||
          a.conversation.localeCompare(b.conversation),
      )
      .slice(0, query.limit);
  }

  private summary(row: ConversationStorageEntry): ConversationSummary {
    const lastMessage = this.decodeMessage(row.payload as StoragePayload);
    if (
      lastMessage.conversation !== row.conversation ||
      lastMessage.id !== row.id ||
      lastMessage.timestamp !== row.timestamp
    )
      throw new Error("Invalid stored conversation summary");
    return {
      conversation: row.conversation,
      messageCount: row.messageCount,
      lastMessage,
    };
  }

  listConversations(options: PageOptions = {}): ConversationList {
    const limit = pageLimit(options.limit);
    const { time, id } = decodeCursor(
      options.cursor,
      Number.MAX_SAFE_INTEGER,
      "conversation list",
    );
    const rows = this.conversationRows({
      cursor: { timestamp: time, conversation: id },
      limit: limit + 1,
    });
    const entries = rows.slice(0, limit).map((row) => this.summary(row));
    const last = entries.at(-1);
    return {
      entries,
      ...(last && rows.length > limit
        ? {
            nextCursor: encodeCursor(
              last.lastMessage.timestamp,
              last.conversation,
            ),
          }
        : {}),
    };
  }

  getConversation(conversation: string): ConversationSummary | undefined {
    if (!hexKey(conversation))
      throw new TypeError("Invalid message conversation");
    const [row] = this.conversationRows({
      conversation,
      cursor: { timestamp: Number.MAX_SAFE_INTEGER, conversation: "" },
      limit: 1,
    });
    return row ? this.summary(row) : undefined;
  }

  listMessages(
    options: MessageListOptions = {},
    parentId?: string,
  ): MessageList {
    const limit = pageLimit(options.limit ?? 30);
    if (
      options.state !== undefined &&
      !["pending", "processing", "failed", "done"].includes(options.state)
    ) {
      throw new TypeError("Invalid message state");
    }
    let { conversation } = options;
    const {
      direction,
      order = "oldest",
      since = 0,
      until = Number.MAX_SAFE_INTEGER,
    } = options;
    if (conversation !== undefined && !hexKey(conversation))
      throw new TypeError("Invalid message conversation");
    if (
      direction !== undefined &&
      direction !== "incoming" &&
      direction !== "outgoing"
    )
      throw new TypeError("Invalid message direction");
    if (order !== "oldest" && order !== "newest")
      throw new TypeError("Invalid message order");
    if (
      !Number.isSafeInteger(since) ||
      !Number.isSafeInteger(until) ||
      since < 0 ||
      since > until
    )
      throw new TypeError("Invalid message time range");
    const newest = order === "newest";
    const start = newest ? until : since;
    let cursor = decodeCursor(options.cursor, start, "message list");
    if (newest ? cursor.time > until : cursor.time < since)
      cursor = { time: start, id: "" };
    this.recoverMessages();
    if (parentId !== undefined) {
      // A peer may reference an ID from another conversation.
      const parent = this.getMessage(parentId, conversation);
      if (!parent) return { entries: [] };
      conversation = parent.conversation;
    }

    // Direction and reply links live inside the encrypted payload. Bound the
    // synchronous scan and resume after the last examined row on sparse pages.
    const scanLimit = direction || parentId ? 100 : limit;
    const rows = this.queryMessages({
      peer: conversation,
      states: options.state ? [options.state] : undefined,
      order: { time: newest ? "desc" : "asc", id: "asc" },
      cursor,
      limit: scanLimit + 1,
    });
    const entries: MessageRecord[] = [];
    for (const [index, row] of rows.entries()) {
      if (row.time < since || row.time > until) break;
      if (index === scanLimit || entries.length === limit) {
        const last = rows[index - 1];
        return {
          entries,
          nextCursor: encodeCursor(last.time, last.id),
        };
      }
      const message = this.decodeMessage(row.payload);
      if (direction && message.direction !== direction) continue;
      if (parentId && (message.replyTo ?? message.localReplyTo) !== parentId)
        continue;
      entries.push({ message, state: row.state });
    }
    return { entries };
  }

  history(
    peer: string,
    options: {
      limit?: number;
      cursor?: string;
    } = {},
  ): HistoryPage {
    const requestedLimit = options.limit ?? 30;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      throw new TypeError("History limit must be a positive safe integer");
    }
    const limit = Math.min(100, requestedLimit);
    const cursor = decodeCursor(
      options.cursor,
      Number.MAX_SAFE_INTEGER,
      "history",
    );
    this.recoverMessages();
    const rows = this.queryMessages({
      peer,
      order: { time: "desc", id: "asc" },
      cursor,
      limit: limit + 1,
    });
    const messages = rows
        .slice(0, limit)
        .map((r) => this.decodeMessage(r.payload)),
      last = messages.at(-1);
    return {
      messages,
      nextCursor:
        rows.length > limit && last
          ? encodeCursor(last.timestamp, last.id)
          : undefined,
      coverage: "local-only",
      complete: false,
    };
  }

  private publicDatabase() {
    if (!(this.adapter instanceof SQLiteStorage))
      throw new Error("Public replies require the internal SQLite database");
    return this.adapter;
  }

  private publicReply(event: Event, status: OutboxState): PublicReply {
    // Index only the references written by commentReply. Address and external
    // roots have no event ID and need no parsing for a local history lookup.
    const parents = event.tags.filter(([name]) => name === "e");
    const roots = event.tags.filter(([name]) => name === "E");
    const parentId = parents[0]?.[1];
    const parentAuthor = parents[0]?.[3];
    const rootId = roots[0]?.[1];
    if (
      event.kind !== 1111 ||
      parents.length !== 1 ||
      !hexKey(parentId) ||
      !hexKey(parentAuthor) ||
      roots.length > 1 ||
      (roots.length === 1 && !hexKey(rootId))
    )
      throw new Error("Invalid public reply");
    return {
      id: event.id,
      parentId,
      parentAuthor,
      ...(rootId ? { rootId } : {}),
      timestamp: event.created_at * 1000,
      text: event.content,
      event,
      status,
    };
  }

  private recordPublicReply(event: Event, status: OutboxState) {
    this.publicDatabase().savePublicReply(this.account, {
      ...this.publicReply(event, status),
      payload: this.encode(event, this.replyScope(event.id)),
    });
  }

  // Older journals may still have signed, unsent replies when the index is created.
  indexPendingReply(event: Event, author: string) {
    if (this.publicDatabase().hasPublicReply(this.account, event.id)) return;
    const verified = publicEvent(event);
    if (!verified || verified.pubkey !== author)
      throw new Error("Invalid pending public reply");
    this.recordPublicReply(verified, "pending");
  }

  savePublicJournal(journal: unknown, event: Event, status: OutboxState) {
    // Commit both changes before publication or removal from the retry queue.
    // Do not run the independent DM handoff after committing this transaction.
    this.publicDatabase().transaction(() => {
      this.recordPublicReply(event, status);
      this.saveMetadata("public-inputs", journal);
    });
  }

  private replyScope(id: string) {
    return `chirli:public-reply:${this.account}:${id}`;
  }

  private readPublicReply(row: StoredPublicReply, author: string): PublicReply {
    const event = publicEvent(
      this.decode<Event>(row.payload, this.replyScope(row.id)),
    );
    if (!event || event.id !== row.id || event.pubkey !== author)
      throw new Error("Invalid stored public reply");
    const reply = this.publicReply(event, row.status);
    if (
      reply.parentId !== row.parentId ||
      reply.parentAuthor !== row.parentAuthor ||
      reply.rootId !== (row.rootId ?? undefined) ||
      reply.timestamp !== row.timestamp ||
      !["pending", "relay-accepted"].includes(row.status)
    )
      throw new Error("Invalid public reply index");
    return reply;
  }

  listPublicReplies(
    author: string,
    options: PublicReplyListOptions = {},
    id?: string,
  ): PublicReplyList {
    const {
      parentId,
      parentAuthor,
      rootId,
      status,
      since = 0,
      until = Number.MAX_SAFE_INTEGER,
    } = options;
    for (const value of [parentId, parentAuthor, rootId])
      if (value !== undefined && !hexKey(value))
        throw new TypeError("Invalid public reply filter");
    if (
      status !== undefined &&
      status !== "pending" &&
      status !== "relay-accepted"
    )
      throw new TypeError("Invalid public reply status");
    if (
      !Number.isSafeInteger(since) ||
      !Number.isSafeInteger(until) ||
      since < 0 ||
      since > until
    )
      throw new TypeError("Invalid public reply time range");
    const limit = pageLimit(options.limit);
    const cursor = decodeCursor(options.cursor, until, "public replies");
    const rows = this.publicDatabase().queryPublicReplies(this.account, {
      id,
      parentId,
      parentAuthor,
      rootId,
      status,
      since,
      until,
      cursor,
      limit: limit + 1,
    });
    const entries = rows
      .slice(0, limit)
      .map((row) => this.readPublicReply(row, author));
    const last = entries.at(-1);
    return {
      entries,
      ...(last && rows.length > limit
        ? { nextCursor: encodeCursor(last.timestamp, last.id) }
        : {}),
    };
  }

  putOutbox(
    id: string,
    events: {
      event: Event;
      relays: string[];
    }[],
  ) {
    const inserted = this.adapter.insert(this.account, {
      collection: "outbox",
      record: { id, payload: this.encode(events), state: "pending" },
    });
    if (!inserted) throw new Error("Duplicate outbox ID");
  }

  outbox() {
    return this.adapter
      .queryOutbox(this.account, { state: "pending" })
      .map((r) => ({
        id: r.id,
        events: this.decode<
          {
            event: Event;
            relays: string[];
          }[]
        >(r.payload),
      }));
  }

  ack(id: string) {
    this.adapter.updateOutboxState(this.account, id, "relay-accepted");
  }

  evidence(peer: string) {
    return this.adapter.getEvidence(this.account, peer);
  }

  observe(peer: string, key: string, time: number, id: string) {
    const old = this.evidence(peer);
    if (!old || time > old.time || (time === old.time && id < old.id)) {
      this.adapter.setEvidence(this.account, peer, {
        key,
        time,
        id,
      });
    }
  }

  declaration(peer: string): Event | undefined {
    const row = this.adapter.getDeclaration(this.account, peer);
    return row ? this.decode<Event>(row.payload) : undefined;
  }

  rememberDeclaration(event: Event) {
    const old = this.adapter.getDeclaration(this.account, event.pubkey);
    if (
      !old ||
      event.created_at > old.time ||
      (event.created_at === old.time && event.id < old.id)
    ) {
      this.adapter.setDeclaration(this.account, event.pubkey, {
        time: event.created_at,
        id: event.id,
        payload: this.encode(event),
      });
    }
  }

  markSplitPeer(peer: string) {
    this.adapter.markSplitPeer(this.account, peer);
  }

  isSplitPeer(peer: string) {
    return this.adapter.isSplitPeer(this.account, peer);
  }

  session<T>(peer: string): T | undefined {
    const row = this.adapter.getSession(this.account, peer);
    return row ? this.decode<T>(row) : undefined;
  }

  saveSession(peer: string, value: unknown) {
    this.adapter.setSession(this.account, peer, this.encode(value));
  }

  checkpoint(relay: string) {
    return this.adapter.getCheckpoint(this.account, relay);
  }

  saveCheckpoint(relay: string, through: number) {
    this.adapter.setCheckpoint(
      this.account,
      relay,
      Math.max(this.checkpoint(relay) ?? 0, through),
    );
  }

  transaction(run: () => void) {
    this.transactionDepth++;
    try {
      this.adapter.transaction(run);
    } finally {
      this.transactionDepth--;
    }
    this.recoverMessages();
  }

  keyring<T>(identity: string): T | undefined {
    const row = this.adapter.getKeyring(identity);
    return row ? this.decode<T>(row, `chirli:keyring:${identity}`) : undefined;
  }

  saveKeyring(identity: string, value: unknown) {
    this.adapter.setKeyring(
      identity,
      this.encode(value, `chirli:keyring:${identity}`),
    );
  }

  metadata<T>(name: string): T | undefined {
    return this.session<T>(`@chirli:${name}`);
  }

  saveMetadata(name: string, value: unknown) {
    this.saveSession(`@chirli:${name}`, value);
  }

  private assertSynchronous(result: unknown, method: string) {
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch(() => {});
      throw new TypeError(`MessageStorage.${method} must be synchronous`);
    }
  }

  /** Replay committed handoffs; never overwrite an existing backend record or its state. */
  recoverMessages() {
    if (!this.messageStorage || this.transactionDepth || this.flushingMessages)
      return;
    if (!(this.adapter instanceof SQLiteStorage))
      throw new Error("Message storage requires the internal SQLite database");
    this.flushingMessages = true;
    try {
      for (;;) {
        const rows = this.adapter.queryMessages(this.account, { limit: 100 });
        if (!rows.length) break;
        for (const row of rows) {
          const inserted: unknown = this.messageStorage.insert(this.account, {
            id: row.id,
            conversation: row.peer,
            timestamp: row.time,
            payload: row.payload,
            state: row.state,
          });
          this.assertSynchronous(inserted, "insert");
          if (typeof inserted !== "boolean")
            throw new TypeError("MessageStorage.insert must return a boolean");
          this.adapter.discardStagedMessage(this.account, row.id);
        }
      }
    } finally {
      this.flushingMessages = false;
    }
  }

  close() {
    try {
      this.closeMessages?.();
    } finally {
      if (this.ownsStorage) this.adapter.close();
    }
  }
}
