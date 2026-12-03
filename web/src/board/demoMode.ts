/** Keep the sample board available in the browser preview, never in the desktop app. */
export function shouldShowOfflineDemo(isDesktop: boolean, connected: boolean, agentCount: number): boolean {
  return !isDesktop && !connected && agentCount === 0;
}
