import { buildLiteralMatcher, matchLiteralPatterns } from "./scriptMatcher.ts";
import { createOutputFilter } from "./scriptOutput.ts";
import { i18n } from "../../i18n/index.ts";
import { sliceGraphemeSuffix } from "../../utils/grapheme.ts";
import { cancelScriptPrompts, requestScriptPrompt } from "./scriptPromptController.ts";
import { getRecordingBridge, getScriptBridge, getSessionControlBridge } from "./bridges.ts";
import { readDataFile, writeDataFile } from "./scriptFileLoader.ts";
import {
  ScriptCapabilityError,
  ScriptCommandError,
  ScriptStoppedError,
  ScriptWaitTimeoutError,
} from "./scriptErrors.ts";
import type { ScriptRuntime } from "./scriptRuntime.ts";

export type ScriptPattern = string | RegExp;

export interface ScriptWaitOptions {
  timeout?: number | string | null;
  timeoutMs?: number | string | null;
  message?: string;
  retryDelays?: unknown;
  retryInput?: string | null;
}

export interface ScriptRunCommandOptions extends ScriptWaitOptions {
  prompt?: ScriptPattern;
  more?: ScriptPattern;
  moreInput?: string;
  maxPages?: number;
}

export interface ScriptPromptOptions {
  message?: string;
  title?: string;
  defaultValue?: unknown;
  placeholder?: string;
  required?: boolean;
  type?: string;
  pattern?: string | RegExp;
  html?: boolean;
  fields?: unknown[];
}

export interface ScriptFileOptions {
  title?: string;
  fileName?: string;
}

export interface ScriptSessionInfo {
  protocol?: string;
  host?: string;
  port?: string | number | null;
  username?: string;
  backspaceSends?: string;
  capabilities?: Record<string, unknown> | null;
}

export interface ScriptContext {
  targetSessionId: string;
  targetLabel?: string;
  sessionInfo?: ScriptSessionInfo | null;
}

export interface ScriptRunInfo {
  runId: string;
  scriptName?: string;
  aborted?: boolean;
}

export interface ScriptApiLifecycle {
  cleanups: Array<() => unknown>;
  failPending: (() => void) | null;
  failRuntime?: ((error: unknown) => void) | null;
  finished: boolean;
  setPaused?: (paused: boolean) => void;
}

export interface ScriptExpectResult {
  text: string;
  groups: (string | undefined)[];
  before: string;
}

export interface ScriptExpectAnyResult extends ScriptExpectResult {
  index: number;
}

export interface ScriptCommandResult extends ScriptExpectResult {
  output: string;
  pages: number;
}

export interface ScriptBufferSearchResult {
  count: number;
  matches: Array<{ line: number; text: string }>;
}

