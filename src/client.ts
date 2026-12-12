import { resolve } from "node:path";
import { AttachmentCache, parseAttachment } from "./attachments.js";
import {
  encryptAttachment,
  normalizeBlossomDownloadOrigins,
  normalizeBlossomServers,
  snapshotFile,
  uploadFile,
  type ReplyFileOptions,
  type SendFileOptions,
  type UploadFileOptions,
  type UploadFileResult,
} from "./blossom.js";
import {
  PublicInbox,
  type DispatchResult,
  type PublicInboxOptions,
  type PublicInput,
} from "./public-inbox.js";
import {
  inputOf,
  signedEvent,
  type Input,
  threadLimit,
  type ThreadOptions,
  type ThreadResult,
} from "./public-thread.js";
import {
  getEventHash,
  matchFilter,
  type Event,
  type EventTemplate,
  type Filter,
} from "nostr-tools";
import { identityFromSigner } from "./signers.js";
import type { Signer } from "./signer.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Store, type Message } from "./store.js";
import {
  localReadBoundary,
  WebSocketTransport,
  type Transport,
  type WebSocketTransportOptions,
} from "./relay.js";
import {
  fileRumor,
  hexKey,
  reactionRumor,
  signChecked,
  validTimestamp,
  replyTarget,
  rumor,
  timestamp,
  createdAtOrAfter,
  unwrapAsync,
  wrap,
  type DecodedEnvelope,
  type Identity,
  type Rumor,
} from "./protocol.js";
import {
  createMessagingProtocol,
  protocolScope,
  type MessagingProtocol,
  type ProtocolMode,
} from "./modes.js";
import type { ReconnectOptions, RecoveryOptions } from "./inbox.js";
import { SubscriptionManager } from "./subscription-manager.js";
import {
  validateCommandDefinition,
  type CommandDefinition,
  type DiscoverCommandsOptions,
} from "./nipcd.js";
import {
  advertisedRelays,
  relayRoles,
  relayUnion,
  readWriteTags,
  type RelayRoles,
} from "./relay-roles.js";
import { KeySync, type KeySyncOptions } from "./key-sync.js";
import {
  MessagingMetadata,
  type MetadataCacheOptions,
} from "./messaging-metadata.js";
import { Announcements, type Announcement } from "./announcements.js";
import { websocketURL } from "./metadata.js";
import {
  profileFields,
  syncAccountProfile,
  type ProfileOptions,
} from "./account-profile.js";
import {
  blossomList,
  dmList,
  latestAccountLists,
  readAccountLists,
  savedAccountLists,
} from "./account-lists.js";
import { discoverCommandCatalog } from "./command-discovery.js";
import { CommandCatalog, type CommandSyncResult } from "./commands.js";
import type { MessageState } from "./storage.js";
import type { MessageStorage } from "./message-storage.js";
import { EncryptionKeys, type KeyRotationOptions } from "./keys.js";

export interface StartOptions {
  /** Confirm the previously advertised public key for a one-time mode migration. */
  replaceEncryptionKey?: string;
}

export function rejectRemovedIntakeOptions(options: object): void {
  if (
    "inboundPolicy" in options ||
    "guards" in options ||
    "allowlist" in options
  ) {
    throw new TypeError(
      "Use bot.use(allowlist(pubkeys)) or custom middleware instead of inboundPolicy, guards or the allowlist option",
    );
  }
  if (
    "publicInbox" in options &&
    options.publicInbox &&
    typeof options.publicInbox === "object" &&
    "relays" in options.publicInbox
  ) {
    throw new TypeError("Use readRelays instead of publicInbox.relays");
  }
}

export interface SendResult {
  id: string;
  status: "relay-accepted" | "pending";
}

export interface SendOptions {
  /** ID of the decrypted private message being replied to. */
  replyTo?: string;
}

interface IntakeMetadata {
  relay?: string;
}

export interface EventSubscription {
  relays: readonly string[];
  filters: readonly Filter[];
}

export function copySubscription(entry: EventSubscription): EventSubscription {
  if (
    !entry ||
    !Array.isArray(entry.relays) ||
    !Array.from(entry.relays).every(websocketURL) ||
    !Array.isArray(entry.filters) ||
    !Array.from(entry.filters).every(
      (filter) =>
        filter && typeof filter === "object" && !Array.isArray(filter),
    )
  )
    throw new TypeError(
      "Expected a subscription with relay URLs and Nostr filters",
    );
  return structuredClone(entry);
}

export interface CommonClientOptions {
  subscriptions?: readonly EventSubscription[];
  /** Reconcile Bot-owned command definitions on write relays. Defaults to true for Bot. */
  announceCommands?: boolean;
  profile?: ProfileOptions;
  publicInbox?: PublicInboxOptions;
  metadataCache?: false | MetadataCacheOptions;
  keySync?: false | KeySyncOptions;
  reconnect?: false | ReconnectOptions;
  recovery?: false | RecoveryOptions;
  relays?: string[];
  readRelays?: string[];
  writeRelays?: string[];
  discoveryRelays?: readonly string[];
  blossomServers?: readonly string[];
  blossomDownloadOrigins?: readonly string[];
  /** Root for verified plaintext attachments, scoped by account below this directory. */
  attachmentDirectory?: string;
  storageKey?: Uint8Array;
  historyLimit?: number;
  database?: string;
  messageStorage?: MessageStorage;
}

/** Invalid backend and protocol combinations are rejected before runtime in TypeScript. */
type ClientConfiguration = CommonClientOptions &
  (
    | { dm?: false; dmRelays?: string[] }
    | { dm?: boolean | "inherit"; dmRelays: string[] }
  ) &
  (
    | {
        transport: Transport;
        transportOptions?: never;
      }
    | {
        transport?: undefined;
        transportOptions?: WebSocketTransportOptions;
      }
  ) &
  (
    | {
        mode?: ProtocolMode;
        keyRotation?: false;
      }
    | {
        mode: "nip4e";
        keyRotation: KeyRotationOptions;
      }
  );

/** Account credentials are supplied only through signer capabilities. */
export type ClientOptions = ClientConfiguration & {
  signer: Signer;
};

export type CommandRegistration = (() => void) & { active(): boolean };

type AdmitMessage = () => void;
export type MessageHandler = (
  message: Message,
  admit: AdmitMessage,
  anchor: DecodedEnvelope,
) => void | Promise<void>;

export type ErrorHandler = (
  error: unknown,
  message?: Message,
) => void | Promise<void>;

export class Client {
  readonly options: ClientConfiguration &
    RelayRoles & {
      relays: string[];
    };
  private metadataLookupRelays: string[];
  private readonly profile: Record<string, string>;
  private readonly inheritedLists: {
    dm: boolean;
    read: boolean;
    write: boolean;
    blossom: boolean;
  };
  private knownAccountLists: Event[] = [];
  private accountListsReady = false;
  private deferredAccountKinds = new Set<number>();
  private readonly attachmentOrigins = new Set<string>();
  private readonly attachments: AttachmentCache;
  private blossomServers: readonly string[];
  private readonly blossomDownloadOrigins: ReadonlySet<string>;
  private announcements: Announcements;
  private metadata: MessagingMetadata;
  private keySync?: KeySync;
  private commandDefinitions = new Map<
    string,
    {
      definition: CommandDefinition;
      manual?: boolean;
      refs: number;
    }
  >();
  private commands: CommandCatalog;
  private publicInbox!: PublicInbox;
  private publicHandlers = new Set<(input: PublicInput) => Promise<void>>();
  private commandRevision = 0;
  private syncedCommandRevision = -1;
  private managesCommandCatalog = false;
  private commandSyncScheduled = false;
  private revokedCommands = new Set<string>();
  private synchronizing?: Promise<CommandSyncResult>;
  private announcing?: Promise<void>;
  private readonly coreStore: Store;
  private readonly account: Identity;

