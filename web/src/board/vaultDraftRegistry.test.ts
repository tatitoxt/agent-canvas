import { describe, expect, it, vi } from "vitest";
import { createVaultDraftLock } from "./vaultDraftRegistry";

describe("vault draft lock ownership", () => {
  it("releases only its own token, once", () => {
    const change = vi.fn();
    const lock = createVaultDraftLock(change);
    const releaseCopy = lock.acquire();
    const releaseRetry = lock.acquire();

    releaseRetry();
    releaseRetry();
    expect(change.mock.calls).toEqual([[true]]);

    releaseCopy();
    expect(change.mock.calls).toEqual([[true], [false]]);
  });

  it("does not let a late release affect a replacement editor session", () => {
    const change = vi.fn();
    const oldLock = createVaultDraftLock(change);
    const releaseOld = oldLock.acquire();
    oldLock.dispose();
    change.mockClear();

    const replacement = createVaultDraftLock(change);
    const releaseNew = replacement.acquire();
    releaseOld();
    expect(change.mock.calls).toEqual([[true]]);

    releaseNew();
    expect(change.mock.calls).toEqual([[true], [false]]);
  });
});
