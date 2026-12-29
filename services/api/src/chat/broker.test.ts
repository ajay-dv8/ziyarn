import { afterEach, describe, expect, it, vi } from "vitest";

import { createChatMessageBroker } from "@repo/api/chat/broker";

afterEach(() => {
  vi.useRealTimers();
});

describe("chat message broker", () => {
  it("wakes a waiting stream when its conversation is delivered", async () => {
    vi.useFakeTimers();
    const broker = createChatMessageBroker();
    const subscription = broker.subscribe("conversation-1");

    const wait = subscription.wait(10_000);
    broker.deliver("conversation-1");

    await expect(wait).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    subscription.close();
  });

  it("does not lose a message delivered between polls", async () => {
    const broker = createChatMessageBroker();
    const subscription = broker.subscribe("conversation-1");

    broker.deliver("conversation-1");

    await expect(subscription.wait(10_000)).resolves.toBeUndefined();
    subscription.close();
  });

  it("only wakes streams for the delivered conversation", async () => {
    vi.useFakeTimers();
    const broker = createChatMessageBroker();
    const first = broker.subscribe("conversation-1");
    const second = broker.subscribe("conversation-2");

    const firstWait = first.wait(10_000);
    const secondWait = second.wait(10_000);
    broker.deliver("conversation-1");

    await expect(firstWait).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(1);

    second.close();
    expect(vi.getTimerCount()).toBe(0);
    await expect(secondWait).resolves.toBeUndefined();
  });

  it("falls back to the timeout and forgets closed streams", async () => {
    vi.useFakeTimers();
    const broker = createChatMessageBroker();
    const subscription = broker.subscribe("conversation-1");

    const wait = subscription.wait(250);
    expect(broker.size()).toBe(1);
    await vi.advanceTimersByTimeAsync(250);
    await expect(wait).resolves.toBeUndefined();

    subscription.close();
    expect(broker.size()).toBe(0);
  });
});