  readonly mode: ProtocolMode;
  private keys: EncryptionKeys;
  private rotationTimer?: ReturnType<typeof setTimeout>;
  private protocol: MessagingProtocol;
  private transport: Transport;
  private ownsTransport: boolean;
  private handlers = new Map<MessageHandler, boolean>();
  private errors = new Set<ErrorHandler>();
  private queues = new Map<string, Promise<void>>();
  private intake: Promise<void> = Promise.resolve();
  private readonly subscriptions = new SubscriptionManager();
  private readonly configuredSubscriptions: EventSubscription[];
  private readonly subscriptionRelays: string[];
  private running = false;
  private dmActivatedAt?: number;
  private closed = false;
  private readonly publications = new Set<Promise<Event>>();
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private closing?: Promise<void>;
  private generation = 0;
  private handlerContext = new AsyncLocalStorage<{
    active: boolean;
  }>();
  private flushing?: Promise<void>;

  get pubkey(): string {
    return this.account.pubkey;
  }

  /** Resolve the account asynchronously, regardless of local or remote signing. */
  static async create(options: ClientOptions): Promise<Client> {
    rejectRemovedIntakeOptions(options);
    const { signer, ...configuration } = options;
    if ("identity" in options) {
      throw new TypeError("Client.create accepts signer, not identity");
    }
    if ("storage" in options) {
      throw new TypeError("Use messageStorage for custom message history");
    }
    const identity = await identityFromSigner(signer, {
      mode: options.mode ?? "nip17",
    });
    return new Client({ ...configuration, identity });
  }

  private constructor(input: ClientConfiguration & { identity: Identity }) {
    rejectRemovedIntakeOptions(input);
    const { identity, ...configuration } = input;
    if (
      configuration.dm !== undefined &&
      typeof configuration.dm !== "boolean" &&
      configuration.dm !== "inherit"
    )
      throw new TypeError('dm must be true, false, or "inherit"');
    if (
      configuration.dm &&
      (!Array.isArray(configuration.dmRelays) || !configuration.dmRelays.length)
    )
      throw new TypeError(
        "Enabling DM intake requires explicit dmRelays with a nonempty list of WebSocket URLs",
      );
    if (
      configuration.announceCommands !== undefined &&
      typeof configuration.announceCommands !== "boolean"
    )
      throw new TypeError("announceCommands must be boolean");
    if (
      configuration.subscriptions !== undefined &&
      !Array.isArray(configuration.subscriptions)
    )
      throw new TypeError("subscriptions must be an array");
    this.configuredSubscriptions = Array.from(
      configuration.subscriptions ?? [],
      copySubscription,
    );
    this.subscriptionRelays = this.configuredSubscriptions.flatMap(
      ({ relays }) => [...relays],
    );
    const roles = relayRoles(configuration);
    this.profile = profileFields(configuration.profile);
    this.inheritedLists = {
      dm:
        configuration.dm === "inherit" ||
        (configuration.dmRelays === undefined &&
          configuration.relays === undefined),
      read:
        configuration.readRelays === undefined &&
        configuration.relays === undefined,
      write:
        configuration.writeRelays === undefined &&
        configuration.relays === undefined,
      blossom: configuration.blossomServers === undefined,
    };
    this.blossomServers = normalizeBlossomServers(configuration.blossomServers);
    this.blossomDownloadOrigins = normalizeBlossomDownloadOrigins(
      configuration.blossomDownloadOrigins,
    );
    const options = {
      ...configuration,
      ...roles,
      relays: roles.dmRelays,
      blossomServers: this.blossomServers,
    };
    this.options = options;
    this.metadataLookupRelays = relayUnion(roles.writeRelays, roles.dmRelays);
    if (!hexKey(identity.pubkey) || !options.relays.length) {
      throw new Error("Identity and at least one relay required");
    }
    this.account = {
      ...identity,
      oldEncryptionKeys: identity.oldEncryptionKeys?.map(
        (key) => new Uint8Array(key),
      ),
    };
    this.mode = options.mode ?? "nip17";
    const scope = protocolScope(this.mode, this.account);
    if (options.transport && options.transportOptions) {
      throw new TypeError("Choose transport or transportOptions, not both");
    }
    this.transport =
      options.transport ??
      new WebSocketTransport(options.transportOptions ?? {}, (template) =>
        this.account.sign(template),
      );
    this.ownsTransport = !options.transport;
    if ("storage" in options)
      throw new TypeError(
        "Internal storage accepts only a database path; use messageStorage for messages",
      );
    const database = options.database ?? "psstpsst.sqlite";
    if (
      options.attachmentDirectory !== undefined &&
      (typeof options.attachmentDirectory !== "string" ||
        !options.attachmentDirectory.trim())
    ) {
      throw new TypeError("attachmentDirectory must be a nonempty path");
    }
    this.refreshAttachmentOrigins();
    this.attachments = new AttachmentCache(
      resolve(
        options.attachmentDirectory ??
          `${database === ":memory:" ? "psstpsst.sqlite" : database}.attachments`,
        this.account.pubkey,
      ),
      this.attachmentOrigins,
    );
    this.coreStore = new Store(
      database,
      options.storageKey,
      scope,
      options.messageStorage,
    );
    try {
      this.knownAccountLists = savedAccountLists(
        this.pubkey,
        this.coreStore.metadata<Event[]>("account-lists") ?? [],
      );
      this.metadata = new MessagingMetadata(
        this.account.pubkey,
        this.coreStore,
        this.transport,
        this.metadataLookupRelays,
        options.discoveryRelays,
        (error) => this.report(error),
        options.reconnect,
        options.metadataCache,
        roles.readRelays,
      );
      this.keys = new EncryptionKeys(
        this.account,
        this.mode,
        this.coreStore,
        this.transport,
        this.metadataLookupRelays,
        options.keyRotation,
        [options.writeRelays, options.dmRelays],
        this.metadata,
      );
      if (options.keySync !== false) {
        const keySync = new KeySync(
          this.account,
          this.coreStore,
          this.transport,
          this.metadataLookupRelays,
          (key) => this.keys.exportEncryptionKey(key),
          () =>
            this.coreStore
              .declaration(this.account.pubkey)
              ?.tags.find((tag) => tag[0] === "n")?.[1],
          options.keySync,
        );
        this.keySync = keySync;
        this.keys.setSynchronizer((key) => keySync.request(key));
        this.keys.onImported = () => {
          if (this.running)
            this.subscriptions.recoverDirectMessages((error) =>
              this.report(error),
            );
        };
        this.metadata.onOwnEvent = async (event) => {
          if (event.kind === 4454) {
            await keySync.handle(event);
            return;
          }
          if (this.running) {
            await this.keys.prepare();
          }
        };
      }
      this.protocol = createMessagingProtocol(
        this.mode,
        this.account,
        this.keys,
        this.metadata,
        this.options.dmRelays,
      );
      this.commands = new CommandCatalog(
        this.account,
        this.coreStore,
        this.transport,
        this.options.writeRelays,
      );
      this.configurePublicInbox();

      this.coreStore.recoverMessages();
      this.announcements = new Announcements(
        this.account,
        this.coreStore,
        this.transport,
        (event) => {
          this.rememberAccountLists([event]);
          this.metadata.rememberOwn(event);
        },
      );
    } catch (error) {
      this.coreStore.close();
      if (this.ownsTransport) {
        this.transport.close();
      }
      throw error;
    }
  }

