import { describe, expect, it, vi } from "vitest";
import { useBoard } from "./board";

describe("vault create and open", () => {
  it("opens a new note only after the exclusive write is confirmed", async () => {
    const originalWrite = useBoard.getState().vaultWrite;
    const originalRead = useBoard.getState().vaultRead;
    const order: string[] = [];
    const write = vi.fn(async () => {
      order.push("write");
      return true;
    });
    const read = vi.fn(async (path: string) => {
      order.push(`read:${path}`);
      return true;
    });
    useBoard.setState({ vaultWrite: write, vaultRead: read });

    const created = await useBoard.getState().vaultCreateAndOpen("Daily/2026-12-01.md", "# Today\n");

    expect(created).toBe(true);
    expect(order).toEqual(["write", "read:Daily/2026-12-01.md"]);
    expect(write).toHaveBeenCalledWith("Daily/2026-12-01.md", "# Today\n", undefined, true);
    useBoard.setState({ vaultWrite: originalWrite, vaultRead: originalRead });
  });

  it("does not change the selected note when exclusive creation fails", async () => {
    const originalWrite = useBoard.getState().vaultWrite;
    const originalRead = useBoard.getState().vaultRead;
    const write = vi.fn(async () => false);
    const read = vi.fn();
    useBoard.setState({ vaultWrite: write, vaultRead: read });

    const created = await useBoard.getState().vaultCreateAndOpen("note.md", "# note\n");

    expect(created).toBe(false);
    expect(read).not.toHaveBeenCalled();
    useBoard.setState({ vaultWrite: originalWrite, vaultRead: originalRead });
  });
});
