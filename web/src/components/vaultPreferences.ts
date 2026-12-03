export type VaultPreferences = {
  bookmarks: string[];
  collapsed: string[];
  recent: string[];
};

export function renameVaultPreferencePath(preferences: VaultPreferences, from: string, to: string): VaultPreferences {
  return {
    ...preferences,
    bookmarks: preferences.bookmarks.map((path) => path === from ? to : path),
    recent: preferences.recent.map((path) => path === from ? to : path),
  };
}

export function removeVaultPreferencePath(preferences: VaultPreferences, path: string): VaultPreferences {
  return {
    ...preferences,
    bookmarks: preferences.bookmarks.filter((item) => item !== path),
    recent: preferences.recent.filter((item) => item !== path),
  };
}

const STORAGE_PREFIX = "cv-vault-preferences:";
const LEGACY_KEYS = {
  bookmarks: "cv-vault-bookmarks",
  collapsed: "cv-vault-collapsed",
  recent: "cv-vault-recent",
} as const;

const emptyPreferences = (): VaultPreferences => ({ bookmarks: [], collapsed: [], recent: [] });

function readList(storage: Storage, key: string): string[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(key) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function preferenceKey(dir: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(dir)}`;
}

export function loadVaultPreferences(dir: string, storage: Storage = localStorage): VaultPreferences {
  if (!dir) return emptyPreferences();
  const key = preferenceKey(dir);
  try {
    const raw = storage.getItem(key);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const value = parsed as Partial<VaultPreferences>;
        return {
          bookmarks: Array.isArray(value.bookmarks) ? value.bookmarks.filter((item): item is string => typeof item === "string") : [],
          collapsed: Array.isArray(value.collapsed) ? value.collapsed.filter((item): item is string => typeof item === "string") : [],
          recent: Array.isArray(value.recent) ? value.recent.filter((item): item is string => typeof item === "string").slice(0, 8) : [],
        };
      }
    }
    // One-time migration for the vault that owned the former global settings.
    const migrated = {
      bookmarks: readList(storage, LEGACY_KEYS.bookmarks),
      collapsed: readList(storage, LEGACY_KEYS.collapsed),
      recent: readList(storage, LEGACY_KEYS.recent).slice(0, 8),
    };
    storage.setItem(key, JSON.stringify(migrated));
    for (const legacyKey of Object.values(LEGACY_KEYS)) storage.removeItem(legacyKey);
    return migrated;
  } catch {
    return emptyPreferences();
  }
}

export function saveVaultPreferences(dir: string, preferences: VaultPreferences, storage: Storage = localStorage): void {
  if (!dir) return;
  try {
    storage.setItem(preferenceKey(dir), JSON.stringify({
      bookmarks: [...new Set(preferences.bookmarks)],
      collapsed: [...new Set(preferences.collapsed)],
      recent: [...new Set(preferences.recent)].slice(0, 8),
    }));
  } catch {
    // Keep the in-memory preference usable when browser storage is unavailable.
  }
}
