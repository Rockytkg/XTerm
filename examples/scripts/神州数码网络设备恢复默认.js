// ==XTermScript==
// @name        网络设备恢复出厂重置
// @author      网络运维组
// @description 自动以 admin/admin 登录并进入特权模式，过滤控制台日志干扰并自动应答设备确认，完成各型号恢复出厂重置（全程无弹窗确认）。
// @homepage    https://github.com/Rockytkg/XTerm
// @updateURL   https://raw.githubusercontent.com/Rockytkg/XTerm/main/examples/scripts/%E7%A5%9E%E5%B7%9E%E6%95%B0%E7%A0%81%E7%BD%91%E7%BB%9C%E8%AE%BE%E5%A4%87%E6%81%A2%E5%A4%8D%E9%BB%98%E8%AE%A4.js
// @version     7.0.1
// ==/XTermScript==

/* global xterm */

const DEVICES = {
  switch: {
    label: "交换机（CS6200）",
    patterns: [/\bCS[-_ ]?6200(?!\d)/i],
    plan: "set default → write → 仅保留 nos.img 并删除其余文件 → reload",
    keep: ["nos.img"],
    targets: [],
  },
  ac: {
    label: "无线 AC（DCWS-6028）",
    patterns: [/\bDCWS[-_ ]?6028(?!\d)/i],
    plan: "set default → write → reload",
    targets: [],
  },
  fw: {
    label: "防火墙（N3002/DCFW-1800）",
    patterns: [/\bN[-_ ]?3002(?!\d)/i, /\bDCFW[-_ ]?1800(?!\d)/i],
    plan: "unset all → 自动确认恢复出厂",
    targets: [],
  },
  router: {
    label: "路由器（DCR-2855）",
    patterns: [/\bDCR[-_ ]?2855(?!\d)/i],
    plan: "删除 startup-config → 复查 → reboot",
    targets: ["startup-config"],
  },
};

const LOGIN_USER = "admin";
const LOGIN_PASSWORD = "admin";
// 默认先尝试 admin；部分设备 Enable 密码为空，失败后再补发空密码。
const ENABLE_PASSWORDS = ["admin", ""];
const PROMPT_TIMEOUT = 15000;
const CHANGE_TIMEOUT = 20000;
const MAX_LOGIN_STEPS = 30;

const LINE_BREAK = "(?:\\r\\n|\\r|\\n)";
const MORE_PATTERN = /-{2,}[ \t]*more[ \t]*-{2,}/i;

// 去掉串口/终端残留控制字符；保留 TAB、CR、LF 供后续按行/列解析。
function stripControl(value) {
  const text = String(value ?? "");
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) {
      result += text[index];
    }
  }
  return result;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function linePattern(body, flags = "") {
  return new RegExp("(?:^|" + LINE_BREAK + ")[ \\t]*" + body + "[ \\t]*(?=\\r|\\n|$)", flags);
}

function promptPattern(token) {
  return new RegExp(
    "(?:^|" + LINE_BREAK + ")[ \\t]*(" + escapeRegExp(token) + ")[ \\t]*(?=\\r|\\n|$)",
  );
}

const STATE_PATTERNS = [
  linePattern("(?:username|user[ \\t]*name|login(?:[ \\t]+as)?|user)[ \\t]*[:：]", "i"),
  linePattern(
    "(?:(?:please[ \\t]+)?(?:enter[ \\t]+)?(?:password|passwd)|请?(?:输入)?密码)[ \\t]*[:：]",
    "i",
  ),
  linePattern("([A-Za-z0-9_][A-Za-z0-9_.:/-]*)#"),
  linePattern("([A-Za-z0-9_][A-Za-z0-9_.:/-]*)>"),
  linePattern("(?:please[ \\t]+)?press[ \\t]+(?:any[ \\t]+key|enter|return)[^\\r\\n]*", "i"),
];

