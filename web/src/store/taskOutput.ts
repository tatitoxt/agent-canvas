/** PTY text is untrusted display data. It never establishes turn success or permission. */
export function taskOutput(plain: string, prompt: string) {
  const lines = plain.replace(/\r\n?/g, "\n").split("\n")
    .map(line => line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trimEnd())
    .filter(line => {
      const value = line.trim();
      return value !== prompt.trim() && value !== "› " + prompt.trim() &&
        !/^[❯›>⟩»─━═│┃\s]+$/.test(value);
    });
  const text = lines.join("\n").trim();
  return text.length > 12000 ? "[earlier terminal output truncated]\n" + text.slice(-12000) : text;
}

export function taskFailure(output: string) {
  if (/^(?:error:\s*)?(?:not logged in\b|authentication failed\b|please (?:run \/login|sign in)\b)/im.test(output))
    return "Sign in required";
  if (/^(?:error:|fatal:|command not found:|API Error:|rate limit exceeded\b)/im.test(output))
    return "Agent reported an error";
  return "";
}
