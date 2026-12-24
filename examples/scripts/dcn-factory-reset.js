// ==XTermScript==
// @name        网络设备恢复出厂重置
// @author      网络运维组
// @description 自动以 admin/admin 登录并进入特权模式，提示符缺失时回车重试并自动应答确认，完成各型号恢复出厂重置（全程无弹窗确认）。
// @homepage    https://github.com/Rockytkg/XTerm
// @updateURL   https://raw.githubusercontent.com/Rockytkg/XTerm/main/examples/scripts/dcn-factory-reset.js
// @version     8.1.0
// ==/XTermScript==

/* global xterm */

const LOGIN_USER = "admin";
const LOGIN_PASS = "admin";
// 补回车退避参数：流畅输出命中提示符即返回，只有静默满当前间隔才补发空回车。
// 初始静默 0.2s（替代原 0.5s），按 2 倍指数退避至 0.4/0.8/1.6/3.2s 封顶，后续窗口逐步放大保护慢命令。
const RETRY_INITIAL_INTERVAL = 200;
const RETRY_BACKOFF_FACTOR = 2;
const RETRY_MAX_INTERVAL = 3200;
const RETRY_COUNT = 5;
const RESULT_TIMEOUT = 5000;
const SLOW_TIMEOUT = 10000;
const LOGIN_TIMEOUT = 20000;
const LOGIN_STEP_TIMEOUT = 4000;
const MAX_LOGIN_STEPS = 30;
const MAX_PAGES = 100;
const MAX_CONFIRM_ROUNDS = 4;

const DEVICES = {
  switch: {
    label: "交换机（CS6200）",
    patterns: [/CS6200/i],
    plan: "set default → write → 删除启动配置/日志文件 → reload",
    targets: ["vsf_startup.cfg", "startup.cfg", "reboot.log", "vsf.cfg"],
  },
  ac: {
    label: "无线 AC（DCWS-6028）",
    patterns: [/DCWS-?6028/i],
    plan: "set default → write → reload",
    targets: [],
  },
  fw: {
    label: "防火墙（N3002/DCFW-1800）",
    patterns: [/N3002/i, /DCFW-?1800/i],
    plan: "unset all → 自动确认恢复出厂",
    targets: [],
  },
  router: {
    label: "路由器（DCR-2855）",
    patterns: [/DCR-?2855/i],
    plan: "删除 startup-config → 复查 → reboot",
    targets: ["startup-config"],
  },
};