const YES_NO_QUESTION = new RegExp(
  "(?:^|" +
    LINE_BREAK +
    ")[ \\t]*(?:[^\\r\\n]*?[ \\t:：[(])?(?:y(?:es)?[ \\t]*\\/[ \\t]*n(?:o)?)[ \\t]*[\\])]?[ \\t]*[=:：?？>]*[ \\t]*(?=\\r|\\n|$)",
  "i",
);

const CONFIRM_QUESTION = new RegExp(
  "(?:^|" +
    LINE_BREAK +
    ")[ \\t]*[^\\r\\n]*(?:\\[[ \\t]*(?:confirm|确定)[ \\t]*\\]|(?:please[ \\t]+)?confirm[ \\t]*(?:\\?|[:：]))[ \\t]*[=:：?？>]*[ \\t]*(?=\\r|\\n|$)",
  "i",
);

const SCREEN_USERNAME = /^(?:username|user[ \t]*name|login(?:[ \t]+as)?|user)[ \t]*[:：]?$/i;
const SCREEN_PASSWORD =
  /^(?:(?:please[ \t]+)?(?:enter[ \t]+)?(?:password|passwd)|请?(?:输入)?密码)[ \t]*[:：]?$/i;
const SCREEN_PROMPT = /^([A-Za-z0-9_][A-Za-z0-9_.:/-]*)([#>])$/;
const SCREEN_PRESS = /^(?:please[ \t]+)?press[ \t]+(?:any[ \t]+key|enter|return)/i;

const LOG_LINE_PATTERNS = [
  /^<\d{1,3}>/,
  /^\*?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[ \t]+\d{1,2}[ \t]+(?:\d{4}[ \t]+)?\d{1,2}:\d{2}:\d{2}/i,
  /^\[?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}[ T]\d{1,2}:\d{2}:\d{2}/,
  /^\[?\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\]?(?:[ \t:]|$)/,
  /^%+[A-Za-z][A-Za-z0-9_.-]*-\d-[A-Za-z0-9_.-]+:/,
  /^%[A-Z][A-Z0-9_-]*:/,
  /^[A-Z][A-Z0-9_.-]*-\d-[A-Z0-9_.-]+:/,
  /^\[(?:TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRIT|ALERT|EMERG)\]/i,
];

const LOG_OR_ERROR_PREFIX =
  /^%+\s*(?:error|invalid|incomplete|unrecognized|unknown|ambiguous|failed|failure|denied|sorry|wrong|bad|not[ \t]+|no[ \t]+|cannot|can't|unable|aborted|cancel|permission|access|command|syntax|missing|unsupported)/i;

const FAILURE_START =
  /^(?:%+\s*)?(?:error\b|fail(?:ed|ure)?\b|denied\b|invalid\b|incomplete\b|unrecognized\b|ambiguous\b|unknown\b|wrong\b|bad\b|sorry\b|aborted\b|cancell?ed\b|not[ \t]+found\b|no[ \t]+such\b|cannot\b|unable\b|permission[ \t]+denied\b|access[ \t]+denied\b)/i;
const FAILURE_PHRASE =
  /\b(?:unrecognized|incomplete|ambiguous|invalid)[ \t]+(?:command|input|syntax|parameter|argument|option|keyword|interface|value|file)\b|\b(?:command|operation|execution|request|config(?:uration)?|file|write|save|delete|reload|reboot|reset|login|authentication)[ \t]+[A-Za-z0-9_ -]{0,24}?(?:failed|failure|rejected|denied|not[ \t]+allowed|not[ \t]+supported)\b|\b(?:failed|unable)[ \t]+to[ \t]+\w+|\b(?:permission|access)[ \t]+denied\b|\b(?:not[ \t]+found|no[ \t]+such[ \t]+file|does[ \t]+not[ \t]+exist|not[ \t]+permitted)\b|错误|失败|无效|不支持|不存在|拒绝/i;

function isLogLine(line) {
  const s = stripControl(line).trim();
  if (!s) return false;
  // "% Error" / "% Invalid" 是命令报错，不是异步日志。
  if (LOG_OR_ERROR_PREFIX.test(s)) return false;
  if (LOG_LINE_PATTERNS.some((pattern) => pattern.test(s))) return true;
  if (/^%+\s*/.test(s)) {
    const rest = s.replace(/^%+\s*/, "");
    if (LOG_LINE_PATTERNS.some((pattern) => pattern.test(rest))) return true;
    // DCN 控制台异步日志常以 % 开头；已排除上面的 % Error/% Invalid 等命令报错。
    return true;
  }
  return false;
}

function findFailure(lines) {
  return lines.find((line) => FAILURE_START.test(line) || FAILURE_PHRASE.test(line)) || "";
}

function cleanLines(cmd, text, expected = "") {
  const lines = [];
  for (const raw of String(text ?? "").split(/\r\n|\r|\n/)) {
    const line = stripControl(raw).trim();
    if (!line) continue;
    if (isLogLine(line)) continue;
    if (MORE_PATTERN.test(line)) continue;
    if (expected && line === expected) continue;
    if (
      cmd &&
      (line === cmd || (expected && (line === expected + cmd || line === expected + " " + cmd)))
    ) {
      continue;
    }
    lines.push(line);
  }
  return lines;
}

function checked(cmd, output, expected) {
  const lines = cleanLines(cmd, output, expected);
  const error = findFailure(lines);
  if (error) throw new Error(cmd + " 失败，" + error.slice(0, 160));
  return lines;
}

function matchedLine(text) {
  const parts = String(text ?? "")
    .split(/\r\n|\r|\n/)
    .map((line) => stripControl(line).trim())
    .filter(Boolean);
  return parts[parts.length - 1] || "";
}

async function waitClean(patterns, timeout, initial) {
  let pending = "";
  let shouldSend = initial !== undefined;
  for (;;) {
    let hit;
    if (shouldSend) {
      shouldSend = false;
      hit = await xterm.sendAndExpect(initial, patterns, timeout);
    } else {
      hit = await xterm.expectAny(patterns, timeout);
    }
    // 极少数异步日志可能碰巧形如确认提示，把它当噪声吞掉继续等。
    if (isLogLine(matchedLine(hit.text))) {
      pending += hit.before + hit.text;
      continue;
    }
    return { ...hit, before: pending + hit.before };
  }
}

function detectState(text) {
  const lines = String(text ?? "").split(/\r\n|\r|\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = stripControl(lines[index]).trim();
    if (!line) continue;
    if (isLogLine(line)) continue;
    if (MORE_PATTERN.test(line)) continue;
    if (SCREEN_USERNAME.test(line)) return { kind: "username" };
    if (SCREEN_PASSWORD.test(line)) return { kind: "password" };
    const match = SCREEN_PROMPT.exec(line);
    if (match) {
      return { kind: match[2] === "#" ? "priv" : "user", token: match[1] + match[2] };
    }
    if (SCREEN_PRESS.test(line)) return { kind: "press" };
    return { kind: "unknown", line: line.slice(0, 120) };
  }
  return { kind: "empty" };
}

function stateFromHit(hit) {
  if (hit.index === 0) return { kind: "username" };
  if (hit.index === 1) return { kind: "password" };
  if (hit.index === 2) return { kind: "priv", token: hit.groups[0] + "#" };
  if (hit.index === 3) return { kind: "user", token: hit.groups[0] + ">" };
  return { kind: "press" };
}

async function sendState(input, timeout = PROMPT_TIMEOUT) {
  const hit = await waitClean(STATE_PATTERNS, timeout, input);
  const state = stateFromHit(hit);
  state.before = hit.before;
  return state;
}

function outputSummary(text) {
  const lines = cleanLines("", text, "");
  return (findFailure(lines) || lines.slice(-2).join(" | ") || "").slice(0, 200);
}

async function reachPrivileged() {
  let state = detectState(await xterm.getScreen());
  const initialDetail = state.token || state.line || "";
  xterm.log("会话初始状态：", state.kind + (initialDetail ? " " + initialDetail : ""));

  let loginTries = 0;
  let enableTries = 0;
  let enablePasswordIndex = 0;
  let wakeTries = 0;
  let purpose = null;
  let lastOutput = "";

  for (let step = 0; step < MAX_LOGIN_STEPS; step += 1) {
    if (state.kind === "priv") return state.token;

    if (state.kind === "username") {
      if (loginTries >= 5) {
        throw new Error(
          "自动登录失败，请检查设备账号或控制台状态" + (lastOutput ? "：" + lastOutput : ""),
        );
      }
      loginTries += 1;
      xterm.log("自动登录：输入用户名", LOGIN_USER);
      const next = await sendState(LOGIN_USER);
      lastOutput = outputSummary(next.before) || lastOutput;
      state = next;
      purpose = state.kind === "password" ? "login" : null;
      continue;
    }

    if (state.kind === "password") {
      if (purpose === "enable") {
        if (enablePasswordIndex >= ENABLE_PASSWORDS.length) {
          throw new Error(
            "进入特权模式失败，请检查 Enable 密码" + (lastOutput ? "：" + lastOutput : ""),
          );
        }
        const password = ENABLE_PASSWORDS[enablePasswordIndex];
        enablePasswordIndex += 1;
        xterm.log("特权密码应答：第", enablePasswordIndex, "次尝试");
        const next = await sendState(password);
        lastOutput = outputSummary(next.before) || lastOutput;
        state = next;
        if (state.kind === "user" || state.kind === "username" || state.kind === "priv") {
          purpose = null;
        }
        continue;
      }

      if (loginTries >= 5) {
        throw new Error(
          "自动登录失败，请检查 admin/admin 或控制台状态" + (lastOutput ? "：" + lastOutput : ""),
        );
      }
      loginTries += 1;
      xterm.log("自动登录：应答密码");
      const next = await sendState(LOGIN_PASSWORD);
      lastOutput = outputSummary(next.before) || lastOutput;
      state = next;
      purpose = state.kind === "password" ? "login" : null;
      continue;
    }

    if (state.kind === "user") {
      if (enableTries >= 4) {
        throw new Error(
          "进入特权模式失败，请检查 enable 命令或密码" + (lastOutput ? "：" + lastOutput : ""),
        );
      }
      enableTries += 1;
      xterm.log("进入特权模式：执行 enable");
      const next = await sendState("enable");
      const failure = findFailure(cleanLines("", next.before, ""));
      lastOutput = failure || outputSummary(next.before) || lastOutput;
      state = next;
      if (failure) throw new Error("enable 失败，" + failure.slice(0, 160));
      purpose = state.kind === "password" ? "enable" : null;
      continue;
    }

    if (wakeTries >= 6) {
      throw new Error(
        "无法识别控制台状态" +
          (state.line ? "：" + state.line : "") +
          (lastOutput ? "（最近输出：" + lastOutput + "）" : ""),
      );
    }
    wakeTries += 1;
    if (state.kind === "press") xterm.log("按回车继续启动流程");
    else if (state.kind === "unknown") xterm.log("忽略非提示行并重试：", state.line);
    else xterm.log("发送回车唤醒控制台");
    const next = await sendState("");
    lastOutput = outputSummary(next.before) || lastOutput;
    state = next;
    purpose = state.kind === "password" ? "login" : null;
  }

  throw new Error("自动登录或进入特权模式步骤过多，已停止");
}

async function query(cmd, expected) {
  const result = await xterm.runCommand(cmd, {
    prompt: promptPattern(expected),
    more: MORE_PATTERN,
    moreInput: " ",
    maxPages: 100,
    timeout: PROMPT_TIMEOUT,
  });
  const matched = result.groups?.[0] || result.text.replace(/^[\r\n]+/, "").trim();
  if (matched !== expected) throw new Error("提示符变化，请重新核对会话");
  const lines = checked(cmd, result.output, expected);
  if (!lines.length) throw new Error(cmd + " 未返回有效内容");
  return lines;
}

async function identify(expected) {
  const lines = await query("show version", expected);
  const matches = Object.values(DEVICES).filter((device) =>
    lines.some((line) => device.patterns.some((pattern) => pattern.test(line))),
  );
  if (matches.length !== 1) throw new Error("无法唯一识别型号，请核对 show version 输出");
  return matches[0];
}

function isTimeoutError(error) {
  return (
    error?.code === "SCRIPT_WAIT_TIMEOUT" || /超时|timeout/i.test(String(error?.message || error))
  );
}

function answerForQuestion(kind, questionLine, save) {
  // kind: 1 = y/n 或 yes/no，2 = [confirm] / Confirm?
  if (kind === 2) return save ? "n" : "";
  const fullWords = /yes[ \t]*\/[ \t]*no/i.test(questionLine);
  if (save) return fullWords ? "no" : "n";
  return fullWords ? "yes" : "y";
}

// 自动应答所有设备确认提示（含保存询问与重启/删除确认），不再向用户二次确认。
async function change(cmd, expected, final = false) {
  const patterns = [promptPattern(expected), YES_NO_QUESTION, CONFIRM_QUESTION];
  xterm.log("→", cmd);
  let hit = await waitClean(patterns, CHANGE_TIMEOUT, cmd);
  let answered = false;

  for (let round = 0; ; round += 1) {
    if (hit.index === 0) {
      checked(cmd, hit.before, expected);
      if (hit.groups[0] !== expected) throw new Error("提示符变化，请检查设备");
      if (final && !answered) xterm.log("命令已返回提示符，未见确认提示");
      return;
    }

    const lines = checked(cmd, hit.before, expected);
    if (round >= 8) throw new Error(cmd + " 确认次数过多");
    const questionLine = matchedLine(hit.text);
    const context = lines.slice(-3).concat(questionLine).join(" ");
    const save = final && /\b(?:save|saving|overwrite)\b|保存|覆盖/i.test(context);
    const answer = answerForQuestion(hit.index, questionLine, save);
    xterm.log("自动应答确认：", questionLine, "→", answer === "" ? "<回车>" : answer);

    // 重启/恢复出厂类最终命令：发送最终确认后设备会立即重启或断开，无需再等提示符。
    if (final && !save && (cmd !== "unset all" || round >= 1)) {
      await xterm.sendLine(answer);
      xterm.log("已发送最终确认，重置命令已下发");
      return;
    }

    answered = true;
    try {
      hit = await waitClean(patterns, CHANGE_TIMEOUT, answer);
    } catch (error) {
      if (final && answered && isTimeoutError(error)) {
        xterm.log("确认后等待提示符超时，设备可能正在重启或已断开");
        return;
      }
      throw error;
    }
  }
}

const FILE_PERMISSION = /^[-dl][rwxst-]{2,}$/i;
const SIZE_TOKEN = /^\d+(?:\.\d+)?[KMGTP]?B?$/i;
const WEEKDAY_OR_MONTH =
  /^(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)$/i;
const FILENAME_BODY = /^[A-Za-z0-9_~@()+=-][A-Za-z0-9_.~@()+-]*$/;
const FILENAME_WITH_EXT = /\.[A-Za-z][A-Za-z0-9_-]*$/;

function normalizeFileName(token) {
  let name = String(token ?? "")
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!name) return "";
  name = name.replace(/^.*[\\/]/, "");
  name = name.replace(/^[A-Za-z][A-Za-z0-9_-]*:(?=[^:\\/])/, "");
  if (!FILENAME_BODY.test(name)) return "";
  if (!/[A-Za-z]/.test(name)) return "";
  if (SIZE_TOKEN.test(name) || WEEKDAY_OR_MONTH.test(name)) return "";
  if (/^\d{1,4}[-/.:]\d/.test(name)) return "";
  return name;
}

// 从 dir/show flash 的表格行中提取真实文件名，避免把权限、大小、日期和描述当文件删除。
function extractFileNames(lines) {
  const result = [];
  const seen = new Set();
  const add = (token, allowNoExt) => {
    const name = normalizeFileName(token);
    if (!name) return;
    const hasExt = FILENAME_WITH_EXT.test(name);
    if (!hasExt && !allowNoExt) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(name);
  };
  for (const line of lines) {
    const tokens = String(line).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    // 目录条目（d 开头权限）不按普通文件删除。
    if (/^d[rwxst-]{2,}$/i.test(tokens[0])) continue;
    if (FILE_PERMISSION.test(tokens[0]) && tokens[1] && SIZE_TOKEN.test(tokens[1])) {
      if (tokens[2]) add(tokens[2], true);
    }
    for (const token of tokens) add(token, false);
  }
  return result;
}

async function cleanFiles(device, expected) {
  const listLines = async () => {
    // 不同 DCNOS 版本文件列表命令不同：优先 dir，失败后尝试 show flash。
    let lines;
    let lastError;
    for (const cmd of ["dir", "show flash"]) {
      try {
        lines = await query(cmd, expected);
        break;
      } catch (error) {
        if (error?.code === "SCRIPT_STOPPED") throw error;
        lastError = error;
      }
    }
    if (!lines) throw lastError;
    return lines;
  };
  const listTokens = async () =>
    (await listLines())
      .join(" ")
      .split(/[\s/\\,;]+/)
      .map((token) => token.replace(/^["']|["']$/g, "").trim())
      .filter(Boolean);
  const findTargets = (tokens) => {
    const found = [];
    for (const target of device.targets) {
      const actual = tokens.find((token) => token.toLowerCase() === target.toLowerCase());
      if (actual && !found.includes(actual)) found.push(actual);
    }
    return found;
  };

  if (device.keep?.length) {
    const keep = new Set(device.keep.map((name) => name.toLowerCase()));
    const listRemovable = async () => {
      const files = extractFileNames(await listLines());
      if (!files.length) throw new Error("未找到可识别的闪存文件列表，请核对目录");
      return files.filter((name) => !keep.has(name.toLowerCase()));
    };
    const found = await listRemovable();
    for (const name of found) await change("delete " + name, expected);
    const remaining = await listRemovable();
    if (remaining.length) throw new Error("文件仍存在，停止重启 " + remaining.join(", "));
    return;
  }

  const found = findTargets(await listTokens());
  if (!found.length) throw new Error("未找到预期启动或日志文件，请核对目录");
  for (const name of found) await change("delete " + name, expected);
  const remaining = findTargets(await listTokens());
  if (remaining.length) throw new Error("文件仍存在，停止重启 " + remaining.join(", "));
}

async function main() {
  const { label, host, port } = xterm.session;
  xterm.log("开始自动恢复默认：", label || host || port);
  const expected = await reachPrivileged();
  xterm.log("已进入特权模式：", expected);
  const device = await identify(expected);
  xterm.log("识别设备：", device.label, "计划：", device.plan);

  if (device === DEVICES.fw) {
    await change("unset all", expected, true);
  } else {
    if (device !== DEVICES.router) {
      await change("set default", expected);
      await change("write", expected);
    }
    if (device.keep?.length || device.targets.length) await cleanFiles(device, expected);
    await change(device === DEVICES.router ? "reboot" : "reload", expected, true);
  }
  xterm.log("恢复默认流程已完成：", device.label, expected);
}

await main();
