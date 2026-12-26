import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

export const PLAIN_LANGUAGE_VALUE = "__plain__";

export const editorLanguageNames = languages
  .map((language) => language.name)
  .sort((a, b) => a.localeCompare(b));

const FALLBACK_FILENAME_LANGUAGES = [
  { pattern: /^\.env(?:\..+)?$/i, name: "Shell" },
  {
    pattern: /^\.(?:bashrc|bash_profile|bash_logout|zshrc|zshenv|zprofile|profile)$/i,
    name: "Shell",
  },
  { pattern: /^\.(?:npmrc|gitconfig)$/i, name: "Properties files" },
];

export function resolveLanguageDescription(path, override = "") {
  if (override === PLAIN_LANGUAGE_VALUE) return null;
  if (override) {
    return languages.find((language) => language.name === override) || null;
  }

  const basename =
    String(path || "")
      .split(/[\\/]/)
      .pop() || "";
  const matched = LanguageDescription.matchFilename(languages, basename);
  if (matched) return matched;

  const fallback = FALLBACK_FILENAME_LANGUAGES.find((entry) => entry.pattern.test(basename));
  return fallback ? languages.find((language) => language.name === fallback.name) || null : null;
}
