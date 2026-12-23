// ==XTermScript==
// @name        交换机开局配置
// @author      xterm
// @description 从 VRP 用户视图设置主机名、创建 VLAN，可选保存
// @homepage    https://github.com/Rockytkg/XTerm
// @updateURL   https://raw.githubusercontent.com/Rockytkg/XTerm/main/examples/scripts/switch-provisioning.js
// @version     1.3.0
// ==/XTermScript==

/* global xterm */

const values = await xterm.form({
  title: "开局配置",
  fields: [
    { key: "hostname", label: "主机名", defaultValue: "SW1", required: true },
    {
      key: "vlanId",
      label: "VLAN ID",
      type: "number",
      required: true,
      pattern: /^\d{1,4}$/,
      message: "VLAN 必须是 1-4094 的数字",
    },
    { key: "save", label: "完成后保存配置", type: "switch", defaultValue: false },
  ],
});

const hostname = String(values.hostname).trim();
const vlan = String(values.vlanId).trim();
if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(hostname)) {
  throw new Error("主机名须以英文字母开头，仅允许字母、数字、下划线和短横线，最多 32 位");
}
if (!/^[1-9]\d{0,3}$/.test(vlan) || Number(vlan) > 4094) {
  throw new Error("VLAN ID 必须为 1–4094 的整数");
}

const summary = "主机名 " + hostname + "，VLAN " + vlan;
if (await xterm.confirm(summary + (values.save ? "，保存全部当前配置？" : "，仅修改运行配置？"))) {
  const userView = /^<[^<>\r\n]+>[ \t]*$/;
  const lastLine = (await xterm.getScreen())
    .trimEnd()
    .split(/[\r\n]/)
    .pop()
    .trim();
  if (!userView.test(lastLine)) {
    await xterm.sendAndExpect("", [/(?:^|[\r\n])<[^<>\r\n]+>[ \t]*(?=[\r\n]|$)/], {
      timeout: 3000,
      retryDelays: [0],
      message: "未检测到用户视图提示符，请检查设备状态",
    });
  }

  async function command(line, prompt) {
    await xterm.sendAndExpect(line, [prompt], {
      timeout: 8000,
      retryDelays: [0],
      message: line + " 后未收到预期提示符，请检查设备状态",
    });
  }

  const system = "[" + hostname + "]";
  const user = "<" + hostname + ">";
  await command("system-view", /\[[^\]\r\n]+\]\s*$/);
  await command("sysname " + hostname, system);
  await command("vlan " + vlan, "[" + hostname + "-vlan" + vlan + "]");
  await command("quit", system);
  await command("return", user);

  if (values.save) {
    await command("save", /\[(?:y\/n|yes\/no)\]/i);
    await xterm.sendLine("y");
    await xterm.waitFor(/\bsuccessfully\b/i, 30000, "未确认保存成功，请检查设备输出");
    await xterm.waitFor(user, 8000);
  }
  await xterm.alert(summary + (values.save ? "，配置已保存" : "，配置已生效，尚未保存"));
}
