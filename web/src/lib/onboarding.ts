export type OnboardingHintKind = "spawn" | "complete";

export type OnboardingHints = Record<OnboardingHintKind, boolean>;

export type OnboardingState = {
  welcomeDismissed: boolean;
  hints: Partial<OnboardingHints>;
};

export const ONBOARDING_KEY = "cv-onboarding-v1";

const blank: OnboardingState = {
  welcomeDismissed: false,
  hints: {},
};

export function loadOnboardingState(): OnboardingState {
  try {
    const raw = JSON.parse(localStorage.getItem(ONBOARDING_KEY) ?? "null") as Partial<OnboardingState> | null;
    if (!raw || typeof raw !== "object") return blank;
    return {
      welcomeDismissed: raw.welcomeDismissed === true,
      hints: raw.hints && typeof raw.hints === "object" ? { ...raw.hints } : {},
    };
  } catch {
    return blank;
  }
}

export function saveOnboardingState(state: OnboardingState) {
  try {
    localStorage.setItem(ONBOARDING_KEY, JSON.stringify(state));
  } catch {
    /* storage full or private mode — onboarding state stays in memory */
  }
}

export function persistOnboardingPatch(patch: Partial<OnboardingState>): OnboardingState {
  const current = loadOnboardingState();
  const next: OnboardingState = {
    welcomeDismissed: patch.welcomeDismissed ?? current.welcomeDismissed,
    hints: { ...current.hints, ...(patch.hints ?? {}) },
  };
  saveOnboardingState(next);
  return next;
}