  private configurePublicInbox() {
    const options = this.options;
    this.publicInbox = new PublicInbox(
      this.account,
      this.coreStore,
      this.transport,
      { relays: options.readRelays, thread: options.publicInbox?.thread },
      options.writeRelays,
      async (input) => {
        const context = { active: true };
        try {
          await this.handlerContext.run(context, async () => {
            for (const handler of this.publicHandlers) await handler(input);
          });
        } finally {
          context.active = false;
        }
      },
      (error) => this.report(error),
      this.metadata,
      this.subscriptionRelays,
    );
  }

  private refreshAttachmentOrigins() {
    this.attachmentOrigins.clear();
    for (const server of this.blossomServers)
      this.attachmentOrigins.add(new URL(server).origin);
    for (const origin of this.blossomDownloadOrigins)
      this.attachmentOrigins.add(origin);
  }

  private rememberAccountLists(events: Event[]) {
    const latest = latestAccountLists(this.knownAccountLists, events);
    if (
      latest.length !== this.knownAccountLists.length ||
      latest.some((event, i) => event.id !== this.knownAccountLists[i]?.id)
    ) {
      this.coreStore.saveMetadata("account-lists", latest);
      this.knownAccountLists = latest;
    }
  }

  private async refreshAccountLists(adopt: boolean, active = () => true) {
    const { discoveryRelays, dmRelays, readRelays, writeRelays } = this.options;
    const inherit = this.inheritedLists;
    const relays = relayUnion(
      discoveryRelays,
      inherit.write ? [] : writeRelays,
      inherit.dm ? [] : dmRelays,
    );
    const result = await readAccountLists(
      this.pubkey,
      this.transport,
      relays.length ? relays : this.metadataLookupRelays,
      this.knownAccountLists,
    ).catch((error) => {
      if (active()) this.report(error);
      return undefined;
    });
    if (!active()) return;
    this.accountListsReady = !!result;
    if (result) this.rememberAccountLists(result.events);
    if (result?.followupError) this.report(result.followupError);
    const events = this.knownAccountLists;
    const missing = (kind: number) =>
      !events.some((event) => event.kind === kind);
    this.deferredAccountKinds = new Set();
    if (!result && (inherit.read || inherit.write) && missing(10002))
      this.deferredAccountKinds.add(10002);
    if (!result || result.followupError) {
      if (inherit.dm && missing(10050)) this.deferredAccountKinds.add(10050);
      if (inherit.blossom && missing(10063))
        this.deferredAccountKinds.add(10063);
    }
    if (!adopt) return;

    const {
      dm: nextDm,
      write: nextWrite,
      read: nextRead,
      blossom,
      inbox,
    } = this.resolveAccountLists(events);
    const same = (a: string[], b: string[]) =>
      a.length === b.length && a.every((url, i) => url === b[i]);
    if (
      !same(dmRelays, nextDm) ||
      !same(writeRelays, nextWrite) ||
      !same(readRelays, nextRead)
    ) {
      await this.metadata.stop();
      if (!active()) return;
      if (dmRelays !== nextDm) dmRelays.splice(0, dmRelays.length, ...nextDm);
      if (writeRelays !== nextWrite)
        writeRelays.splice(0, writeRelays.length, ...nextWrite);
      if (readRelays !== nextRead)
        readRelays.splice(0, readRelays.length, ...nextRead);
      const ownMetadata = relayUnion(writeRelays, dmRelays);
      this.metadataLookupRelays.splice(
        0,
        this.metadataLookupRelays.length,
        ...ownMetadata,
      );
      this.metadata.setReadRelays(readRelays);
      this.configurePublicInbox();
    }
    if (blossom !== this.blossomServers) {
      this.blossomServers = blossom;
      this.options.blossomServers = blossom;
      this.refreshAttachmentOrigins();
    }
    if (inbox && inherit.dm && dmList(inbox.tags).length)
      this.metadata.rememberOwn(inbox);
  }

  private resolveAccountLists(events: Event[]) {
    const decisions = this.inheritedLists;
    const roles = events.find((event) => event.kind === 10002);
    const inbox = events.find((event) => event.kind === 10050);
    const media = events.find((event) => event.kind === 10063);
    const dm = inbox ? dmList(inbox.tags) : [];
    const read = roles ? advertisedRelays(roles.tags, "read") : [];
    const write = roles ? advertisedRelays(roles.tags, "write") : [];
    return {
      inbox,
      dm: decisions.dm && dm.length ? dm : this.options.dmRelays,
      read:
        decisions.read && roles && (read.length || write.length)
          ? read
          : this.options.readRelays,
      write: decisions.write && write.length ? write : this.options.writeRelays,
      blossom:
        decisions.blossom && media
          ? blossomList(media.tags)
          : this.blossomServers,
    };
  }

  /** Internal Bot handlers manage history admission through the middleware chain. */
  handle(handler: MessageHandler, managesAdmission = false): () => void {
    this.assertOpen();
    this.handlers.set(handler, managesAdmission);
    return () => this.handlers.delete(handler);
  }

  onError(handler: ErrorHandler): () => void {
    this.errors.add(handler);
    return () => this.errors.delete(handler);
  }

  report(error: unknown, message?: Message) {
    for (const fn of this.errors) {
      try {
        void Promise.resolve(fn(error, message)).catch(() => {});
      } catch {}
    }
  }

  private assertOpen() {
    if (this.closed || this.closing) {
      throw new Error("Client is closed or closing");
    }
  }

  start(publishMetadata = false, replaceEncryptionKey?: string): Promise<void> {
    try {
      this.assertOpen();
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.stopping) {
      return this.stopping.then(() =>
        this.start(publishMetadata, replaceEncryptionKey),
      );
    }
    if (this.starting) {
      return this.starting;
    }
    if (this.running) {
      return Promise.resolve();
    }
    this.running = true;
    const generation = ++this.generation;
    const task = this.startUp(
      generation,
      publishMetadata,
      replaceEncryptionKey,
    ).finally(() => {
      if (this.starting === task) {
        this.starting = undefined;
      }
    });
    this.starting = task;
    return task;
  }

