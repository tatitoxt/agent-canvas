/** Local draft key scoped to one persistent canvas database and board. */
export function artifactDraftStorageKey(canvasId: string, boardId: string): string {
  return `cv-artifact-draft:${encodeURIComponent(canvasId)}:${encodeURIComponent(boardId)}`;
}

/** Legacy drafts are memory-only and scoped to both the daemon endpoint and board. */
export function legacyArtifactDraftScope(daemonEndpoint: string, boardId: string): string {
  return `legacy:${encodeURIComponent(daemonEndpoint)}:${encodeURIComponent(boardId)}`;
}
