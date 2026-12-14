import { expect, it, vi } from "vitest";
import { dispatchVaultResults, onVaultResults } from "./vaultSearchResults";

it("separates parallel vault searches and ignores replies after unmount", () => {
  const a = vi.fn(), b = vi.fn();
  const stopA = onVaultResults("/one", "alpha", a);
  const stopB = onVaultResults("/one", "beta", b);
  const result = { type: "vault_hits" as const, dir: "/one", query: "beta", hits: [] };
  dispatchVaultResults(result);
  dispatchVaultResults({ ...result, dir: "/two", query: "alpha" });
  expect(a).not.toHaveBeenCalled();
  expect(b).toHaveBeenCalledTimes(1);
  stopA();
  stopB();
  dispatchVaultResults(result);
  expect(b).toHaveBeenCalledTimes(1);
});