  private async startUp(
    generation: number,
    publishMetadata: boolean,
    replaceEncryptionKey?: string,
  ) {
    const current = () =>
      this.running && this.generation === generation && !this.closing;
    try {
      this.coreStore.recoverMessages();
      await this.announcing?.catch(() => {});
      if (!current()) return;
      if (publishMetadata || Object.values(this.inheritedLists).some(Boolean))
        await this.refreshAccountLists(true, current);
      if (!current()) return;
      this.keySync?.start();
      await this.metadata.start();
      if (!current()) {
        return;
      }
      // Complete publication before starting business subscriptions.
      if (publishMetadata) await this.keys.announce(replaceEncryptionKey);
      else await this.protocol.prepare();
      if (!current()) return;

      if (this.managesCommandCatalog) await this.syncCommands();
      if (!current()) return;

      if (publishMetadata) {
        await this.publishProfile(current);
        if (!current()) return;
        await this.publishMetadata();
      }
      if (!current()) return;

      this.dmActivatedAt = this.coreStore.ensureDmActivation(
        this.pubkey,
        Date.now(),
      );
      this.openSubscriptions(this.dmActivatedAt);
      await this.subscriptions.ready();
      await this.intake;
      if (current()) {
        await this.flushOutbox();
        if (!current()) {
          return;
        }
        await this.keys.rotateIfDue();
        this.scheduleRotation();
      }
    } catch (error) {
      // External stop waits for startup; startup failure must not wait on that same stop.
      if (this.generation === generation) {
        await this.drainStop(this.quiesce());
      }
      throw error;
    }
  }

  subscribe(entry: EventSubscription): void {
    this.assertOpen();
    if (this.running || this.starting || this.stopping)
      throw new Error(
        "Configure subscriptions before starting the bot or after it stops",
      );
    const subscription = copySubscription(entry);
    this.configuredSubscriptions.push(subscription);
    this.subscriptionRelays.push(...subscription.relays);
  }

  private openSubscriptions(activatedAt: number) {
    if (this.options.dm) {
      this.openSubscription(
        this.options.dmRelays,
        {
          kinds: [1059],
          "#p": [this.pubkey],
          limit: this.options.historyLimit ?? 500,
        },
        activatedAt,
      );
    }
    for (const { relays, filters } of this.configuredSubscriptions) {
      for (const filter of filters) this.openSubscription(relays, filter);
    }
  }

  private openSubscription(
    relays: readonly string[],
    filter: Filter,
    dmActivatedAt?: number,
  ) {
    if (!this.running || this.closing || !relays.length) return;
    const generation = this.generation;
    const dm = dmActivatedAt !== undefined;
    this.subscriptions.open({
      transport: this.transport,
      store: this.coreStore,
      relays: relayUnion([...relays]),
      filter,
      reconnect: this.options.reconnect,
      directMessages: dm,
      recovery: dm ? this.options.recovery : false,
      recoveryBaseline: dm ? Math.floor(dmActivatedAt / 1000) : undefined,
      localReadWindow: true,
      receive: async (event, source, relay) => {
        if (!this.running || this.closing || this.generation !== generation)
          return;
        const boundary = localReadBoundary(event);
        const verified = signedEvent(event);
        if (!verified || !matchFilter(filter, verified)) return;
        if (dm) await this.receiveGiftWrap(verified, source, { relay });
        else this.receiveSigned(verified, source, relay, boundary);
      },
      error: (error) => this.report(error),
      reconnected: () => this.flushOutbox(),
    });
  }

  async dispatch(event: Event): Promise<DispatchResult> {
    if (!this.running || this.closing || this.dmActivatedAt === undefined)
      throw new Error("Start the bot before dispatching events");
    const verified = signedEvent(event);
    if (!verified) throw new TypeError("Expected a valid signed Nostr event");
    if (verified.kind === 1059) {
      const result = await this.receiveGiftWrap(verified, "live");
      return result === "stored" ? "ignored" : result;
    }
    return this.receiveSigned(verified, "live");
  }

  private receiveSigned(
    event: Event,
    source: "live" | "history",
    relay?: string,
    boundary?: number,
  ): DispatchResult {
    if ([13, 14, 15, 1059].includes(event.kind)) return "ignored";
    return this.publicInbox.admit(event, source, relay, boundary);
  }

  /** Internal gift-wrap intake used by protocol fixtures. */
  async receive(
    event: Event,
    source: "live" | "history",
    metadata?: IntakeMetadata,
  ): Promise<boolean> {
    if (!this.running || this.closing || event.kind !== 1059) return false;
    const result = await this.receiveGiftWrap(
      structuredClone(event),
      source,
      metadata,
    );
    return result === "queued" || result === "stored";
  }

