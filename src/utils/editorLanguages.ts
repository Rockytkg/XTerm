import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";

export const PLAIN_LANGUAGE_VALUE = "__plain__";

export const editorLanguageNames = languages
  .map((language) => language.name)
  .sort((a, b) => a.localeCompare(b));

const FILENAME_LANGUAGES = [
  { pattern: /\.(?:zsh|sh\.in)$/i, name: "Shell" },
  { pattern: /^(?:Containerfile|Dockerfile)(?:\..+)?$/i, name: "Dockerfile" },
  { pattern: /^(?:Gemfile|Rakefile|Podfile)$/i, name: "Ruby" },
  { pattern: /^(?:Jenkinsfile|Gradlefile)$/i, name: "Groovy" },
  { pattern: /^(?:\.editorconfig|\.gitmodules)$/i, name: "Properties files" },
  { pattern: /^(?:\.clang-format|\.clang-tidy|\.yamllint)$/i, name: "YAML" },
  { pattern: /^\.env(?:\..+)?$/i, name: "Shell" },
  {
    pattern: /^\.(?:bashrc|bash_profile|bash_logout|zshrc|zshenv|zprofile|profile)$/i,
    name: "Shell",
  },
  { pattern: /^\.(?:npmrc|gitconfig)$/i, name: "Properties files" },
];

const interpreters: Array<[RegExp, string]> = [
  [/^(?:ba|da|k|z|a)?sh$/, "Shell"],
  [/^(?:python|pypy)[\d.]*$/, "Python"],
  [/^(?:node|nodejs|bun)$/, "JavaScript"],
  [/^(?:deno|ts-node|tsx)$/, "TypeScript"],
  [/^ruby[\d.]*$/, "Ruby"],
  [/^perl[\d.]*$/, "Perl"],
  [/^lua$/, "Lua"],
  [/^php[\d.]*$/, "PHP"],
  [/^pwsh$/, "PowerShell"],
];

function findByName(name: string): LanguageDescription | undefined {
  return languages.find((language) => language.name === name);
}

export function matchEditorLanguage(name: string): LanguageDescription | null {
  return LanguageDescription.matchLanguageName(languages, name, false);
}

export function resolveLanguageDescription(
  path: unknown,
  override = "",
  content = "",
): LanguageDescription | null | undefined {
  if (override === PLAIN_LANGUAGE_VALUE) return null;
  if (override) return findByName(override) ?? null;

  const basename =
    String(path || "")
      .split(/[\\/]/)
      .pop() || "";
  const special = FILENAME_LANGUAGES.find((entry) => entry.pattern.test(basename));
  if (special) return findByName(special.name);
  const matched = LanguageDescription.matchFilename(languages, basename);
  if (matched) return matched;

  const header = content.slice(0, 256).split(/[\r\n]/, 1)[0];
  const interpreter = header.match(/^#!\s*(?:[^\s/]*\/)*(?:env\s+(?:-S\s+)?)?([\w.-]+)/)?.[1];
  if (!interpreter) return null;
  const entry = interpreters.find(([pattern]) => pattern.test(interpreter));
  return entry ? findByName(entry[1]) : null;
}