export interface ScriptSessionSnapshot {
  readonly id: string;
  readonly label?: string;
  readonly protocol: string;
  readonly host: string;
  readonly port: string | number;
  readonly username: string;
  readonly backspaceSends: string;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

// 宿主侧返回的 xterm.* 对象；Worker 路径会把除 session/log 外的方法包装为异步 RPC。
export interface ScriptHostApi {
  send: (data: unknown) => Promise<void>;
  sendLine: (text?: unknown) => Promise<void>;
  waitFor: (
    pattern: ScriptPattern,
    timeoutOrOptions?: number | ScriptWaitOptions | null,
    message?: string,
  ) => Promise<string>;
  expect: (
    pattern: ScriptPattern,
    timeoutOrOptions?: number | ScriptWaitOptions | null,
    message?: string,
  ) => Promise<ScriptExpectResult>;
  expectAny: (
    patterns: ScriptPattern | ScriptPattern[],
    timeoutOrOptions?: number | ScriptWaitOptions | null,
    message?: string,
  ) => Promise<ScriptExpectAnyResult>;
  sendAndExpect: (
    cmd: string,
    patterns: ScriptPattern | ScriptPattern[],
    timeoutOrOptions?: number | ScriptWaitOptions | null,
    message?: string,
  ) => Promise<ScriptExpectAnyResult>;
  runCommand: (cmd: string, options?: ScriptRunCommandOptions) => Promise<ScriptCommandResult>;
  press: (key: string) => Promise<void>;
  waitForAny: (
    patterns: ScriptPattern | ScriptPattern[],
    timeoutOrOptions?: number | ScriptWaitOptions | null,
    message?: string,
  ) => Promise<string>;
  read: (timeoutMs?: number) => Promise<string>;
  getScreen: () => string;
  getBuffer: () => string;
  searchBuffer: (pattern: ScriptPattern) => ScriptBufferSearchResult;
  startRecording: () => Promise<string>;
  stopRecording: () => Promise<string>;
  isRecording: () => boolean;
  redetectBaudRate: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  input: (message?: unknown, options?: ScriptPromptOptions) => Promise<unknown>;
  confirm: (message?: unknown, options?: ScriptPromptOptions) => Promise<boolean>;
  alert: (message?: unknown, options?: ScriptPromptOptions) => Promise<unknown>;
  form: (options: ScriptPromptOptions) => Promise<unknown>;
  readFile: (options?: ScriptFileOptions) => Promise<string>;
  saveFile: (data: unknown, options?: ScriptFileOptions) => Promise<unknown>;
  log: (...args: unknown[]) => void;
  session: ScriptSessionSnapshot;
  requireCapability: (capability: string) => Promise<boolean>;
}

export function stripAnsi(data: unknown): string {
  return createOutputFilter()(data);
}

const MAX_OUTPUT_BUFFER_CHARS = 128 * 1024;
// searchBuffer 最多带回的匹配行数（count 仍为总数），避免巨型缓冲区撑爆运行记录。
const MAX_BUFFER_SEARCH_MATCHES = 100;
const DEFAULT_WAIT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_PAGES = 100;

const ESC = String.fromCharCode(27);

function normalizeRegExp(pattern: RegExp): RegExp {
  // 去掉 g/y，避免 lastIndex 在多次检查间漂移导致漏匹配。
  return new RegExp(pattern.source, pattern.flags.replaceAll(/[gy]/g, ""));
}

interface PatternMatch {
  index: number;
  text: string;
  groups: (string | undefined)[];
  patternIndex?: number;
}

type LiteralMatcher = ReturnType<typeof buildLiteralMatcher>;

function matchPattern(
  buffer: string,
  pattern: unknown,
  apiName = "waitFor",
  start = 0,
): PatternMatch | null {
  if (typeof pattern === "string") {
    const index = buffer.indexOf(pattern, start);
    return index < 0 ? null : { index, text: pattern, groups: [] };
  }
  if (pattern instanceof RegExp) {
    // waiter 注册时已归一化（normalizeRegExp 去掉 g/y），这里直接 exec，
    // 避免每个输出 chunk 都重新 new RegExp。
    const match = pattern.exec(buffer);
    return match ? { index: match.index, text: match[0], groups: match.slice(1) } : null;
  }
  throw new TypeError(`${apiName} pattern must be a string or RegExp`);
}

// 多模式竞争：命中位置最早者胜出；同位置时排在前面的模式优先。
function matchEarliest(
  buffer: string,
  patterns: ScriptPattern[],
  apiName: string,
  literalMatcher: LiteralMatcher = null,
  start = 0,
): (PatternMatch & { patternIndex: number }) | null {
  let best: (PatternMatch & { patternIndex: number }) | null = literalMatcher
    ? matchLiteralPatterns(buffer, literalMatcher, start)
    : null;
  patterns.forEach((pattern, patternIndex) => {
    if (typeof pattern === "string" && literalMatcher) return;
    const match = matchPattern(buffer, pattern, apiName);
    if (
      match &&
      (!best ||
        match.index < best.index ||
        (match.index === best.index && patternIndex < best.patternIndex))
    ) {
      best = { ...match, patternIndex };
    }
  });
  return best;
}

function normalizeWaitOptions(timeoutOrOptions: unknown, message: unknown) {
  if (typeof timeoutOrOptions !== "object" || timeoutOrOptions === null) {
    return {
      timeoutMs: timeoutOrOptions,
      message: String(message ?? ""),
      retryDelays: [0],
      retryInput: "\r",
    };
  }

  const options = timeoutOrOptions as ScriptWaitOptions;
  const retryDelays = options.retryDelays === undefined ? [0] : options.retryDelays;
  if (!Array.isArray(retryDelays)) {
    throw new TypeError("retryDelays must be an array of non-negative millisecond values");
  }
  const delays: number[] = retryDelays.map((delay: unknown) => {
    const value = Number(delay);
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError("retryDelays must be an array of non-negative millisecond values");
    }
    return value;
  });
  return {
    timeoutMs: options.timeout ?? options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    message: String(message ?? options.message ?? ""),
    retryDelays: delays,
    retryInput: options.retryInput === undefined ? "\r" : options.retryInput,
  };
}

