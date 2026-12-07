import { beforeEach, describe, expect, it } from "vitest";
import { ONBOARDING_KEY } from "../lib/onboarding";
import { useBoard } from "./board";

const resetOnboarding = () => {
  localStorage.clear();
  useBoard.setState({
    onboardingWelcomeDismissed: false,
    onboardingHintsSeen: {},
    onboardingHint: null,
    onboardingHintQueue: [],
  });
};

describe("first-run onboarding state", () => {
  beforeEach(resetOnboarding);

  it("persists welcome dismissal", () => {
    useBoard.getState().dismissOnboardingWelcome();
    expect(useBoard.getState().onboardingWelcomeDismissed).toBe(true);
    expect(JSON.parse(localStorage.getItem(ONBOARDING_KEY) ?? "null")?.welcomeDismissed).toBe(true);
  });

  it("shows one contextual hint at a time and never repeats a kind", () => {
    const store = useBoard.getState();
    store.queueOnboardingHint("spawn");
    store.queueOnboardingHint("complete");

    expect(useBoard.getState().onboardingHint?.kind).toBe("spawn");
    expect(useBoard.getState().onboardingHintQueue).toEqual(["complete"]);

    useBoard.getState().dismissOnboardingHint();
    expect(useBoard.getState().onboardingHint?.kind).toBe("complete");
    expect(useBoard.getState().onboardingHintQueue).toEqual([]);

    useBoard.getState().queueOnboardingHint("spawn");
    expect(useBoard.getState().onboardingHint?.kind).toBe("complete");
    expect(useBoard.getState().onboardingHintQueue).toEqual([]);

    const saved = JSON.parse(localStorage.getItem(ONBOARDING_KEY) ?? "null");
    expect(saved?.hints).toEqual({ spawn: true, complete: true });
  });
});
