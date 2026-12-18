// ==XTermScript==
// @name        网络设备恢复出厂重置
// @author      网络运维组
// @description 自动以 admin/admin 登录并进入特权模式，过滤控制台日志干扰并自动应答设备确认，完成各型号恢复出厂重置（全程无弹窗确认）。
// @homepage    https://github.com/Rockytkg/XTerm
// @updateURL   https://raw.githubusercontent.com/Rockytkg/XTerm/main/examples/scripts/%E7%A5%9E%E5%B7%9E%E6%95%B0%E7%A0%81%E7%BD%91%E7%BB%9C%E8%AE%BE%E5%A4%87%E6%81%A2%E5%A4%8D%E9%BB%98%E8%AE%A4.js
// @version     7.1.1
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
const ENABLE_PASSWORD = "admin";
const PROMPT_TIMEOUT = 15000;
const CHANGE_TIMEOUT = 20000;
const MAX_LOGIN_STEPS = 30;

const LINE_BREAK = "(?:\\r\\n|\\r|\\n)";
const MORE_PATTERN = /-{2,}[ \t]*more[ \t]*-{2,}/i;

// 去掉串口/终端残留控制字符；保留 TAB、CR、LF 供后续按行/列解析。
function stripControl(value) {
  const text = String(value ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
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
  const deadline = Date.now() + timeout;
  let pending = "";
  let shouldSend = initial !== undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("等待有效提示超时");
    let hit;
    if (shouldSend) {
      shouldSend = false;
      hit = await xterm.sendAndExpect(initial, patterns, remaining);
    } else {
      hit = await xterm.expectAny(patterns, remaining);
    }
    // 极少数异步日志可能碰巧形如确认提示，把它当噪声吞掉继续等。
    if (isLogLine(matchedLine(hit.text))) {
      pending += hit.before;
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
    if (MORE_PATTERN.test(line)) return { kind: "unknown" };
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

async function reachPrivileged() {
  let state = detectState(await xterm.getScreen());
  const initialDetail = state.token || "";
  xterm.log("会话初始状态：", state.kind + (initialDetail ? " " + initialDetail : ""));

  let sentUsername = false;
  let sentPassword = false;
  let sentEnable = false;
  let sentEnablePassword = false;
  let woke = false;

  for (let step = 0; step < MAX_LOGIN_STEPS; step += 1) {
    if (state.kind === "priv") return state.token;
    let input;
    switch (state.kind) {
      case "username":
        if (sentUsername || sentPassword || sentEnable) {
          throw new Error("设备再次要求用户名，已停止重复输入，请检查登录状态");
        }
        sentUsername = true;
        input = LOGIN_USER;
        break;
      case "password":
        if (sentEnable) {
          if (sentEnablePassword) throw new Error("设备再次要求特权密码，已停止");
          sentEnablePassword = true;
          input = ENABLE_PASSWORD;
        } else {
          if (sentPassword) throw new Error("设备再次要求登录密码，已停止");
          sentPassword = true;
          input = LOGIN_PASSWORD;
        }
        break;
      case "user":
        if (sentEnable) throw new Error("未进入特权模式，已停止");
        sentEnable = true;
        input = "enable";
        break;
      case "empty":
      case "press":
        if (woke || sentUsername || sentPassword || sentEnable) {
          throw new Error("控制台状态发生变化，已停止发送回车");
        }
        woke = true;
        input = "";
        break;
      default:
        throw new Error("当前行不是可识别的提示符，请检查控制台");
    }
    state = await sendState(input);
    // 回显可能包含敏感输入，只报告阶段，不记录原文。
    if (findFailure(cleanLines("", state.before))) {
      throw new Error(sentEnable ? "进入特权模式失败" : "设备返回登录错误，已停止");
    }
  }
  throw new Error("登录步骤过多，已停止");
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
  // 型号字段优先。明确列出未知型号时，不能用其它行的版本信息代替。
  const fields = lines
    .map((line) =>
      /^(?:(?:device|product|hardware|system|chassis)\s+)?(?:model(?:\s+(?:name|number|no\.?))?|product name|device type|设备型号|产品型号|型号)\s*[:：=]\s*(.*)$/i.exec(line),
    )
    .filter(Boolean);
  const candidates = fields.length
    ? fields.map((match) => match[1])
    : lines.filter((line) => !/\b(?:image|bootfile|filename|hostname|uptime|neighbor|supported)\b/i.test(line));
  const matches = new Set();
  for (const line of candidates) {
    const value = line.replace(/^(?:(?:DCN|Digital China|神州数码)\s+)?(?:(?:switch|router|firewall|AC)\s+)?/i, "");
    const devices = Object.values(DEVICES).filter((device) =>
      device.patterns.some((pattern) => {
        const match = pattern.exec(value);
        if (match?.index !== 0) return false;
        const suffix = value.slice(match[0].length);
        return /^(?:[A-Z]{1,3})?(?:[-_][A-Z0-9]+)*(?=$|[\s,(，])/i.test(suffix);
      }),
    );
    if (fields.length && !devices.length) throw new Error("型号字段无法识别，请核对 show version 输出");
    if (!devices.length) continue;
    for (const device of Object.values(DEVICES)) {
      if (device.patterns.some((pattern) => pattern.test(value))) matches.add(device);
    }
  }
  if (matches.size !== 1) throw new Error("无法唯一识别型号，请核对 show version 输出");
  return [...matches][0];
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
      if (final && !save && isTimeoutError(error)) {
        xterm.log("确认后等待提示符超时，设备可能正在重启或已断开");
        return;
      }
      throw error;
    }
  }
}

// 只接受完整文件行，避免从目录路径、日志和说明文字中拼出删除目标。
function extractFileNames(lines) {
  const files = new Set();
  for (const line of lines) {
    if (/^(?:[dl][rwxst-]{2,}\s|(?:\d+\s+)?<DIR>\s)/i.test(line)) continue;
    const row = /^(?:\d+\s+)?(?:-[rwxst-]{2,}\s+)?\d+(?:\.\d+)?[KMGTP]?B?\s+(.+)$/i.exec(line);
    const name = row ? row[1] : line;
    if (!row && !/^(?:startup-config|[\w-]+(?:\.[\w-]+)+)$/i.test(name)) continue;
    if (!/^[A-Za-z0-9_~@][A-Za-z0-9_.~@()+-]*$/.test(name) || !/[a-z]/i.test(name)) continue;
    if (/^(?:bytes?|files?|free|total|used|available)$/i.test(name)) continue;
    files.add(name);
  }
  return [...files];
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
  const listTokens = async () => {
    const lines = await listLines();
    const files = extractFileNames(lines);
    if (!files.length && !lines.some((line) => /^(?:0 files?|no files found)\.?$/i.test(line))) {
      throw new Error("无法确认目录内容，停止操作");
    }
    return files;
  };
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
      const files = await listTokens();
      if (!files.some((name) => keep.has(name.toLowerCase()))) {
        throw new Error("未确认 nos.img 存在，停止操作");
      }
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
  xterm.log("恢复默认命令流程结束，设备重置结果待核实：", device.label, expected);
}

await main();
