import { StreamLanguage, type LanguageSupport } from "@codemirror/language";
import type { Extension } from "@codemirror/state";

const LANGUAGE_NAMES: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript JSX", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript JSX", mjs: "JavaScript", cjs: "JavaScript",
  rs: "Rust", py: "Python", go: "Go", json: "JSON", md: "Markdown",
  css: "CSS", html: "HTML", htm: "HTML", toml: "TOML", yml: "YAML", yaml: "YAML",
  sh: "Shell", bash: "Shell", zsh: "Shell", sql: "SQL", txt: "Plain text",
};

export function languageForPath(path: string) {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return LANGUAGE_NAMES[extension] ?? "Plain text";
}

export async function loadLanguageForPath(path: string): Promise<Extension | LanguageSupport | null> {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  switch (extension) {
    case "ts": case "mts": case "cts":
      return (await import("@codemirror/lang-javascript")).javascript({ typescript: true });
    case "tsx":
      return (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true });
    case "js": case "mjs": case "cjs":
      return (await import("@codemirror/lang-javascript")).javascript();
    case "jsx":
      return (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
    case "rs":
      return (await import("@codemirror/lang-rust")).rust();
    case "py":
      return (await import("@codemirror/lang-python")).python();
    case "go":
      return (await import("@codemirror/lang-go")).go();
    case "json":
      return (await import("@codemirror/lang-json")).json();
    case "md":
      return (await import("@codemirror/lang-markdown")).markdown();
    case "css":
      return (await import("@codemirror/lang-css")).css();
    case "html": case "htm":
      return (await import("@codemirror/lang-html")).html();
    case "yaml": case "yml":
      return (await import("@codemirror/lang-yaml")).yaml();
    case "sql":
      return (await import("@codemirror/lang-sql")).sql();
    case "toml":
      return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml);
    case "sh": case "bash": case "zsh":
      return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell);
    default:
      return null;
  }
}
