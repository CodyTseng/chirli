import type { Event } from "nostr-tools";
import { hexKey, signChecked, type Identity } from "./protocol.js";
import { newer, type MessagingMetadata } from "./messaging-metadata.js";
import { publicationGroups } from "./relay-roles.js";
import { Nip4eCompatibilityError } from "./errors.js";
import type { Store } from "./store.js";
import type { Transport } from "./relay.js";

const pendingSlot = "pending-identity-declaration";

/** Persist only the signed public event until every required relay group accepts it. */
export class IdentityDeclaration {
  private pending: Event | null;
  private operation?: Promise<void>;

  constructor(
    private identity: Identity,
    private store: Store,
    private transport: Transport,
    private publishRelays: string[][],
    private metadata: MessagingMetadata,
  ) {
    const saved = store.metadata<Event | null>(pendingSlot);
    if (saved === undefined) {
      // Check the original storage codec on upgrade, without adopting or rewriting old keys.
      store.keyring(identity.pubkey);
      store.saveMetadata(pendingSlot, null);
    }
    this.pending = saved ?? null;
  }

  hasPending() {
    return this.pending !== null;
  }

  private serialize(run: () => Promise<void>) {
    const task = (this.operation ?? Promise.resolve())
      .catch(() => {})
      .then(run);
    this.operation = task;
    void task
      .finally(() => {
        if (this.operation === task) this.operation = undefined;
      })
      .catch(() => {});
    return task;
  }

  private current() {
    const event = this.store.declaration(this.identity.pubkey);
    const key = event?.tags.find((tag) => tag[0] === "n")?.[1];
    if (event && !hexKey(key))
      throw new Nip4eCompatibilityError("NIP4E_DECLARATION_INVALID");
    return { event, key };
  }

  // Signing and relay acknowledgements can race verified updates from another device.
  assertCurrent(candidate?: Event) {
    const { event, key } = this.current();
    if (
      event &&
      key !== this.identity.pubkey &&
      (!candidate || newer(event, candidate))
    )
      throw new Nip4eCompatibilityError("NIP4E_KEY_CONFLICT");
  }

  private async publish(event: Event) {
    if (
      !this.metadata.validOwn(event, [10044]) ||
      event.tags.find((tag) => tag[0] === "n")?.[1] !== this.identity.pubkey
    )
      throw new Nip4eCompatibilityError("NIP4E_DECLARATION_INVALID");
    this.assertCurrent(event);
    if (this.pending?.id !== event.id) {
      this.store.saveMetadata(pendingSlot, event);
      this.pending = event;
    }
    for (const group of publicationGroups(this.publishRelays)) {
      await this.transport.publish(group, event);
      this.assertCurrent(event);
    }
    this.metadata.rememberOwn(event);
    this.store.saveMetadata(pendingSlot, null);
    this.pending = null;
  }

  private reconcile(announce: boolean) {
    return this.serialize(async () => {
      await this.metadata.read(this.identity.pubkey, [10044]);
      const { event, key } = this.current();
      if (this.pending && (!event || newer(this.pending, event)))
        return this.publish(this.pending);
      if (event && key === this.identity.pubkey) {
        if (announce || this.pending) await this.publish(event);
        return;
      }
      if (!announce) {
        if (event) throw new Nip4eCompatibilityError("NIP4E_KEY_CONFLICT");
        return;
      }
      const declaration = await signChecked(this.identity, {
        kind: 10044,
        created_at: Math.max(
          Math.floor(Date.now() / 1000) + 1,
          (event?.created_at ?? 0) + 1,
        ),
        tags: [["n", this.identity.pubkey]],
        content: "",
      });
      await this.publish(declaration);
    });
  }

  announce() {
    return this.reconcile(true);
  }

  prepare() {
    return this.reconcile(false);
  }

  async idle() {
    await this.operation?.catch(() => {});
  }
}