// 提示符均锚定在行尾/输出末尾：只有当前正在等待的实时提示才会命中，历史回显不会误匹配。
const PROMPT_RE = /(?:^|[\r\n])[^\r\n]*[#>][ \t]*$/;
const PRIV_PROMPT_RE = /(?:^|[\r\n])[^\r\n]*#[ \t]*$/;
const PASSWORD_RE = /(?:^|[\r\n])[^\r\n]*(?:password|passcode)[ \t]*[:：][ \t]*$/i;
const USERNAME_RE =
  /(?:^|[\r\n])[^\r\n]*(?:user\s*name|login(?:\s+as)?|user|account)\s*[:：][ \t]*$/i;
const ENTER_RE = /press\s+(?:enter|return)\b[^\r\n]*$/i;
const REJECT_RE =
  /login\s+incorrect|authentication\s+fail(?:ed|ure)?|login\s+fail(?:ed|ure)?|invalid\s+(?:password|credentials?)|authorization\s+fail/i;
const MORE_RE = /-{2,}[ \t]*more[ \t]*-{2,}[^\r\n]*$/i;
const CONFIRM_RE =
  /(?:\(\s*y(?:es)?\s*\/\s*n(?:o)?\s*\)|\[\s*y(?:es)?\s*\/\s*n(?:o)?\s*\]|\by(?:es)?\s*\/\s*n(?:o)?\b)[^\r\n]{0,40}$/i;
const CONFIRM_ENTER_RE = /\[\s*confirm\s*\][^\r\n]{0,40}$/i;
const INTERACTION = [CONFIRM_RE, CONFIRM_ENTER_RE, PROMPT_RE];
const ERROR_RE =
  /error|invalid|fail|not exist|not found|no such|unrecognized|incomplete|incorrect|denied/i;

// 引擎每轮先等 timeout、再额外等 retryDelays[i]（期间命中提示符仍取消回车）才补发回车，
// 故第 i 次补回车前的真实静默间隔 = timeout + retryDelays[i]。用差值填充 retryDelays，
// 使实际回车节奏精确等于 200→400→800→1600→3200ms（首项 0 表示首轮静默结束立即回车）。
function buildRetryDelays() {
  const delays = [];
  for (let i = 0, interval = RETRY_INITIAL_INTERVAL; i < RETRY_COUNT; i++) {
    delays.push(interval - RETRY_INITIAL_INTERVAL);
    interval = Math.min(RETRY_MAX_INTERVAL, interval * RETRY_BACKOFF_FACTOR);
  }
  return delays;
}

const RETRY_DELAYS = buildRetryDelays();

// index 约定：0=y/n 确认，1=[confirm] 回车确认，2=提示符。
function cmdWait(message) {
  // retryInput 默认 "\r"：仅在超时且延迟窗口内仍未收到预期回显时发送空回车，
  // 迟到的提示符会直接取消本次回车，由执行器原生完成，无需脚本轮询。
  return { timeout: RETRY_INITIAL_INTERVAL, retryDelays: RETRY_DELAYS, message };
}

function noRetryWait(timeout, message) {
  // 密码提示后严禁自动重试回车（空回车等于提交空密码）。
  return { timeout, retryDelays: [], message };
}

function isTimeout(error) {
  return error?.code === "SCRIPT_WAIT_TIMEOUT" || error?.name === "ScriptWaitTimeoutError";
}

function isStopped(error) {
  return error?.code === "SCRIPT_STOPPED" || error?.name === "ScriptStoppedError";
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

class CommandError extends Error {}

function assertSuccess(cmd, output) {
  if (ERROR_RE.test(output)) {
    throw new CommandError(`${cmd} 执行失败：${output.trim()}`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function filePattern(name) {
  return new RegExp(`(?:^|\\s)${escapeRegExp(name)}(?=\\s|$)`, "m");
}

function classifyTail(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-5);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (PASSWORD_RE.test(line)) return "pass";
    if (USERNAME_RE.test(line)) return "user";
    if (ENTER_RE.test(line)) return "enter";
    if (PROMPT_RE.test(line)) return "prompt";
  }
  return "unknown";
}

// ===== 波特率检测 =====

async function redetectBaudRateIfSupported() {
  if (xterm.session.capabilities?.serialBaudDetection !== true) return;
  try {
    const result = await xterm.redetectBaudRate();
    if (result?.confirmed && Number(result.baudRate) > 0) {
      xterm.log(`波特率：${result.baudRate}`);
    }
    // 留出接收检测尾部输出的时间，避免紧接着发送 Ctrl+C 与串流交错。
    await xterm.sleep(300);
  } catch (error) {
    if (isStopped(error)) throw error;
    xterm.log("波特率自动检测未完成，沿用当前会话设置：", errorText(error));
  }
}

// ===== 登录与特权模式 =====

async function submitLoginState(state, stage) {
  if (state === "user") {
    // 发送密码后重新出现用户名提示，或连续两次密码提示，说明凭据被拒绝，立即报错而非空等超时。
    if (stage === "pass") throw new CommandError("使用 admin/admin 登录被设备拒绝");
    await xterm.sendLine(LOGIN_USER);
    return "user";
  }
  if (state === "pass") {
    if (stage === "pass") throw new CommandError("使用 admin/admin 登录被设备拒绝");
    await xterm.sendLine(LOGIN_PASS);
    return "pass";
  }
  await xterm.sendLine("");
  return "enter";
}

async function ensureLoggedIn() {
  const deadline = Date.now() + LOGIN_TIMEOUT;
  // stage 记录最近一次提交的凭据阶段；盲发回车探活时不改变 stage，以免掩盖密码被拒后的回退。
  let stage = "none";

  const initial = classifyTail(await xterm.getScreen());
  if (initial !== "unknown") {
    if (initial === "prompt") return;
    stage = await submitLoginState(initial, stage);
  }

  for (let steps = 0; Date.now() < deadline; steps++) {
    if (steps >= MAX_LOGIN_STEPS) break;
    const remaining = deadline - Date.now();
    let hit;
    try {
      // 事件驱动匹配流式输出：提示符到达即刻响应，并消费已命中内容，天然不会重复读取旧提示。
      hit = await xterm.expectAny(
        [
          USERNAME_RE, // 0 user
          PASSWORD_RE, // 1 pass
          ENTER_RE, // 2 enter
          PROMPT_RE, // 3 prompt
          REJECT_RE, // 4 reject
        ],
        {
          timeout: Math.min(LOGIN_STEP_TIMEOUT, Math.max(1, remaining)),
          retryDelays: [],
          message: "登录提示等待超时",
        },
      );
    } catch (error) {
      if (!isTimeout(error)) throw error;
      const state = classifyTail(await xterm.getScreen());
      if (state !== "unknown") {
        if (state === "prompt") {
          xterm.log("admin/admin 登录成功");
          return;
        }
        stage = await submitLoginState(state, stage);
        continue;
      }
      if (stage === "pass") {
        throw new Error("发送密码后设备未返回新提示符，请检查设备登录状态", { cause: error });
      }
      // 仅保留“未收到预定回显则回车”的兜底：未在等密码回显时才发空回车触发重印。
      await xterm.sendLine("");
      continue;
    }

    if (hit.index === 4) throw new CommandError("使用 admin/admin 登录被设备拒绝");
    if (hit.index === 3) {
      xterm.log("admin/admin 登录成功");
      return;
    }
    stage = await submitLoginState(["user", "pass", "enter"][hit.index], stage);
  }
  throw new Error("登录流程超时：未能进入命令行提示符（请检查设备连接或手动登录）");
}

// 返回 "ok"（已进特权）、"password"（仍停在密码提示，可直接再发密码）或 "enable"（需重发 enable）。
async function checkEnablePassword(timeout) {
  try {
    const hit = await xterm.expectAny(
      [PRIV_PROMPT_RE, PASSWORD_RE, PROMPT_RE],
      noRetryWait(timeout, "enable 验证超时"),
    );
    if (hit.index === 0) return "ok";
    return hit.index === 1 ? "password" : "enable";
  } catch (error) {
    if (!isTimeout(error)) throw error;
    const screen = await xterm.getScreen();
    if (PRIV_PROMPT_RE.test(screen)) return "ok";
    return classifyTail(screen) === "pass" ? "password" : "enable";
  }
}

async function ensurePrivileged() {
  const first = await xterm.sendAndExpect("", PROMPT_RE, cmdWait("未识别到设备提示符"));
  if (PRIV_PROMPT_RE.test(first.text)) return;

  const enable = await xterm.sendAndExpect(
    "enable",
    [PRIV_PROMPT_RE, PASSWORD_RE, PROMPT_RE],
    cmdWait("执行 enable 后未进入特权模式"),
  );
  if (enable.index === 0) return;

  let state = "enable";
  if (enable.index === 1) {
    await xterm.sendLine(LOGIN_PASS);
    state = await checkEnablePassword(RESULT_TIMEOUT);
    if (state === "ok") {
      xterm.log("Enable 默认密码验证通过");
      return;
    }
  }

  const password = await xterm.input(`设备 ${xterm.session.label} 的 Enable 密码（admin 不正确）`, {
    type: "password",
    required: true,
  });
  if (state === "enable") {
    const again = await xterm.sendAndExpect(
      "enable",
      [PASSWORD_RE, PRIV_PROMPT_RE],
      noRetryWait(RESULT_TIMEOUT, "enable 无密码提示"),
    );
    if (again.index === 1) {
      xterm.log("已进入特权模式");
      return;
    }
  }
  await xterm.sendLine(password);
  const manual = await xterm.expectAny(
    [PRIV_PROMPT_RE, PASSWORD_RE, PROMPT_RE],
    noRetryWait(SLOW_TIMEOUT, "Enable 密码验证超时"),
  );
  if (manual.index !== 0) throw new CommandError("Enable 密码验证失败");
  xterm.log("已进入特权模式");
}

// ===== 命令执行 =====

async function run(cmd) {
  const result = await xterm.runCommand(cmd, {
    prompt: PROMPT_RE,
    more: MORE_RE,
    moreInput: " ",
    maxPages: MAX_PAGES,
    timeout: RETRY_INITIAL_INTERVAL,
    retryDelays: RETRY_DELAYS,
    message: `执行 ${cmd} 后未等到提示符`,
  });
  return result.output;
}

async function runConfirmed(cmd) {
  const parts = [];
  let hit = await xterm.sendAndExpect(cmd, INTERACTION, cmdWait(`${cmd} 无响应`));
  for (let round = 0; ; round++) {
    parts.push(hit.before);
    if (hit.index === 2) {
      const output = parts.join("");
      assertSuccess(cmd, output);
      return output;
    }
    if (round >= MAX_CONFIRM_ROUNDS - 1) throw new CommandError(`${cmd} 提问轮次过多`);
    hit = await xterm.sendAndExpect(
      hit.index === 1 ? "" : "y",
      INTERACTION,
      cmdWait(`${cmd} 无响应`),
    );
  }
}

// 自动应答重启/重置类命令：skipSave 时对保存配置提问回答 n 并继续等待真正的重启确认；
// 非保存提问累计回答 maxAnswers 次后视为设备已受理，不再等待提示符（设备随即重启断连）。
async function confirmReset(cmd, { maxAnswers, skipSave }) {
  await xterm.sendLine(cmd);
  try {
    let sent = 0;
    for (let round = 0; sent < maxAnswers; round++) {
      if (round > maxAnswers + MAX_CONFIRM_ROUNDS) throw new CommandError(`${cmd} 提问轮次过多`);
      const hit = await xterm.expectAny(INTERACTION, cmdWait(`${cmd} 无响应`));
      if (hit.index === 2) {
        assertSuccess(cmd, hit.before);
        return { status: "no-confirmation" };
      }
      const isSave = skipSave && /save|保存/i.test(hit.before.slice(-200));
      await xterm.sendLine(isSave ? "n" : hit.index === 1 ? "" : "y");
      if (!isSave) sent++;
    }
    return { status: "confirmed" };
  } catch (error) {
    if (isStopped(error) || error instanceof CommandError) throw error;
    // 超时或重启过程中会话断开都归入状态未知，交由人工复核。
    return { status: "uncertain" };
  }
}

// ===== 文件清理与设备重置 =====

async function deleteFile(name) {
  const cmd = `delete ${name}`;
  const first = await xterm.sendAndExpect(cmd, INTERACTION, cmdWait(`${cmd} 无响应`));
  if (first.index === 2) {
    console.warn(`${name} 未出现删除确认提示，跳过删除`);
    return false;
  }
  const end = await xterm.sendAndExpect(
    first.index === 1 ? "" : "y",
    PROMPT_RE,
    cmdWait(`确认删除 ${name} 后未等到提示符`),
  );
  if (ERROR_RE.test(end.before)) {
    console.warn(`${name} 删除失败：${end.before.trim()}`);
    return false;
  }
  return true;
}

async function deleteTargets(targets) {
  const before = await run("dir");
  const existing = [];
  const missing = [];
  for (const name of targets) {
    (filePattern(name).test(before) ? existing : missing).push(name);
  }
  if (missing.length) xterm.log("未检测到以下文件，跳过：", missing.join(", "));

  for (const name of existing) await deleteFile(name);

  const after = await run("dir");
  const remaining = existing.filter((name) => filePattern(name).test(after));
  if (remaining.length) console.warn("以下文件复查仍然存在：", remaining.join(", "));
  return { remaining };
}

async function detectDeviceType() {
  try {
    const output = await run("show version");
    for (const [type, device] of Object.entries(DEVICES)) {
      if (device.patterns.some((pattern) => pattern.test(output))) return type;
    }
  } catch (error) {
    if (!isTimeout(error)) throw error;
  }
  return null;
}

const RESET_HANDLERS = {
  async switch() {
    await runConfirmed("set default");
    await runConfirmed("write");
    const files = await deleteTargets(DEVICES.switch.targets);
    const reboot = await confirmReset("reload", { maxAnswers: 1, skipSave: true });
    return { files, reboot };
  },
  async ac() {
    await runConfirmed("set default");
    await runConfirmed("write");
    const reboot = await confirmReset("reload", { maxAnswers: 1, skipSave: true });
    return { files: null, reboot };
  },
  async fw() {
    const reboot = await confirmReset("unset all", { maxAnswers: 2, skipSave: false });
    return { files: null, reboot };
  },
  async router() {
    const files = await deleteTargets(DEVICES.router.targets);
    const reboot = await confirmReset("reboot", { maxAnswers: 1, skipSave: true });
    return { files, reboot };
  },
};

// ===== 主流程 =====

async function main() {
  const target = `${xterm.session.label}（${xterm.session.host || xterm.session.port}）`;
  await redetectBaudRateIfSupported();
  await xterm.press("ctrl+c");
  await ensureLoggedIn();
  await ensurePrivileged();

  let type = await detectDeviceType();
  if (!type) {
    const values = await xterm.form({
      title: "设备恢复出厂重置",
      message: `目标设备：${target}\n自动检测未能识别设备型号，请手动选择类型。\n该操作不可恢复。`,
      fields: [
        {
          key: "type",
          label: "设备类型",
          type: "select",
          defaultValue: "switch",
          options: Object.entries(DEVICES).map(([value, device]) => ({
            label: device.label,
            value,
          })),
        },
      ],
    });
    type = values.type;
  }

  const device = DEVICES[type];
  const handler = RESET_HANDLERS[type];
  if (!device || !handler) throw new CommandError(`未支持的设备类型：${String(type)}`);

  xterm.log(`设备类型：${device.label}；计划：${device.plan}`);
  const result = await handler();

  const remaining = result.files?.remaining || [];
  if (remaining.length) {
    console.warn("重置流程已结束，但以下文件可能未删除干净，请重启后复查：", remaining.join(", "));
  }
  if (result.reboot.status === "confirmed") {
    xterm.log("重置完成：重置命令已确认，设备正在重启/恢复出厂");
  } else if (result.reboot.status === "no-confirmation") {
    console.warn("重置命令已执行，但未出现预期的重启确认，请人工复核设备状态");
  } else {
    console.warn("重置命令已下发，但重启状态不确定，请通过控制台或重新连接人工复核");
  }
}

await main();
