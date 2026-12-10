import { onTestFinished } from "vitest";
import { MockLoupistBridge } from "../bridge/mockBridge";

export function createOwnedMockChatBridge() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  // The test owns the bridge across App remounts and disposes it on failure too.
  onTestFinished(() => bridge.disposeChatForTest());
  return bridge;
}

/** Release the first reply as a provider failure after its follow-up has been queued. */
export function pauseFailingChat(bridge: MockLoupistBridge) {
  const release = bridge.pauseChatStreams();
  onTestFinished(release);
  const send = bridge.chatSend.bind(bridge);
  const requests = vi.spyOn(bridge, "chatSend").mockImplementationOnce((request, observe) =>
    send(request, (event) => {
      if (event.type === "delta") throw new Error("Fixture provider failed");
      observe(event);
    }),
  );
  return { release, requests };
}
