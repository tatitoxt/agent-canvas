/** Hold a paste for confirmation when it contains line breaks that could
 * submit multiple terminal commands. Single-line pastes remain direct. */
export function requiresPasteConfirmation(text: string): boolean {
  return /[\r\n]/.test(text);
}

export function terminalPasteLineCount(text: string): number {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}