function normalizePatterns(patterns: unknown, apiName: string): ScriptPattern[] {
  const list: unknown[] = Array.isArray(patterns) ? patterns : [patterns];
  if (!list.length) {
    throw new TypeError(`${apiName} patterns must be strings or RegExps`);
  }
  const result: ScriptPattern[] = [];
  for (const pattern of list) {
    if (typeof pattern !== "string" && !(pattern instanceof RegExp)) {
      throw new TypeError(`${apiName} patterns must be strings or RegExps`);
    }
    result.push(pattern);
  }
  return result;
}

// 命名按键 → 终端控制序列：菜单型设备与中断场景（Ctrl+C）常用；
// 未知名称直接抛错，避免静默发送错误序列。
const KEY_SEQUENCES: Record<string, string> = {
  enter: "\r",
  tab: "\t",
  esc: ESC,
  escape: ESC,
  space: " ",
  up: `${ESC}[A`,
  down: `${ESC}[B`,
  right: `${ESC}[C`,
  left: `${ESC}[D`,
  home: `${ESC}[H`,
  end: `${ESC}[F`,
  pageup: `${ESC}[5~`,
  pagedown: `${ESC}[6~`,
  insert: `${ESC}[2~`,
  delete: `${ESC}[3~`,
  f1: `${ESC}OP`,
  f2: `${ESC}OQ`,
  f3: `${ESC}OR`,
  f4: `${ESC}OS`,
  f5: `${ESC}[15~`,
  f6: `${ESC}[17~`,
  f7: `${ESC}[18~`,
  f8: `${ESC}[19~`,
  f9: `${ESC}[20~`,
  f10: `${ESC}[21~`,
  f11: `${ESC}[23~`,
  f12: `${ESC}[24~`,
};

function keySequence(key: unknown, sessionInfo?: ScriptSessionInfo | null): string {
  const normalized = String(key ?? "")
    .trim()
    .toLowerCase();
  const ctrl = /^ctrl[-+]([a-z])$/.exec(normalized);
  if (ctrl) return String.fromCharCode(ctrl[1].charCodeAt(0) - 96);
  if (normalized === "backspace") {
    // 与物理按键处理一致：默认 BS(^H)，仅显式 DEL 的会话发 \x7f。
    return String(sessionInfo?.backspaceSends || "").toUpperCase() === "DEL" ? "\x7f" : "\x08";
  }
  if (Object.hasOwn(KEY_SEQUENCES, normalized)) return KEY_SEQUENCES[normalized];
  throw new TypeError(`press key must be a named key or "ctrl+<letter>", got: ${String(key)}`);
}

type PromptKind = "input" | "confirm" | "alert" | "form";

function normalizePromptArgs(
  messageOrOptions: unknown,
  options?: ScriptPromptOptions | null,
): Record<string, unknown> {
  if (typeof messageOrOptions === "object" && messageOrOptions !== null) {
    return { ...messageOrOptions };
  }
  return { ...(options || {}), message: String(messageOrOptions ?? "") };
}

// 数据文件对话框文案由前端按当前语言提供；options.title 可覆盖默认标题。
function dataFileLabels(titleKey: string, titleOverride?: string) {
  return {
    title: titleOverride || i18n.global.t(titleKey),
    textFilesLabel: i18n.global.t("scripts.fileDialog.textFiles"),
    allFilesLabel: i18n.global.t("scripts.fileDialog.allFiles"),
  };
}

interface PendingBase {
  // 句柄来自 runtime.scope.setTimeout 的数字定时器；未超时的项为 null。
  timer: number | null;
  reject: (reason?: unknown) => void;
}

interface WaitPendingEntry extends PendingBase {
  kind: "wait";
  // 解析值由注册时的 mapMatch 决定，故 resolve 接受 unknown 以外的任意具体 T。
  resolve: (value: any) => void;
  apiName: string;
  label: string;
  pattern?: ScriptPattern;
  patterns?: ScriptPattern[];
  overlap?: number;
  literalMatcher?: LiteralMatcher;
  mapMatch: (match: PatternMatch, before: string) => unknown;
}

interface SleepPendingEntry extends PendingBase {
  kind: "sleep";
  resolve: (value?: void | PromiseLike<void>) => void;
}

