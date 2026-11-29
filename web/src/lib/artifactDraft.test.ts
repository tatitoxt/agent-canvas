import { describe, expect, it } from "vitest";
import { artifactDraftStorageKey, legacyArtifactDraftScope } from "./artifactDraft";

describe("artifact draft storage scope", () => {
  it("isolates equal board ids in different canvas databases", () => {
    expect(artifactDraftStorageKey("repo-a-db", "main")).not.toBe(
      artifactDraftStorageKey("repo-b-db", "main"),
    );
  });

  it("restores a draft scope for the same database and board", () => {
    expect(artifactDraftStorageKey("repo-a-db", "main")).toBe(
      artifactDraftStorageKey("repo-a-db", "main"),
    );
  });

  it("keeps boards in one canvas database separate", () => {
    expect(artifactDraftStorageKey("repo-a-db", "main")).not.toBe(
      artifactDraftStorageKey("repo-a-db", "review"),
    );
  });
});

describe("legacy artifact draft scope", () => {
  it("isolates equal boards on different daemon endpoints", () => {
    expect(legacyArtifactDraftScope("localhost:4100", "main")).not.toBe(
      legacyArtifactDraftScope("localhost:4200", "main"),
    );
  });

  it("keeps boards on one legacy daemon separate", () => {
    expect(legacyArtifactDraftScope("localhost:4100", "main")).not.toBe(
      legacyArtifactDraftScope("localhost:4100", "review"),
    );
  });
});
