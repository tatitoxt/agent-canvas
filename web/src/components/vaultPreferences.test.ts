import { describe, expect, it } from "vitest";
import { loadVaultPreferences, removeVaultPreferencePath, renameVaultPreferencePath, saveVaultPreferences } from "./vaultPreferences";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    values,
  } as unknown as Storage & { values: Map<string, string> };
}

describe("vault preferences", () => {
  it("keeps recent notes, bookmarks, and collapsed folders isolated per vault", () => {
    const store = storage();
    const first = { bookmarks: ["Projects/A.md"], collapsed: ["Projects"], recent: ["Projects/A.md"] };
    const second = { bookmarks: ["Daily/Today.md"], collapsed: ["Daily"], recent: ["Daily/Today.md"] };

    saveVaultPreferences("/vault-one", first, store);
    saveVaultPreferences("/vault-two", second, store);

    expect(loadVaultPreferences("/vault-one", store)).toEqual(first);
    expect(loadVaultPreferences("/vault-two", store)).toEqual(second);
    expect(loadVaultPreferences("", store)).toEqual({ bookmarks: [], collapsed: [], recent: [] });
  });

  it("migrates the previous global settings once to the first active vault", () => {
    const store = storage();
    store.setItem("cv-vault-bookmarks", JSON.stringify(["A.md"]));
    store.setItem("cv-vault-collapsed", JSON.stringify(["Folder"]));
    store.setItem("cv-vault-recent", JSON.stringify(["A.md", "B.md"]));

    expect(loadVaultPreferences("/existing-vault", store)).toEqual({
      bookmarks: ["A.md"], collapsed: ["Folder"], recent: ["A.md", "B.md"],
    });
    expect(store.getItem("cv-vault-bookmarks")).toBeNull();
    expect(loadVaultPreferences("/another-vault", store)).toEqual({ bookmarks: [], collapsed: [], recent: [] });
  });

  it("normalizes malformed stored data without trusting non-string entries", () => {
    const store = storage();
    store.setItem("cv-vault-preferences:%2Fbad-vault", JSON.stringify({ bookmarks: ["Good.md", 4], collapsed: null, recent: ["A.md"] }));
    expect(loadVaultPreferences("/bad-vault", store)).toEqual({
      bookmarks: ["Good.md"], collapsed: [], recent: ["A.md"],
    });
  });

  it("retargets bookmarks and recent history after a confirmed rename", () => {
    expect(renameVaultPreferencePath({
      bookmarks: ["Folder/Old.md", "Other.md"], collapsed: ["Folder"], recent: ["Folder/Old.md", "Other.md"],
    }, "Folder/Old.md", "Archive/New.md")).toEqual({
      bookmarks: ["Archive/New.md", "Other.md"], collapsed: ["Folder"], recent: ["Archive/New.md", "Other.md"],
    });
  });

  it("removes deleted notes from bookmarks and recent history", () => {
    expect(removeVaultPreferencePath({
      bookmarks: ["A.md", "B.md"], collapsed: ["Folder"], recent: ["B.md", "A.md"],
    }, "A.md")).toEqual({ bookmarks: ["B.md"], collapsed: ["Folder"], recent: ["B.md"] });
  });
});
