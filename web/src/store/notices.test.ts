import { beforeEach, describe, expect, it, vi } from "vitest";
import { sysNotify, useBoard } from "./board";
import { loadNotificationCenterForCanvas, NOTIFICATION_LOG_KEY } from "./board-persist";

describe("toast stack", () => {
  beforeEach(() => {
    localStorage.clear();
    useBoard.setState({
      notices: [],
      notice: null,
      notificationLog: [],
      notificationSeq: 0,
      canvasId: null,
      notificationSystemApprovals: true,
      notificationSystemReturns: true,
      notificationBubbles: true,
      notificationHistoryLimit: 60,
    });
  });

  it("notify pushes into the stack instead of replacing", () => {
    const st = useBoard.getState();
    st.notify("first");
    st.notify("second");
    const { notices, notice } = useBoard.getState();
    expect(notices).toHaveLength(2);
    expect(notices[0].text).toBe("first");
    expect(notices[1].text).toBe("second");
    expect(notice).toBe("second");
  });

  it("ids increment so each toast expires on its own clock", () => {
    const st = useBoard.getState();
    st.notify("a");
    st.notify("b");
    const [x, y] = useBoard.getState().notices;
    expect(y.id).toBeGreaterThan(x.id);
  });

  it("caps the stack at 4 — a burst never floods the corner", () => {
    const st = useBoard.getState();
    for (let i = 0; i < 7; i++) st.notify(`n${i}`);
    const { notices } = useBoard.getState();
    expect(notices).toHaveLength(4);
    expect(notices[0].text).toBe("n3");
  });

  it("dismissNotice removes only its own toast", () => {
    const st = useBoard.getState();
    st.notify("keep");
    st.notify("drop");
    const dropId = useBoard.getState().notices[1].id;
    useBoard.getState().dismissNotice(dropId);
    const { notices } = useBoard.getState();
    expect(notices).toHaveLength(1);
    expect(notices[0].text).toBe("keep");
  });

  it("notify(\"\") clears the transient line without touching the stack", () => {
    const st = useBoard.getState();
    st.notify("persisted");
    useBoard.getState().notify("");
    expect(useBoard.getState().notice).toBe("");
    expect(useBoard.getState().notices).toHaveLength(1);
  });

  it("keeps a capped notification-center log after toasts expire", () => {
    const st = useBoard.getState();
    for (let i = 0; i < 65; i++) st.notify(`event ${i}`);
    const { notificationLog } = useBoard.getState();
    expect(notificationLog).toHaveLength(60);
    expect(notificationLog[0].text).toBe("event 5");
    expect(notificationLog.at(-1)?.text).toBe("event 64");
    expect(notificationLog.at(-1)?.id).toBeGreaterThan(notificationLog[0].id);
    expect(notificationLog.every((entry) => entry.at > 0)).toBe(true);
  });

  it("uses the configured notification history limit and trims existing entries", () => {
    const st = useBoard.getState();
    st.setNotificationHistoryLimit(20);
    for (let i = 0; i < 25; i++) st.notify(`event ${i}`);
    expect(useBoard.getState().notificationLog).toHaveLength(20);
    expect(useBoard.getState().notificationLog[0].text).toBe("event 5");

    useBoard.getState().setNotificationHistoryLimit(120);
    expect(useBoard.getState().notificationLog).toHaveLength(20);
    expect(localStorage.getItem("cv-notification-history-limit")).toBe("120");
  });

  it("keeps Inbox history while notification bubbles are off", () => {
    const st = useBoard.getState();
    st.setNotificationBubbles(false);
    st.notify("quiet");
    expect(useBoard.getState().notices).toHaveLength(0);
    expect(useBoard.getState().notice).toBe("quiet");
    expect(useBoard.getState().notificationLog.at(-1)?.text).toBe("quiet");

    useBoard.getState().setNotificationBubbles(true);
    useBoard.getState().notify("visible");
    expect(useBoard.getState().notices.map((notice) => notice.text)).toEqual(["visible"]);
  });

  it("filters system notifications by their category preference", () => {
    const instances: { title: string }[] = [];
    class MockNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor(public title: string) {
        instances.push({ title });
      }
      close() {}
    }
    vi.stubGlobal("Notification", MockNotification);
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    try {
      useBoard.getState().setNotificationSystemApprovals(false);
      sysNotify("needs approval", "body", undefined, "approval");
      sysNotify("returned", "body", undefined, "return");
      expect(instances.map((item) => item.title)).toEqual(["returned"]);

      useBoard.getState().setNotificationSystemApprovals(true);
      useBoard.getState().setNotificationSystemReturns(false);
      sysNotify("needs approval", "body", undefined, "approval");
      sysNotify("returned", "body", undefined, "return");
      expect(instances.map((item) => item.title)).toEqual(["returned", "needs approval"]);
    } finally {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      vi.unstubAllGlobals();
    }
  });

  it("clears the notification-center log without touching visible toasts", () => {
    const st = useBoard.getState();
    st.notify("visible");
    useBoard.getState().clearNotificationLog();
    expect(useBoard.getState().notificationLog).toHaveLength(0);
    expect(useBoard.getState().notices).toHaveLength(1);
  });


  it("persists the notification-center feed per canvas", () => {
    useBoard.setState({ canvasId: "test-canvas" });
    useBoard.getState().notify("persisted");
    const stored = JSON.parse(localStorage.getItem(`${NOTIFICATION_LOG_KEY}:test-canvas`)!);
    expect(stored).toMatchObject({ seq: 1, entries: [{ id: 1, text: "persisted" }] });
    useBoard.getState().clearNotificationLog();
    expect(JSON.parse(localStorage.getItem(`${NOTIFICATION_LOG_KEY}:test-canvas`)!)).toMatchObject({ seq: 1, entries: [] });
  });

  it("restores a saved feed and renumbers pre-snapshot pending entries", () => {
    localStorage.setItem(`${NOTIFICATION_LOG_KEY}:test-canvas`, JSON.stringify({
      seq: 7,
      entries: [{ id: 7, text: "restored", at: 10 }],
    }));
    const loaded = loadNotificationCenterForCanvas("test-canvas", null, {
      seq: 1,
      entries: [{ id: 1, text: "pending", at: 20 }],
    });
    expect(loaded.seq).toBe(8);
    expect(loaded.entries).toEqual([
      { id: 7, text: "restored", at: 10 },
      { id: 8, text: "pending", at: 20 },
    ]);
  });

  it("restores notification history with the configured limit", () => {
    const entries = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, text: `event ${index}`, at: index + 1 }));
    const stored = { seq: 100, entries };
    localStorage.setItem(`${NOTIFICATION_LOG_KEY}:test-canvas`, JSON.stringify(stored));
    expect(loadNotificationCenterForCanvas("test-canvas", "other-canvas", { seq: 0, entries: [] }, 120).entries).toHaveLength(100);

    const limited = loadNotificationCenterForCanvas("test-canvas", "other-canvas", { seq: 0, entries: [] }, 20);
    expect(limited.entries).toHaveLength(20);
    expect(limited.entries[0].text).toBe("event 80");
  });

  it("does not carry another canvas's in-memory notifications into an empty canvas", () => {
    const loaded = loadNotificationCenterForCanvas("other-canvas", "test-canvas", {
      seq: 3,
      entries: [{ id: 3, text: "foreign", at: 20 }],
    });
    expect(loaded).toEqual({ seq: 0, entries: [] });
  });


  it("restores the in-memory feed when a notification write hits storage quota", () => {
    const key = `${NOTIFICATION_LOG_KEY}:test-canvas`;
    const old = { id: 1, text: "stored", at: 10 };
    localStorage.setItem(key, JSON.stringify({ seq: 1, entries: [old] }));
    useBoard.setState({ canvasId: "test-canvas", notificationSeq: 1, notificationLog: [old] });
    const originalSetItem = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, itemKey: string, value: string) {
      if (itemKey === key) throw new Error("quota");
      originalSetItem.call(this, itemKey, value);
    });
    try {
      useBoard.getState().notify("memory only");
    } finally {
      spy.mockRestore();
    }
    const loaded = loadNotificationCenterForCanvas("test-canvas", "other-canvas", { seq: 0, entries: [] });
    expect(loaded.entries).toEqual([
      old,
      expect.objectContaining({ id: 2, text: "memory only" }),
    ]);
  });

});
