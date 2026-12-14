import { expect, it } from "vitest";
import { taskFailure, taskOutput } from "./taskOutput";

it("keeps long multiline responses and ignores exact echoes only", () => {
  const reply = "Review login flow\n  - Tab order\n  - Labels\n" + "a".repeat(512);
  expect(taskOutput("› Review login\r\n" + reply + "\r\n> ", "Review login")).toBe(reply);
});
it("bounds output, preserves the newest lines and marks truncation", () => {
  const reply = taskOutput("x".repeat(13000) + "\nlast", "review");
  expect(reply).toMatch(/^\[earlier terminal output truncated\]/);
  expect(reply.endsWith("last")).toBe(true);
});
it("separates authentication problems and CLI errors from ordinary prose", () => {
  expect(taskFailure("Not logged in · Please run /login")).toBe("Sign in required");
  expect(taskFailure("Loading\nERROR: Quota")).toBe("Agent reported an error");
  expect(taskFailure("Fixed error: invalid login")).toBe("");
});