interface ReadPendingEntry extends PendingBase {
  kind: "read";
  chunks: string[];
  pausedChars: number;
  resolve: (value: string | PromiseLike<string>) => void;
}

type PendingEntry = WaitPendingEntry | SleepPendingEntry | ReadPendingEntry;

interface WaitEntrySpec {
  apiName: string;
  label: string;
  pattern?: ScriptPattern;
  patterns?: ScriptPattern[];
  mapMatch: (match: PatternMatch, before: string) => unknown;
}

/**
 * 构建脚本可见的 xterm.* API。只依赖注入的 run/context/lifecycle/runtime/log，
 * 不感知运行记录的存储方式（由 scriptRunner 持有）。
 */
export function createScriptApi({
  run,
  context,
  lifecycle,
  runtime,
  log,
}: {
  run: ScriptRunInfo;
  context: ScriptContext;
  lifecycle: ScriptApiLifecycle;
  runtime: ScriptRuntime;
  log: (...args: unknown[]) => void;
}): ScriptHostApi {
  const { setTimeout, clearTimeout } = runtime.scope;
  const filterOutput = createOutputFilter();
  let outputBuffer = "";
  const pending = new Set<PendingEntry>();

  function failPending(error: unknown): void {
    for (const entry of [...pending]) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  lifecycle.failPending = () => failPending(new ScriptStoppedError());
  lifecycle.cleanups.push(lifecycle.failPending);
  lifecycle.cleanups.push(() => cancelScriptPrompts(run.runId));

  function throwIfStopped(): void {
    if (run.aborted || lifecycle.finished) throw new ScriptStoppedError();
  }

  // 统一注册挂起项：到期先摘除再回调；timeoutMs 传 null（或非有限负数）表示永不超时。
  function addPending(entry: PendingEntry, timeoutMs: number | null, onTimeout: () => void): void {
    const timeout = timeoutMs === null ? Number.NaN : Number(timeoutMs);
    if (Number.isFinite(timeout) && timeout >= 0) {
      entry.timer = setTimeout(() => {
        pending.delete(entry);
        onTimeout();
      }, timeout);
    }
    pending.add(entry);
  }

  function appendOutput(rawData: unknown): void {
    const text = filterOutput(rawData);
    if (!text) return;
    outputBuffer += text;
    for (const entry of pending) {
      if (entry.kind === "wait") checkWaiter(entry, text.length);
      if (entry.kind === "read") {
        entry.chunks.push(text);
        // read 的计时也会暂停。长时间暂停时限制额外缓存，避免持续输出耗尽内存。
        if (runtime.paused) {
          entry.pausedChars += text.length;
          if (entry.pausedChars > MAX_OUTPUT_BUFFER_CHARS) {
            entry.chunks = [
              sliceGraphemeSuffix(entry.chunks.join(""), MAX_OUTPUT_BUFFER_CHARS / 2),
            ];
            entry.pausedChars = 0;
          }
        }
      }
    }
    if (outputBuffer.length > MAX_OUTPUT_BUFFER_CHARS) {
      outputBuffer = sliceGraphemeSuffix(outputBuffer, MAX_OUTPUT_BUFFER_CHARS / 2);
    }
  }

  function handleOutput(rawData: unknown): void {
    try {
      appendOutput(rawData);
    } catch (error) {
      lifecycle.failRuntime?.(error);
    }
  }

  const foundBridge = getScriptBridge(context.targetSessionId);
  if (!foundBridge) throw new Error(i18n.global.t("scripts.errors.targetUnavailable"));
  const bridge = foundBridge;
  lifecycle.cleanups.push(bridge.onOutput(handleOutput));

  function checkWaiter(entry: WaitPendingEntry, added = outputBuffer.length): void {
    // 已检查过的字面量只需回看可能跨块的前缀。正则仍需完整上下文。
    const start = Math.max(0, outputBuffer.length - added - (entry.overlap ?? 0));
    const match = entry.patterns
      ? matchEarliest(outputBuffer, entry.patterns, entry.apiName, entry.literalMatcher, start)
      : matchPattern(outputBuffer, entry.pattern, entry.apiName, start);
    if (!match) return;
    clearTimeout(entry.timer);
    pending.delete(entry);
    // before：自上次消费点到本次匹配起点之间收到的输出，expect 系列把它带回给脚本；
    // 随后连同匹配文本一起消费，后续等待不会重复命中同一段输出。
    const before = outputBuffer.slice(0, match.index);
    outputBuffer = outputBuffer.slice(match.index + match.text.length);
    entry.resolve(entry.mapMatch(match, before));
  }

  // 统一的“等待输出匹配”实现：挂起/超时/消费语义只有一套，
  // waitFor/expect/expectAny 只是结果映射（mapMatch）不同。
  function waitOnOutput<T>(
    entryBase: WaitEntrySpec,
    timeoutMs: unknown = DEFAULT_WAIT_TIMEOUT_MS,
    message = "",
  ): Promise<T> {
    throwIfStopped();
    return new Promise<T>((resolve, reject) => {
      const entry: WaitPendingEntry = { kind: "wait", resolve, reject, timer: null, ...entryBase };
      // RegExp 在注册时归一化一次（去掉 g/y，lastIndex 不再漂移），
      // 挂起期间每个输出 chunk 的 checkWaiter 直接复用，不重复编译。
      if (entry.pattern instanceof RegExp) entry.pattern = normalizeRegExp(entry.pattern);
      if (entry.patterns) {
        entry.patterns = entry.patterns.map((pattern) =>
          pattern instanceof RegExp ? normalizeRegExp(pattern) : pattern,
        );
        entry.literalMatcher = buildLiteralMatcher(entry.patterns);
      }
      const patternLength = typeof entry.pattern === "string" ? entry.pattern.length : 1;
      entry.overlap = Math.max(0, (entry.literalMatcher?.maxLength ?? patternLength) - 1);
      const timeout = Number(timeoutMs);
      // timeout<=0 表示永不超时；非有限输入（如 "abc"→NaN）回退默认超时，
      // 避免静默变成永不超时。自定义错误信息优先，缺省走 i18n。
      const effectiveTimeout = Number.isFinite(timeout)
        ? timeout > 0
          ? timeout
          : null
        : DEFAULT_WAIT_TIMEOUT_MS;
      addPending(entry, effectiveTimeout, () =>
        reject(
          new ScriptWaitTimeoutError(
            message ||
              i18n.global.t("scripts.errors.waitTimeout", {
                timeout: effectiveTimeout ?? timeout,
                pattern: entryBase.label,
              }),
            { pattern: entryBase.label, timeout: effectiveTimeout ?? timeout },
          ),
        ),
      );
      try {
        checkWaiter(entry);
      } catch (error) {
        clearTimeout(entry.timer);
        pending.delete(entry);
        reject(error);
      }
    });
  }

  async function waitWithOptions<T>(
    entryBase: WaitEntrySpec,
    timeoutOrOptions?: unknown,
    message?: unknown,
  ): Promise<T> {
    const options = normalizeWaitOptions(timeoutOrOptions, message);
    for (let attempt = 0; ; attempt++) {
      try {
        return await waitOnOutput<T>(entryBase, options.timeoutMs, options.message);
      } catch (error) {
        if (!(error instanceof ScriptWaitTimeoutError)) throw error;
        if (attempt >= options.retryDelays.length) throw error;
      }

      const delay = options.retryDelays[attempt];
      // 延迟期间仍接收输出，迟到的提示符应取消本轮回车。
      if (delay > 0) {
        try {
          return await waitOnOutput<T>(entryBase, delay, options.message);
        } catch (error) {
          if (!(error instanceof ScriptWaitTimeoutError)) throw error;
        }
      }
      if (options.retryInput !== null) await send(options.retryInput);
    }
  }

  function waitForPattern<T>(
    pattern: unknown,
    timeoutOrOptions: unknown,
    message: unknown,
    apiName: string,
    mapMatch: (match: PatternMatch, before: string) => T,
  ): Promise<T> {
    throwIfStopped();
    if (typeof pattern !== "string" && !(pattern instanceof RegExp)) {
      return Promise.reject(new TypeError(`${apiName} pattern must be a string or RegExp`));
    }
    return waitWithOptions<T>(
      { apiName, pattern, label: String(pattern), mapMatch },
      timeoutOrOptions,
      message,
    );
  }

  function waitForPatterns<T>(
    patterns: unknown,
    timeoutOrOptions: unknown,
    message: unknown,
    apiName: string,
    mapMatch: (match: PatternMatch, before: string) => T,
  ): Promise<T> {
    throwIfStopped();
    let list: ScriptPattern[];
    try {
      list = normalizePatterns(patterns, apiName);
    } catch (error) {
      return Promise.reject(error);
    }
    return waitWithOptions<T>(
      { apiName, patterns: list, label: list.map(String).join(" | "), mapMatch },
      timeoutOrOptions,
      message,
    );
  }

  function waitFor(pattern: ScriptPattern, timeoutOrOptions?: unknown, message?: unknown) {
    return waitForPattern(pattern, timeoutOrOptions, message, "waitFor", (match) => match.text);
  }

  // expect：与 waitFor 相同的等待/超时/消费语义，但返回结构化结果
  // { text, groups, before }——groups 为正则捕获组，before 为匹配前收到的输出。
  function expect(pattern: ScriptPattern, timeoutOrOptions?: unknown, message?: unknown) {
    return waitForPattern(pattern, timeoutOrOptions, message, "expect", (match, before) => ({
      text: match.text,
      groups: match.groups,
      before,
    }));
  }

  // expectAny：等待多个模式中的任意一个，index 指明命中第几个模式（从 0 开始）。
  function expectAny(
    patterns: unknown,
    timeoutOrOptions?: unknown,
    message?: unknown,
  ): Promise<ScriptExpectAnyResult> {
    return waitForPatterns(patterns, timeoutOrOptions, message, "expectAny", (match, before) => ({
      index: match.patternIndex ?? 0,
      text: match.text,
      groups: match.groups,
      before,
    }));
  }

  // waitForAny：与 expectAny 共用多模式竞争，结果映射与 waitFor 一致只回匹配文本。
  function waitForAny(
    patterns: unknown,
    timeoutOrOptions?: unknown,
    message?: unknown,
  ): Promise<string> {
    return waitForPatterns(
      patterns,
      timeoutOrOptions,
      message,
      "waitForAny",
      (match) => match.text,
    );
  }

  // 发送与等待共享同一个输出起点：清掉此前未消费的提示，避免旧提示抢在新命令结果前命中。
  async function sendAndExpect(
    cmd: unknown,
    patterns: unknown,
    timeoutOrOptions?: unknown,
    message?: unknown,
  ): Promise<ScriptExpectAnyResult> {
    const list = normalizePatterns(patterns, "sendAndExpect");
    outputBuffer = "";
    await send(`${cmd}\r`);
    return expectAny(list, timeoutOrOptions, message);
  }

  async function runCommand(
    cmd: string,
    options: ScriptRunCommandOptions = {},
  ): Promise<ScriptCommandResult> {
    const prompt = normalizePatterns([options.prompt], "runCommand")[0];
    const more =
      options.more === undefined ? null : normalizePatterns([options.more], "runCommand")[0];
    const maxPages = options.maxPages === undefined ? DEFAULT_MAX_PAGES : Number(options.maxPages);
    if (!Number.isInteger(maxPages) || maxPages < 0) {
      throw new TypeError("runCommand maxPages must be a non-negative integer");
    }
    const moreInput = String(options.moreInput ?? " ");
    const patterns: ScriptPattern[] = more ? [prompt, more] : [prompt];
    const chunks: string[] = [];
    let pages = 0;

    outputBuffer = "";
    await send(`${cmd}\r`);
    for (;;) {
      const hit = await expectAny(patterns, options);
      chunks.push(hit.before);
      if (hit.index === 0) {
        return {
          output: chunks.join(""),
          text: hit.text,
          groups: hit.groups,
          before: hit.before,
          pages,
        };
      }

      pages++;
      if (pages > maxPages) {
        throw new ScriptCommandError(`${cmd} exceeded maxPages (${maxPages})`, String(cmd));
      }
      await send(moreInput);
    }
  }

  function sleep(ms: number): Promise<void> {
    throwIfStopped();
    return new Promise<void>((resolve, reject) => {
      const entry: SleepPendingEntry = { kind: "sleep", resolve, reject, timer: null };
      addPending(entry, Math.max(0, Number(ms) || 0), resolve);
    });
  }

  function read(timeoutMs = 1000): Promise<string> {
    throwIfStopped();
    return new Promise<string>((resolve, reject) => {
      const entry: ReadPendingEntry = {
        kind: "read",
        chunks: [],
        pausedChars: 0,
        resolve,
        reject,
        timer: null,
      };
      addPending(entry, Math.max(0, Number(timeoutMs) || 0), () => resolve(entry.chunks.join("")));
    });
  }

  async function send(data: unknown): Promise<void> {
    // 分页和重试会在 API 内部再次发送，暂停期间也必须拦住这些输入。
    while (runtime.paused) await runtime.paused;
    throwIfStopped();
    // 经 ScriptBridgeAddon 走 xterm input，等同人工输入：前端回显 + 正常链路发往后端。
    if (!bridge.send(String(data ?? ""))) {
      throw new Error(i18n.global.t("scripts.errors.targetUnavailable"));
    }
  }

  function getScreen(): string {
    throwIfStopped();
    return bridge.getScreenText();
  }

  // 读取整个终端缓冲区（滚动回退 + 当前屏幕）的既有文本，只读、无 UI 副作用。
  function getBuffer(): string {
    throwIfStopped();
    return bridge.getBufferText();
  }

  // 在缓冲区既有内容中逐行检索；字符串按子串匹配，RegExp 按行 test。
  // 返回 { count, matches: [{ line, text }] }，line 为 1 起始的全缓冲区行号，
  // matches 截断到 MAX_BUFFER_SEARCH_MATCHES 条，count 始终是命中总行数。
  function searchBuffer(pattern: unknown): ScriptBufferSearchResult {
    throwIfStopped();
    if (typeof pattern !== "string" && !(pattern instanceof RegExp)) {
      throw new TypeError("searchBuffer pattern must be a string or RegExp");
    }
    const regex = pattern instanceof RegExp ? normalizeRegExp(pattern) : null;
    const literal = typeof pattern === "string" ? pattern : "";
    const matches: Array<{ line: number; text: string }> = [];
    const buffer: string = bridge.getBufferText();
    let count = 0;
    let lineStart = 0;
    let lineNumber = 1;
    while (lineStart <= buffer.length) {
      const newlineIndex = buffer.indexOf("\n", lineStart);
      const lineEnd = newlineIndex < 0 ? buffer.length : newlineIndex;
      const text = buffer.slice(lineStart, lineEnd);
      if (regex ? regex.test(text) : text.includes(literal)) {
        count += 1;
        if (matches.length < MAX_BUFFER_SEARCH_MATCHES) {
          matches.push({ line: lineNumber, text });
        }
      }
      if (newlineIndex < 0) break;
      lineStart = newlineIndex + 1;
      lineNumber += 1;
    }
    return { count, matches };
  }

  function requireRecordingBridge() {
    const recording = getRecordingBridge();
    if (!recording) throw new Error(i18n.global.t("scripts.errors.recordingUnavailable"));
    return recording;
  }

  function requireSessionControlBridge() {
    const control = getSessionControlBridge();
    if (!control) throw new Error(i18n.global.t("scripts.errors.sessionControlUnavailable"));
    return control;
  }

  function requireCapability(capability: string): void {
    if (context.sessionInfo?.capabilities?.[capability] !== true) {
      throw new ScriptCapabilityError(
        capability,
        i18n.global.t("scripts.errors.capabilityUnavailable", { capability }),
      );
    }
  }

  // 串口波特率重检：等同工具栏"重新检测波特率"按钮（检测期间终端输入被屏蔽）；
  // 仅串口会话可用，返回 { serialPort, baudRate, confirmed }。
  async function redetectBaudRate(): Promise<unknown> {
    throwIfStopped();
    requireCapability("serialBaudDetection");
    const result = await requireSessionControlBridge().redetectBaudRate(context.targetSessionId);
    throwIfStopped();
    return result;
  }

  // 开启会话记录：写入路径由用户在原生保存对话框中选定，脚本无法指定。
  async function startRecording(): Promise<string> {
    throwIfStopped();
    const recording = requireRecordingBridge();
    const path = await recording.start(context.targetSessionId);
    // 对话框悬停期间脚本被停止：回滚刚开始的记录，避免遗留孤儿记录。
    if (run.aborted) {
      if (path) await recording.stop(context.targetSessionId).catch(() => {});
      throw new ScriptStoppedError();
    }
    // 与 input/form/文件对话框一致：用户取消保存对话框 = 取消脚本执行。
    if (!path) throw new ScriptStoppedError();
    return path;
  }

  // 停止会话记录：冲刷并收尾文件，返回写入路径；本就没有记录时返回空串。
  async function stopRecording(): Promise<string> {
    throwIfStopped();
    const path = await requireRecordingBridge().stop(context.targetSessionId);
    throwIfStopped();
    return path;
  }

  async function prompt(
    kind: PromptKind,
    messageOrOptions?: unknown,
    options?: ScriptPromptOptions | null,
  ): Promise<unknown> {
    throwIfStopped();
    const value = await requestScriptPrompt({
      kind,
      runId: run.runId,
      scriptName: run.scriptName,
      ...normalizePromptArgs(messageOrOptions, options),
    });
    // 取消输入/表单视为取消脚本执行；confirm 的取消是否定回答（false），不终止。
    if (value === null && kind !== "confirm") throw new ScriptStoppedError();
    throwIfStopped();
    return value;
  }

  // 需要用户在原生对话框中授权的操作统一入口：前后检查停止状态；
  // 与 input/form 弹窗一致——用户取消对话框 = 取消脚本执行。
  async function withUserConsent<T>(operation: () => Promise<T>): Promise<T> {
    throwIfStopped();
    const result = await operation();
    throwIfStopped();
    if (!result) throw new ScriptStoppedError();
    return result;
  }

  // 读取本地数据文件：路径由用户在原生对话框中选定，脚本只拿到文本内容。
  async function readData(options: ScriptFileOptions = {}): Promise<string> {
    const result = await withUserConsent(() =>
      readDataFile(dataFileLabels("scripts.fileDialog.readDataTitle", options?.title)),
    );
    return (result as { content: string }).content;
  }

  // 保存数据到本地文件：脚本只提供建议文件名与文本内容，写入路径由用户决定。
  async function saveData(data: unknown, options: ScriptFileOptions = {}): Promise<unknown> {
    const fileName = String(options?.fileName || "data.txt").replace(/[\\/:*?"<>|]/g, "_");
    return withUserConsent(() =>
      writeDataFile(
        fileName,
        String(data ?? ""),
        dataFileLabels("scripts.fileDialog.saveDataTitle", options?.title),
      ),
    );
  }

  // 暂停时仍接收并匹配设备输出，但不启动新操作，也不把结果交回脚本。
  async function invoke<A extends unknown[], R>(
    operation: (...args: A) => R,
    args: A,
  ): Promise<Awaited<R>> {
    while (runtime.paused) await runtime.paused;
    throwIfStopped();
    try {
      return await operation(...args);
    } finally {
      while (runtime.paused) await runtime.paused;
      throwIfStopped();
    }
  }

  const task =
    <A extends unknown[], R>(operation: (...args: A) => R) =>
    (...args: A): Promise<Awaited<R>> =>
      runtime.trackTask(invoke(operation, args));

  return {
    send: task(send),
    sendLine: task((text: unknown = "") => send(`${text}\r`)),
    waitFor: task(waitFor),
    expect: task(expect),
    expectAny: task(expectAny),
    sendAndExpect: task(sendAndExpect),
    runCommand: task(runCommand),
    press: task((key: unknown) => send(keySequence(key, context.sessionInfo))),
    waitForAny: task(waitForAny),
    read: task(read),
    getScreen,
    getBuffer,
    searchBuffer,
    startRecording: task(startRecording),
    stopRecording: task(stopRecording),
    isRecording: () => getRecordingBridge()?.isActive(context.targetSessionId) === true,
    redetectBaudRate: task(redetectBaudRate),
    sleep: task(sleep),
    input: task((message?: unknown, options?: ScriptPromptOptions) =>
      prompt("input", message, options),
    ),
    confirm: task(
      async (message?: unknown, options?: ScriptPromptOptions) =>
        (await prompt("confirm", message, options)) === true,
    ),
    alert: task((message?: unknown, options?: ScriptPromptOptions) =>
      prompt("alert", message, options),
    ),
    form: task((options: ScriptPromptOptions) => prompt("form", options)),
    readFile: task(readData),
    saveFile: task(saveData),
    log: (...args: unknown[]) => log(...args),
    // 会话元数据：仅暴露非敏感连接信息（协议/地址/端口/用户名），便于脚本
    // 按设备类型分支；密码、私钥等凭证绝不进入脚本作用域。
    session: Object.freeze({
      id: context.targetSessionId,
      label: context.targetLabel,
      protocol: String(context.sessionInfo?.protocol || ""),
      host: String(context.sessionInfo?.host || ""),
      port: context.sessionInfo?.port ?? "",
      username: String(context.sessionInfo?.username || ""),
      backspaceSends: String(context.sessionInfo?.backspaceSends || ""),
      capabilities: Object.freeze({ ...(context.sessionInfo?.capabilities || {}) }),
    }),
    requireCapability: task((capability: unknown) => {
      requireCapability(String(capability || ""));
      return true;
    }),
  };
}
