import { InboxSubscription } from "./inbox.js";

export class SubscriptionManager {
  private active: InboxSubscription[] = [];

  open(options: ConstructorParameters<typeof InboxSubscription>[0]): void {
    const active = this.active;
    const subscription = new InboxSubscription(options);
    // A synchronous transport callback can stop the Bot before ready() is called.
    void subscription.ready.catch(() => {});
    if (active === this.active) active.push(subscription);
    else subscription.close();
  }

  async ready(): Promise<void> {
    await Promise.all(this.active.map((subscription) => subscription.ready));
  }

  async reopenPublic(): Promise<boolean> {
    const reopened: Promise<void>[] = [];
    const active = this.active;
    for (const [index, subscription] of active.entries()) {
      const next = subscription.reopenPublicIfUnavailable();
      if (active !== this.active) {
        if (next !== subscription) {
          void next.ready.catch(() => {});
          next.close();
        }
        break;
      }
      if (next !== subscription) {
        active[index] = next;
        reopened.push(next.ready);
      }
    }
    await Promise.all(reopened);
    return reopened.length > 0;
  }

  recoverDirectMessages(report: (error: unknown) => void): void {
    for (const subscription of this.active) {
      if (subscription.receivesDirectMessages)
        void subscription.sync().catch(report);
    }
  }

  async syncHistory() {
    return (
      await Promise.all(
        this.active
          .filter((subscription) => subscription.receivesDirectMessages)
          .map((subscription) => subscription.sync()),
      )
    ).flat();
  }

  close(): void {
    const active = this.active;
    this.active = [];
    for (const subscription of active) subscription.close();
  }
}
