import { onTestFinished } from "vitest";
import { MockLoupistBridge } from "../bridge/mockBridge";

export function createOwnedMockChatBridge() {
  const bridge = new MockLoupistBridge({ delay_ms: 0 });
  // The test owns the bridge across App remounts and disposes it on failure too.
  onTestFinished(() => bridge.disposeChatForTest());
  return bridge;
}
