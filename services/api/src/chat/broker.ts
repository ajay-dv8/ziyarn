/**
 * In-process fan-out for SSE delta streams.
 *
 * The transport listens for database notifications and calls `deliver` with a
 * conversation id; every stream waiting on that conversation wakes up and
 * queries once. Polling stays as the fallback when no notification arrives.
 */
export type ChatMessageSubscription = {
  /** Resolves when a message arrives, or after `timeoutMs` without one. */
  wait: (timeoutMs: number) => Promise<void>;
  close: () => void;
};

type Waiter = {
  pending: boolean;
  resolve: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
};

export function createChatMessageBroker() {
  const subscribers = new Map<string, Set<Waiter>>();

  const deliver = (conversationId: string) => {
    const waiters = subscribers.get(conversationId);
    if (!waiters) return;

    for (const waiter of waiters) {
      // A message that lands between polls must not be lost: remember it until
      // the stream calls `wait` again.
      waiter.pending = true;
      if (!waiter.resolve) continue;

      const resolve = waiter.resolve;
      waiter.resolve = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.timer = null;
      resolve();
    }
  };

  const subscribe = (conversationId: string): ChatMessageSubscription => {
    const waiter: Waiter = { pending: false, resolve: null, timer: null };
    let waiters = subscribers.get(conversationId);
    if (!waiters) {
      waiters = new Set();
      subscribers.set(conversationId, waiters);
    }
    waiters.add(waiter);

    return {
      wait: (timeoutMs) => {
        if (waiter.pending) {
          waiter.pending = false;
          return Promise.resolve();
        }

        return new Promise<void>((resolve) => {
          waiter.resolve = resolve;
          waiter.timer = setTimeout(() => {
            waiter.resolve = null;
            waiter.timer = null;
            resolve();
          }, timeoutMs);
        });
      },
      close: () => {
        if (waiter.timer) clearTimeout(waiter.timer);
        const resolve = waiter.resolve;
        waiter.resolve = null;
        waiter.timer = null;
        waiters.delete(waiter);
        if (waiters.size === 0) subscribers.delete(conversationId);
        resolve?.();
      },
    };
  };

  /** Number of conversations with at least one waiting stream. */
  const size = () => subscribers.size;

  return { subscribe, deliver, size };
}

export type ChatMessageBroker = ReturnType<typeof createChatMessageBroker>;
