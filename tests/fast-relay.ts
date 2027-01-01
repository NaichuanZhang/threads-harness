// Runs before each test file. A session sends at most five messages in five seconds, because
// Discord takes no more. No test needs that, and dozens of them waited for it. Whoever tests
// the waiting itself says how long: sdk-relay.test.ts.
import { vi } from "vitest";

vi.mock("../src/sdk/relay-queue.js", async (original) => {
  const real = await original<typeof import("../src/sdk/relay-queue.js")>();
  class FastRelayQueue extends real.SdkRelayQueue {
    constructor(options: ConstructorParameters<typeof real.SdkRelayQueue>[0]) {
      super({ debounceMs: 50, windowMs: 100, editIntervalMs: 100, ...options });
    }
  }
  return { ...real, SdkRelayQueue: FastRelayQueue };
});
