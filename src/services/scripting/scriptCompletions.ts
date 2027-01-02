import { snippet, snippetCompletion, type CompletionContext } from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { i18n } from "../../i18n/index.ts";

const translate = (key: string) => i18n.global.t(`scripts.completion.${key}`);

const XTERM_METHODS = [
  {
    name: "send",
    signature: "(text: string)",
    template: 'send("${1:text}")',
  },
  {
    name: "sendLine",
    signature: "(text: string)",
    template: 'sendLine("${1:show version}")',
  },
  {
    name: "waitFor",
    signature: "(pattern, timeoutMs?)",
    template: 'waitFor("${1:Password:}", ${2:10000})',
  },
  {
    name: "waitForAny",
    signature: "(patterns, timeoutMs?)",
    template: 'waitForAny(["${1:Password:}"], ${2:10000})',
  },
  {
    name: "expect",
    signature: "(pattern, timeoutMs?)",
    template: "expect(${1:/[#>] $/}, ${2:10000})",
  },
  {
    name: "expectAny",
    signature: "(patterns, timeoutMs?)",
    template: 'expectAny(["${1:> }"], ${2:10000})',
  },
  {
    name: "sendAndExpect",
    signature: "(command, pattern, options?)",
    template: 'sendAndExpect("${1:show version}", "${2:> }")',
  },
  {
    name: "runCommand",
    signature: "(command, options)",
    template: 'runCommand("${1:show version}", \\{ prompt: ${2:/[#>] $/} \\})',
  },
  {
    name: "press",
    signature: "(key: string)",
    template: 'press("${1:ctrl+c}")',
  },
  {
    name: "read",
    signature: "(timeoutMs: number)",
    template: "read(${1:1000})",
  },
  {
    name: "getScreen",
    signature: "() => Promise<string>",
    template: "getScreen()",
  },
  {
    name: "getBuffer",
    signature: "() => Promise<string>",
    template: "getBuffer()",
  },
  {
    name: "searchBuffer",
    signature: "(pattern: RegExp | string)",
    template: "searchBuffer(/${1:error|fail}/i)",
  },
  {
    name: "sleep",
    signature: "(ms: number)",
    template: "sleep(${1:500})",
  },
  {
    name: "input",
    signature: "(message, options?)",
    template: 'input("${1:%hostPrompt%}", \\{ required: true \\})',
  },
  {
    name: "confirm",
    signature: "(message, options?)",
    template: 'confirm("${1:%confirmPrompt%}")',
  },
  {
    name: "alert",
    signature: "(message, options?)",
    template: 'alert("${1:%alertMessage%}")',
  },
  {
    name: "form",
    signature: "(options)",
    template:
      'form(\\{\n\ttitle: "${1:%formTitle%}",\n\tfields: [\n\t\t\\{ key: "${2:hostname}", label: "${3:%hostLabel%}", defaultValue: "${4:SW1}", required: true \\}\n\t]\n\\})',
  },
  {
    name: "log",
    signature: "(...args)",
    template: "log(${1:value})",
  },
  {
    name: "readFile",
    signature: "(options?) => Promise<string>",
    template: "readFile()",
  },
  {
    name: "saveFile",
    signature: "(data: string, options?)",
    template: 'saveFile(${1:data}, \\{ fileName: "${2:result.txt}" \\})',
  },
  {
    name: "startRecording",
    signature: "() => Promise<string>",
    template: "startRecording()",
  },
  {
    name: "stopRecording",
    signature: "() => Promise<string>",
    template: "stopRecording()",
  },
  {
    name: "isRecording",
    signature: "() => Promise<boolean>",
    template: "isRecording()",
  },
  {
    name: "redetectBaudRate",
    signature: "() => Promise<{ serialPort, baudRate, confirmed }>",
    template: "redetectBaudRate()",
  },
  {
    name: "requireCapability",
    signature: "(capability: string)",
    template: 'requireCapability("${1:serialBaudDetection}")',
  },
];

function buildOptions() {
  const methodCompletions = XTERM_METHODS.map((entry) => ({
    label: entry.name,
    type: "method",
    detail: entry.signature,
    info: translate(entry.name),
    apply: snippet(entry.template.replace(/%([a-zA-Z]+)%/g, (_, key) => translate(key))),
  }));

  const SESSION_FIELDS = [
    { name: "id", detail: "string" },
    { name: "label", detail: "string" },
    { name: "protocol", detail: "string", info: translate("sessionProtocol") },
    { name: "host", detail: "string" },
    { name: "port", detail: "string | number" },
    { name: "username", detail: "string" },
    { name: "backspaceSends", detail: "string" },
    { name: "capabilities", detail: "object", info: translate("sessionCapabilities") },
  ].map(({ name, ...field }) => ({ label: name, type: "property", ...field }));

  const sessionOption = {
    label: "session",
    type: "property",
    detail: "{ id, label, protocol, host, port, username, ... }",
    info: translate("session"),
  };

  const scriptTemplateCompletions = [
    snippetCompletion(
      "// ==XTermScript==\n// @name        ${1:" +
        translate("scriptName") +
        "}\n// @version     1.0.0\n// ==/XTermScript==\n\n${}",
      {
        label: "xterm-header",
        type: "keyword",
        detail: translate("metadata"),
        info: translate("headerSnippet"),
      },
    ),
    snippetCompletion("async function ${name}(${params}) {\n\t${}\n}", {
      label: "async function",
      type: "keyword",
      detail: translate("asyncDefinition"),
      info: translate("asyncSnippet"),
    }),
  ];

  return {
    session: SESSION_FIELDS,
    members: [sessionOption, ...methodCompletions],
    root: [
      {
        label: "xterm",
        type: "variable",
        detail: "XTerm Script API",
        info: translate("xtermObject"),
        boost: 20,
      },
      ...scriptTemplateCompletions,
    ],
  };
}

let cachedLocale: string | undefined;
let options: ReturnType<typeof buildOptions> | undefined;
const validFor = /^[\w$]*$/;

export function scriptCompletionSource(context: CompletionContext) {
  const { state, pos } = context;
  if (/Comment|String$|RegExp/.test(syntaxTree(state).resolveInner(pos, -1).name)) return null;
  const word = context.matchBefore(/[\w$]*$/);
  if (!word) return null;
  const prefix = state.sliceDoc(Math.max(0, word.from - 15), word.from);
  const member = /(?:^|[^.\w$])xterm\.(session\.)?$/.exec(prefix);
  if (!member && (prefix.endsWith(".") || (!word.text && !context.explicit))) return null;
  const locale = i18n.global.locale.value;
  if (cachedLocale !== locale || !options) {
    options = buildOptions();
    cachedLocale = locale;
  }
  return {
    from: word.from,
    options: member ? (member[1] ? options.session : options.members) : options.root,
    validFor,
  };
}

export const scriptCompletionsExtension = EditorState.languageData.of(() => [
  { autocomplete: scriptCompletionSource },
]);
