type PermissionNoticeProps = {
  level: string;
};

export function PermissionNotice({ level }: PermissionNoticeProps) {
  const message = level === "supervised"
    ? "Supervised holds some detected sensitive text sent through Canvas for approval. It does not intercept commands the CLI runs itself."
    : "Pass-through tiers only set how far a delegated child may go; Canvas does not gate input at these levels.";

  return (
    <div
      role="note"
      aria-label="Permission scope"
      style={{
        fontSize: "var(--cv-text-xxs)",
        color: "var(--cv-ink-faint)",
        lineHeight: 1.45,
        padding: "0 2px 6px",
      }}
    >
      {message}
      {" "}The CLI keeps its own approval rules. These levels do not sandbox commands, files, or network access.
    </div>
  );
}