  private receiveGiftWrap(
    event: Event,
    source: "live" | "history",
    metadata?: IntakeMetadata,
  ): Promise<DispatchResult | "stored"> {
    const generation = this.generation;
    const current = () =>
      this.running && this.generation === generation && !this.closing;
    const snapshot = metadata
      ? {
          relay: metadata.relay,
        }
      : undefined;
    // Preserve wire intake order; stop fences any decryption that was not yet admitted.
    const task = this.intake.then(
      async (): Promise<DispatchResult | "stored"> => {
        if (!current()) return "ignored";
        try {
          const decoded = await unwrapAsync(
            event,
            this.account,
            this.protocol.envelope,
            current,
          );
          return current() && decoded
            ? this.accept(decoded, source, snapshot)
            : "ignored";
        } catch (error) {
          if (!current()) return "ignored";
          throw error;
        }
      },
    );
    this.intake = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  private accept(
    decoded: DecodedEnvelope,
    source: "live" | "history",
    metadata?: IntakeMetadata,
  ): DispatchResult | "stored" {
    const r = decoded.rumor,
      own = r.pubkey === this.account.pubkey;
    // Classification uses only authenticated rumor time; relay/history labels and
    // intentionally backdated wrappers never decide business eligibility.
    if (
      this.dmActivatedAt === undefined ||
      !createdAtOrAfter(r, this.dmActivatedAt)
    )
      return "ignored";
    const conversation = own
      ? r.tags.find((tag) => tag[0] === "p")?.[1]
      : r.pubkey;
    if (!conversation || (r.kind === 15 && !parseAttachment(r)))
      return "ignored";
    if (!own && !this.coreStore.claimInput(r.id)) return "duplicate";
    const replyTo = replyTarget(r);
    const message: Message = {
      id: r.id,
      sender: r.pubkey,
      conversation,
      text: r.kind === 15 ? "" : r.content,
      timestamp: timestamp(r),
      source,
      direction: own ? "outgoing" : "incoming",
      rumor: r,
      ...(replyTo === undefined ? {} : { replyTo }),
      ...(metadata?.relay
        ? {
            relay: metadata.relay,
          }
        : {}),
    };
    if (!own) {
      this.enqueue(message, decoded);
      return "queued";
    }
    let inserted = false;
    this.coreStore.transaction(() => {
      this.protocol.remember(decoded, this.coreStore);
      inserted = this.coreStore.insert(message);
    });
    return inserted ? "stored" : "duplicate";
  }

  private enqueue(message: Message, decoded: DecodedEnvelope) {
    const previous = this.queues.get(message.conversation) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        let admitted = false;
        const admit = () => {
          if (admitted) return;
          this.coreStore.transaction(() => {
            this.protocol.remember(decoded, this.coreStore);
            this.coreStore.insert(message, "processing");
          });
          admitted = true;
        };
        const context = { active: true };
        try {
          await this.handlerContext.run(context, async () => {
            // Raw internal listeners are not a second route around Bot middleware.
            const handlers = [...this.handlers];
            const managed = handlers.filter(
              ([, managesAdmission]) => managesAdmission,
            );
            for (const [handler] of managed)
              await handler(structuredClone(message), admit, decoded);
            if (!managed.length) admit();
            if (admitted) {
              for (const [handler, managesAdmission] of handlers) {
                if (!managesAdmission)
                  await handler(structuredClone(message), admit, decoded);
              }
            }
          });
          if (admitted) this.coreStore.state(message.id, "done");
        } catch (error) {
          try {
            if (admitted) this.coreStore.state(message.id, "failed");
          } finally {
            this.report(error, message);
          }
        } finally {
          context.active = false;
        }
      })
      .catch((error) => this.report(error, message));
    this.queues.set(message.conversation, next);
    void next.finally(() => {
      if (this.queues.get(message.conversation) === next) {
        this.queues.delete(message.conversation);
      }
    });
  }

  async idle() {
    this.assertOutsideHandler("idle()");
    await this.drainInbox();
    await this.publicInbox.idle();
  }

  private async drainInbox() {
    for (;;) {
      const intake = this.intake;
      await intake;
      await Promise.all(this.queues.values());
      if (this.intake === intake && this.queues.size === 0) {
        return;
      }
    }
  }

  getMessage(id: string, peer?: string): Message | undefined {
    this.assertOpen();
    if (!hexKey(id)) throw new TypeError("Invalid message ID");
    const message = this.coreStore.getMessage(id, peer);
    return message && this.withAttachment(message);
  }

  getMessageState(id: string): MessageState | undefined {
    this.assertOpen();
    if (!hexKey(id)) {
      throw new TypeError("Invalid message ID");
    }
    return this.coreStore.messageState(id);
  }

  listMessages(options?: import("./store.js").MessageListOptions) {
    this.assertOpen();
    const page = this.coreStore.listMessages(options);
    for (const entry of page.entries) this.withAttachment(entry.message);
    return page;
  }

  // Closing rejects new work, but a draining handler must still commit its session.
  private assertSessionOpen() {
    if (
      this.closed ||
      (this.closing && !this.handlerContext.getStore()?.active)
    ) {
      throw new Error("Client is closed or closing");
    }
  }

  getSession<T>(peer: string): T | undefined {
    this.assertSessionOpen();
    if (!hexKey(peer)) {
      throw new TypeError("Invalid session peer");
    }
    return this.coreStore.session<T>(peer);
  }

  setSession(peer: string, value: unknown): void {
    this.assertSessionOpen();
    if (!hexKey(peer)) {
      throw new TypeError("Invalid session peer");
    }
    this.coreStore.saveSession(peer, value);
  }

  assertOutsideHandler(operation = "stop() or close()") {
    if (this.handlerContext.getStore()?.active) {
      throw new Error(
        `Cannot await ${operation} inside a message handler; drain outside the handler and use requestStop() for shutdown`,
      );
    }
  }

  private quiesce(): Promise<void> {
    this.running = false;
    this.dmActivatedAt = undefined;
    this.generation++;
    this.keySync?.stop();
    clearTimeout(this.rotationTimer);
    this.rotationTimer = undefined;
    this.subscriptions.close();
    // Cancel an initial metadata read before waiting for startup to finish.
    const metadata = this.metadata.stop();
    void metadata.catch(() => {});
    return metadata;
  }

  private async drainStop(metadata: Promise<void>) {
    await this.drainInbox();
    await this.publicInbox.idle();
    await Promise.allSettled(this.publications);
    if (this.flushing) {
      await this.flushing.catch(() => {});
    }
    await this.keys.idle();
    await this.announcing?.catch(() => {});
    await this.announcements.idle();
    await this.synchronizing?.catch(() => {});
    await this.commands.idle();
    await metadata;
    await this.keySync?.idle();
  }

  private stopInternal(): Promise<void> {
    if (this.stopping) {
      return this.stopping;
    }
    const startup = this.starting,
      metadata = this.quiesce();
    const task = (async () => {
      await startup?.catch(() => {});
      await this.drainStop(metadata);
    })().finally(() => {
      if (this.stopping === task) {
        this.stopping = undefined;
      }
    });
    this.stopping = task;
    return task;
  }

  /** Handler-safe stop request; await stop() outside handlers to drain current work. */
  requestStop(): void {
    this.assertOpen();
    void this.stopInternal().catch((error) => this.report(error));
  }

  async stop() {
    this.assertOutsideHandler();
    await this.stopInternal();
  }

  close(): Promise<void> {
    try {
      this.assertOutsideHandler();
    } catch (error) {
      return Promise.reject(error);
    }
    if (this.closing) {
      return this.closing;
    }
    if (this.closed) {
      return Promise.resolve();
    }
    const task = Promise.resolve().then(async () => {
      await this.stopInternal();
      try {
        if (this.ownsTransport) {
          this.transport.close();
        }
      } finally {
        try {
          this.coreStore.close();
        } finally {
          this.closed = true;
        }
      }
    });
    this.closing = task;
    return task;
  }

  async syncHistory() {
    this.assertOpen();
    if (!this.running || this.dmActivatedAt === undefined) {
      throw new Error("Start the client before synchronizing history");
    }
    return this.subscriptions.syncHistory();
  }

  history(
    peer: string,
    options?: {
      limit?: number;
      cursor?: string;
    },
  ) {
    this.assertOpen();
    const page = this.coreStore.history(peer, options);
    for (const message of page.messages) this.withAttachment(message);
    return page;
  }

  private withAttachment(message: Message): Message {
    const { id, rumor, conversation } = message;
    const file = this.attachments.attachment(
      rumor,
      () =>
        !this.closed &&
        this.coreStore.getMessage(id, conversation) !== undefined,
    );
    if (file) message.file = file;
    return message;
  }

  inputForMessage(message: Message): Input {
    const input = inputOf(message.rumor);
    const { file } = this.withAttachment(message);
    return file ? { ...input, file } : input;
  }

  /** Rebind an unsigned rumor only to this account's authenticated incoming record. */
  private authenticatedInput(event: Event | Rumor): Message | PublicInput {
    let snapshot: Event | Rumor;
    try {
      snapshot = structuredClone(event);
    } catch {
      throw new TypeError("Expected an authenticated input event");
    }
    if (!snapshot || typeof snapshot !== "object")
      throw new TypeError("Expected an input event, not an ID");
    if ("sig" in snapshot) return this.publicInbox.target(snapshot as Event);
    if (
      (snapshot.kind !== 14 && snapshot.kind !== 15) ||
      "sig" in snapshot ||
      !hexKey(snapshot.id)
    )
      throw new TypeError(
        "Expected a signed kind 1/1111 event or authenticated kind 14/15 rumor",
      );
    const message = this.coreStore.getMessage(snapshot.id);
    if (!message) {
      throw new TypeError(
        "DM input does not match an authenticated incoming record for this account",
      );
    }
    const canonical = (input: Event | Rumor) =>
      JSON.stringify([
        input.id,
        input.pubkey,
        input.kind,
        input.created_at,
        input.tags,
        input.content,
      ]);
    const recipients = Array.isArray(snapshot.tags)
      ? snapshot.tags.filter((tag) => Array.isArray(tag) && tag[0] === "p")
      : [];
    try {
      if (
        message.direction !== "incoming" ||
        message.sender === this.pubkey ||
        message.sender !== snapshot.pubkey ||
        message.conversation !== snapshot.pubkey ||
        recipients.length !== 1 ||
        recipients[0][1] !== this.pubkey ||
        snapshot.id !== getEventHash(snapshot) ||
        canonical(snapshot) !== canonical(message.rumor) ||
        message.id !== snapshot.id ||
        message.text !== (snapshot.kind === 15 ? "" : snapshot.content) ||
        message.timestamp !== timestamp(snapshot) ||
        message.replyTo !== replyTarget(snapshot)
      )
        throw new Error();
    } catch {
      throw new TypeError(
        "DM input does not match an authenticated incoming record for this account",
      );
    }
    return structuredClone(message);
  }

  /** Application-owned delayed work uses the exact event exposed by ctx.input.event. */
  async reply(
    event: Event | Rumor,
    text: string,
    options?: SendOptions,
  ): Promise<SendResult> {
    this.assertOpen();
    const target = this.authenticatedInput(event);
    if ("rumor" in target) return this.send(target.conversation, text, options);
    if (options && Object.keys(options).length)
      throw new TypeError("DM send options are not valid for public replies");
    return this.replyPublic(target, text);
  }

  async replyFile(
    event: Event | Rumor,
    data: Uint8Array,
    options: ReplyFileOptions = {},
  ): Promise<SendResult> {
    this.assertOpen();
    const target = this.authenticatedInput(event);
    if ("rumor" in target) {
      return this.sendFile(target.conversation, data, {
        ...options,
        replyTo: target.id,
      });
    }
    return this.replyPublicFile(target, data, options);
  }

  /** Verified public context retains its source relay without journaling the input. */
  async replyPublicFile(
    target: PublicInput,
    data: Uint8Array,
    options: ReplyFileOptions = {},
  ): Promise<SendResult> {
    this.assertOpen();
    const { mimeType } = options;
    const bytes = snapshotFile(data);
    return this.publicInbox.replyFile(target, async () => {
      const result = await this.uploadFile(bytes, { mimeType });
      this.assertOpen();
      return result;
    });
  }

  async thread(
    event: Event | Rumor,
    options?: ThreadOptions,
  ): Promise<ThreadResult> {
    this.assertOpen();
    const target = this.authenticatedInput(event);
    return "rumor" in target
      ? this.threadPrivate(target, options)
      : this.threadPublic(target, options);
  }

  handlePublic(handler: (input: PublicInput) => Promise<void>) {
    this.publicHandlers.add(handler);
    return () => {
      this.publicHandlers.delete(handler);
    };
  }
  replyPublic(input: PublicInput, text: string) {
    this.assertOpen();
    return this.publicInbox.reply(input, text);
  }
  threadPublic(input: PublicInput, options?: ThreadOptions) {
    this.assertOpen();
    return this.publicInbox.thread(input, options);
  }
  getPublicSession<T>(key: string) {
    this.assertSessionOpen();
    return this.coreStore.metadata<T>(`public-session:${key}`);
  }
  setPublicSession(key: string, value: unknown) {
    this.assertSessionOpen();
    this.coreStore.saveMetadata(`public-session:${key}`, value);
  }
  async threadPrivate(
    message: Message,
    options: ThreadOptions = {},
  ): Promise<ThreadResult> {
    const limit = threadLimit(options.limit);
    let cursor: string | undefined;
    const prior: Message[] = [];
    for (let page = 0; page < 10 && prior.length <= limit; page++) {
      const history = this.coreStore.history(message.conversation, {
        limit: 100,
        cursor,
      });
      prior.push(
        ...history.messages.filter(
          (item) =>
            item.id !== message.id &&
            (item.timestamp < message.timestamp ||
              (item.timestamp === message.timestamp && item.id < message.id)),
        ),
      );
      cursor = history.nextCursor;
      if (!cursor) break;
    }
    return {
      entries: prior
        .slice(0, limit)
        .reverse()
        .map((item) => this.inputForMessage(item)),
      complete: false,
      coverage: "local-conversation",
      reason: "local-only",
    };
  }

  /** Register one public command coordinate. Startup reconciles the complete local set. */
  registerCommandDefinition(
    definition: CommandDefinition,
  ): CommandRegistration {
    this.assertOpen();
    if (this.options.announceCommands !== false)
      this.managesCommandCatalog = true;
    const snapshot = validateCommandDefinition(definition);
    const old = this.commandDefinitions.get(snapshot.id);
    if (old && JSON.stringify(old.definition) !== JSON.stringify(snapshot))
      throw new TypeError("Conflicting command coordinate");
    const entry = old ?? { definition: snapshot, refs: 0 };
    entry.refs++;
    this.commandDefinitions.set(snapshot.id, entry);
    this.revokedCommands.delete(snapshot.id);
    this.commandRevision++;
    this.scheduleCommandSync();
    let removed = false;
    const unregister = () => {
      if (removed) return;
      removed = true;
      if (
        this.commandDefinitions.get(snapshot.id) === entry &&
        --entry.refs === 0 &&
        !entry.manual
      ) {
        this.commandDefinitions.delete(snapshot.id);
        this.commandRevision++;
        this.scheduleCommandSync();
      }
    };
    return Object.assign(unregister, {
      active: () =>
        !removed && this.commandDefinitions.get(snapshot.id) === entry,
    });
  }

  /** Claim the bot-owned command catalog, including an intentionally empty registry. */
  manageCommands(): void {
    this.assertOpen();
    if (this.options.announceCommands === false) return;
    this.managesCommandCatalog = true;
    this.scheduleCommandSync();
  }

  hasCommand(id: string): boolean {
    return this.commandDefinitions.has(id);
  }

  private publicCommandDefinitions() {
    return [...this.commandDefinitions.values()].map((entry) =>
      structuredClone(entry.definition),
    );
  }

  private scheduleCommandSync() {
    if (
      !this.managesCommandCatalog ||
      !this.running ||
      this.closing ||
      this.commandSyncScheduled
    )
      return;
    this.commandSyncScheduled = true;
    queueMicrotask(() => {
      this.commandSyncScheduled = false;
      if (this.running && !this.closing)
        void this.syncCommands().catch((error) => this.report(error));
    });
  }

  /** Synchronize public definitions and NIP-09 withdrawals on write relays. */
  syncCommands(): Promise<CommandSyncResult> {
    this.assertOpen();
    if (this.options.announceCommands === false)
      return Promise.reject(
        new Error("Command catalog management is disabled"),
      );
    this.managesCommandCatalog = true;
    if (this.synchronizing) return this.synchronizing;
    const generation = this.generation;
    const active = () =>
      !this.closed && !this.closing && this.generation === generation;
    const task = (async () => {
      // Net presence changes across every completed round in this coalesced operation.
      const changes = new Map<string, { initial: boolean; current: boolean }>();
      for (;;) {
        const revision = this.commandRevision,
          removals = [...this.revokedCommands];
        const result = await this.commands.sync(
          this.publicCommandDefinitions(),
          removals,
          active,
        );
        for (const category of ["added", "updated", "removed"] as const) {
          for (const id of result[category]) {
            const change = changes.get(id) ?? {
              initial: category !== "added",
              current: false,
            };
            change.current = category !== "removed";
            changes.set(id, change);
          }
        }
        for (const id of removals)
          if (!this.commandDefinitions.has(id)) this.revokedCommands.delete(id);
        if (this.commandRevision === revision) {
          if (!active()) throw new Error("Command synchronization canceled");
          if (
            this.running &&
            !this.starting &&
            this.options.reconnect === false
          ) {
            const reopened = await this.subscriptions.reopenPublic();
            if (reopened && active()) await this.publicInbox.flush();
          }
          if (!active()) throw new Error("Command synchronization canceled");
          if (this.commandRevision !== revision) continue;
          this.syncedCommandRevision = revision;
          const combined: CommandSyncResult = {
            added: [],
            updated: [],
            removed: [],
          };
          for (const [id, change] of changes) {
            if (change.current)
              combined[change.initial ? "updated" : "added"].push(id);
            else if (change.initial) combined.removed.push(id);
          }
          return combined;
        }
      }
    })().finally(() => {
      if (this.synchronizing === task) this.synchronizing = undefined;
    });
    this.synchronizing = task;
    return task;
  }

  announce(options: StartOptions = {}): Promise<void> {
    this.assertOpen();
    if (this.starting) return this.starting.then(() => this.announce(options));
    if (this.announcing) {
      return this.announcing.then(() => this.announce(options));
    }
    const task = (async () => {
      this.coreStore.recoverMessages();
      const generation = this.generation;
      const active = () => this.generation === generation && !this.closing;
      await this.refreshAccountLists(!this.running, active);
      if (!active()) return;
      this.keySync?.start();
      await this.metadata.start();
      await this.keys.announce(options.replaceEncryptionKey);
      if (this.managesCommandCatalog) await this.syncCommands();
      if (!active()) return;
      await this.publishProfile(active);
      if (active()) await this.publishMetadata();
    })().finally(() => {
      if (this.announcing === task) {
        this.announcing = undefined;
      }
    });
    this.announcing = task;
    return task;
  }

  private async publishProfile(active: () => boolean) {
    if (!this.accountListsReady || !Object.keys(this.profile).length) return;
    const { writeRelays, discoveryRelays } = this.options;
    const roles = this.knownAccountLists.find(({ kind }) => kind === 10002);
    const previousWrites = roles
      ? advertisedRelays(roles.tags, "write").slice(0, 5)
      : [];
    await syncAccountProfile(
      this.account,
      this.coreStore,
      this.transport,
      this.profile,
      {
        write: writeRelays.slice(),
        discovery: discoveryRelays,
        previousWrites,
        configured: this.metadata.configuredRelays,
      },
      active,
    ).catch((error) => {
      if (active()) this.report(error);
    });
  }

  // Discovery metadata can fail independently of inbox availability and key custody.
  private async publishMetadata() {
    if (!this.accountListsReady) return;
    const created_at = Math.floor(Date.now() / 1000);
    const { discoveryRelays } = this.options;
    const { dm, read, write, inbox, blossom } = this.resolveAccountLists(
      this.knownAccountLists,
    );
    const announcements: Announcement[] = [
      {
        template: {
          kind: 10002,
          created_at,
          tags: readWriteTags(read, write),
          content: "",
        },
        groups: [write],
        optionalRelays: discoveryRelays,
      },
    ];
    // An empty remote inbox is a deliberate announcement. Preserve it when inheriting.
    if (!inbox || !this.inheritedLists.dm || dmList(inbox.tags).length) {
      announcements.push({
        template: {
          kind: 10050,
          created_at,
          tags: dm.map((url) => ["relay", url]),
          content: "",
        },
        groups: [write, dm],
        optionalRelays: discoveryRelays,
      });
    }
    if (blossom.length) {
      announcements.push({
        template: {
          kind: 10063,
          created_at,
          tags: blossom.map((url) => ["server", url]),
          content: "",
        },
        groups: [write],
        optionalRelays: discoveryRelays,
      });
    }
    await this.announcements.publish(
      announcements.filter(
        ({ template }) => !this.deferredAccountKinds.has(template.kind),
      ),
      this.knownAccountLists,
      this.deferredAccountKinds,
    );
  }

  /** Retry exact persisted public metadata; it does not register/execute discovered commands. */
  async flushAnnouncements() {
    this.assertOpen();
    const pendingKey = !!this.keys.status().pending;
    if (pendingKey) {
      await this.keys.prepare();
    }
    // Background retries should not poll every relay once the registry has converged.
    if (
      this.managesCommandCatalog &&
      (this.syncedCommandRevision !== this.commandRevision ||
        this.commands.hasPending())
    ) {
      await this.syncCommands();
    }
    if (pendingKey) await this.publishMetadata();
    else if (this.announcements.hasPending())
      await this.announcements.retry(this.deferredAccountKinds);
  }

  encryptionKeys() {
    this.assertOpen();
    return this.keys.status();
  }

  async rotateEncryptionKey() {
    this.assertOpen();
    await this.keys.rotate();
    this.scheduleRotation();
    return this.keys.status();
  }

  private scheduleRotation() {
    clearTimeout(this.rotationTimer);
    if (!this.running) {
      return;
    }
    const delay = this.keys.nextDelay();
    if (delay === undefined) {
      return;
    }
    this.rotationTimer = setTimeout(() => {
      void this.keys
        .rotateIfDue()
        .catch((error) => this.report(error))
        .finally(() => this.scheduleRotation());
    }, delay);
    this.rotationTimer.unref();
  }

  async refreshPeer(peer: string): Promise<{
    encryptionPubkey: string;
    relays: string[];
  }> {
    this.assertOpen();
    const metadata = await this.protocol.resolve(
      peer,
      this.coreStore,
      this.transport,
      this.metadataLookupRelays,
      true,
    );
    return {
      encryptionPubkey: metadata.encryptionPubkey,
      relays: metadata.relays,
    };
  }

  async publishEvent(
    template: EventTemplate,
    relays: readonly string[] = this.options.writeRelays,
  ): Promise<Event> {
    this.assertOpen();
    if (!this.running)
      throw new Error("Start the bot before publishing events");
    const { kind, content, tags, created_at } = template;
    if (
      !Number.isInteger(kind) ||
      kind < 0 ||
      kind > 65535 ||
      typeof content !== "string" ||
      !validTimestamp(created_at) ||
      !Array.isArray(tags) ||
      !Array.from(tags).every(
        (tag) =>
          Array.isArray(tag) &&
          Array.from(tag).every((value) => typeof value === "string"),
      )
    ) {
      throw new TypeError("Invalid Nostr event template");
    }
    const snapshot = {
      kind,
      content,
      created_at,
      tags: tags.map((tag) => tag.slice()),
    };
    const destinations = Array.isArray(relays) ? Array.from(relays) : [];
    if (!destinations.length || !destinations.every(websocketURL)) {
      throw new TypeError("relays must be a nonempty array of WebSocket URLs");
    }
    const targets = relayUnion(destinations);
    const publication = Promise.resolve().then(async () => {
      const event = await signChecked(this.account, snapshot);
      await this.transport.publish(targets, event);
      return event;
    });
    this.publications.add(publication);
    try {
      return await publication;
    } finally {
      this.publications.delete(publication);
    }
  }

  async publishCommand(definition: CommandDefinition) {
    this.assertOpen();
    if (this.options.announceCommands === false)
      throw new Error("Command catalog management is disabled");
    this.managesCommandCatalog = true;
    const snapshot = validateCommandDefinition(definition),
      old = this.commandDefinitions.get(snapshot.id);
    if (
      old &&
      old.refs > 0 &&
      JSON.stringify(old.definition) !== JSON.stringify(snapshot)
    )
      throw new TypeError(
        "Replace the registered Bot command before publishing a changed definition",
      );
    if (old) {
      old.definition = snapshot;
      old.manual = true;
    } else {
      this.commandDefinitions.set(snapshot.id, {
        definition: snapshot,
        refs: 0,
        manual: true,
      });
    }
    this.revokedCommands.delete(snapshot.id);
    this.commandRevision++;
    await this.syncCommands();
    const event = this.commands.definition(snapshot.id);
    if (!event)
      throw new Error("Command definition missing after synchronization");
    return { event, status: "relay-accepted" as const };
  }

  async revokeCommand(id: string) {
    this.assertOpen();
    if (this.options.announceCommands === false)
      throw new Error("Command catalog management is disabled");
    this.managesCommandCatalog = true;
    if (typeof id !== "string") throw new TypeError("Invalid command ID");
    this.commandDefinitions.delete(id);
    this.revokedCommands.add(id);
    this.commandRevision++;
    await this.syncCommands();
    const event = this.commands.revocation(id);
    if (!event)
      throw new Error("Command revocation missing after synchronization");
    return { event, status: "relay-accepted" as const };
  }

  async discoverCommands(options: DiscoverCommandsOptions) {
    this.assertOpen();
    return discoverCommandCatalog(this.transport, options);
  }

  async send(
    peer: string,
    text: string,
    { replyTo }: SendOptions = {},
    input?: DecodedEnvelope,
  ): Promise<SendResult> {
    this.assertOpen();
    if (typeof text !== "string" || !text.length) {
      throw new Error("Nonempty text required");
    }
    if (replyTo !== undefined && !hexKey(replyTo)) {
      throw new TypeError("replyTo must be a lowercase hex message ID");
    }
    const r = rumor(this.account.pubkey, peer, text, undefined, replyTo);
    const message: Message = {
      id: r.id,
      sender: r.pubkey,
      conversation: peer,
      text,
      timestamp: timestamp(r),
      source: "live",
      direction: "outgoing",
      rumor: r,
      ...(replyTo === undefined ? {} : { replyTo }),
    };
    return this.publishPrivate(peer, r, message, input);
  }

  async uploadFile(
    data: Uint8Array,
    options?: UploadFileOptions,
  ): Promise<UploadFileResult> {
    this.assertOpen();
    return uploadFile(
      this.account,
      this.blossomServers,
      this.blossomDownloadOrigins,
      data,
      options,
    );
  }

  async sendFile(
    peer: string,
    data: Uint8Array,
    options: SendFileOptions = {},
    input?: DecodedEnvelope,
  ): Promise<SendResult> {
    this.assertOpen();
    if (!this.blossomServers.length)
      throw new Error("Configure blossomServers before sending files");
    if (!hexKey(peer))
      throw new TypeError("Expected a lowercase hex recipient pubkey");
    const { replyTo } = options;
    if (replyTo !== undefined && !hexKey(replyTo))
      throw new TypeError("replyTo must be a lowercase hex message ID");
    const { bytes, tags } = encryptAttachment(data, options);
    await this.protocol.prepare();
    this.assertOpen();
    const { url, sha256, size } = await this.uploadFile(bytes);
    this.assertOpen();
    const r = fileRumor(
      this.account.pubkey,
      peer,
      url,
      [...tags, ["x", sha256], ["size", String(size)]],
      replyTo,
    );
    return this.publishPrivate(
      peer,
      r,
      {
        id: r.id,
        sender: r.pubkey,
        conversation: peer,
        text: "",
        timestamp: timestamp(r),
        source: "live",
        direction: "outgoing",
        rumor: r,
        ...(replyTo === undefined ? {} : { replyTo }),
      },
      input,
    );
  }

  async react(event: Event | Rumor, reaction?: string): Promise<SendResult> {
    this.assertOpen();
    const target = this.authenticatedInput(event);
    return "rumor" in target
      ? this.reactToMessage(target, reaction)
      : this.reactPublic(target, reaction);
  }

  async reactPublic(
    input: PublicInput,
    reaction?: string,
  ): Promise<SendResult> {
    this.assertOpen();
    return this.publicInbox.react(input, reaction);
  }

  /** The Bot may use a verified incoming anchor before admitting it to history. */
  async reactToMessage(
    target: Message,
    reaction = "+",
    input?: DecodedEnvelope,
  ): Promise<SendResult> {
    this.assertOpen();
    if (typeof reaction !== "string" || !reaction.trim()) {
      throw new TypeError("Nonempty reaction required");
    }
    const r = reactionRumor(
      this.account.pubkey,
      target.conversation,
      target.id,
      reaction,
    );
    return this.publishPrivate(target.conversation, r, undefined, input);
  }

  private async publishPrivate(
    peer: string,
    r: Rumor,
    message?: Message,
    input?: DecodedEnvelope,
  ): Promise<SendResult> {
    const recipients = await this.protocol.recipients(
      peer,
      this.coreStore,
      this.transport,
      this.metadataLookupRelays,
      input,
    );
    const sendingIdentity = {
      ...this.account,
      oldEncryptionKeys: this.account.oldEncryptionKeys?.slice(),
    };
    const events: {
      event: Event;
      relays: string[];
    }[] = [];
    for (const recipient of recipients) {
      events.push({
        event: await wrap(
          r,
          sendingIdentity,
          recipient.pubkey,
          recipient.encryptionPubkey,
          recipient.envelope ?? this.protocol.envelope,
        ),
        relays: recipient.relays,
      });
    }
    this.coreStore.transaction(() => {
      if (message) this.coreStore.insert(message);
      this.coreStore.putOutbox(r.id, events);
    });
    try {
      await this.flushOutbox();
    } catch (error) {
      this.report(error);
    }
    return {
      id: r.id,
      status: this.coreStore.outbox().some((item) => item.id === r.id)
        ? "pending"
        : "relay-accepted",
    };
  }

  flushOutbox(): Promise<void> {
    this.assertOpen();
    // A caller arriving during a flush may have just committed a newer outbox row.
    if (this.flushing) {
      return this.flushing.catch(() => {}).then(() => this.flushOutbox());
    }
    const task = (async () => {
      const results = await Promise.allSettled([
        this.flushDmOutbox(),
        this.publicInbox.flush(),
      ]);
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1)
        throw new AggregateError(errors, "Some outbox messages remain pending");
    })().finally(() => {
      this.flushing = undefined;
    });
    this.flushing = task;
    return task;
  }

  private async flushDmOutbox() {
    const pending = this.coreStore.outbox();
    if (pending.length) await this.protocol.prepare();
    const errors: unknown[] = [];
    for (const item of pending) {
      try {
        for (const envelope of item.events) {
          await this.transport.publish(envelope.relays, envelope.event);
        }
        this.coreStore.ack(item.id);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "Some outbox messages remain pending");
  }
}
