import { expect, it, vi } from "vitest";
import { uuidV4 } from "./uuid";

it("uses secure v4 IDs without randomUUID on HTTP", () => {
  vi.stubGlobal("crypto", { getRandomValues: (b: Uint8Array) => b.fill(255) });
  try {
    expect(uuidV4()).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
  } finally { vi.unstubAllGlobals(); }
});
