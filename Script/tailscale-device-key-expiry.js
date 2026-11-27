// Tailscale 设备密钥不过期
// 青龙：在环境变量中启用 CLIENT_ID 和 CLIENT_SECRET。
// 青龙推送沿用「系统设置 → 通知设置」；Surge 使用系统通知。
// Surge：在本机副本中填写下面两项。OAuth 权限选 Devices → Core → Write。
const CLIENT_ID = "";
const CLIENT_SECRET = "";

// 青龙任务：task tailscale-device-key-expiry.js，定时规则：10 4 1 * *
// Surge [Script] 配置：
// Tailscale 设备密钥不过期 = type=cron, cronexp="10 4 1 * *", script-path=/Users/macstudio/SurgeScripts/tailscale-device-key-expiry.js, timeout=120

const SCRIPT_NAME = "Tailscale 设备密钥不过期";
const IS_SURGE = typeof $httpClient !== "undefined";
const https = IS_SURGE ? null : require("node:https");
const API = "https://api.tailscale.com/api/v2";
const BATCH_SIZE = 6;

async function notify(subtitle, content) {
  try {
    if (IS_SURGE) {
      $notification.post(SCRIPT_NAME, subtitle, content);
      return;
    }
    if (typeof QLAPI === "undefined" || typeof QLAPI.systemNotify !== "function") {
      console.log("通知未发送：青龙通知接口不可用，请通过 task 命令运行脚本");
      return;
    }
    const result = await QLAPI.systemNotify({
      title: SCRIPT_NAME,
      content: `${subtitle}\n${content}`,
    });
    if (Number(result?.code) !== 200) {
      console.log("通知未发送：青龙通知接口返回失败，请检查系统设置中的通知渠道");
      return;
    }
    console.log("青龙已接受通知请求");
  } catch {
    console.log("通知未发送：调用通知接口失败，请检查通知设置");
  }
}

function sendRequest(method, url, headers, body, callback) {
  if (IS_SURGE) {
    const options = { url, headers, timeout: 10, "auto-redirect": false, "auto-cookie": false };
    if (body !== undefined) options.body = body;
    $httpClient[method](options, (error, response, data) => callback(error, response?.status, data));
    return;
  }

  const requestHeaders = { ...headers };
  if (body !== undefined) requestHeaders["Content-Length"] = Buffer.byteLength(body);
  const req = https.request(url, { method: method.toUpperCase(), headers: requestHeaders, timeout: 10000 }, (res) => {
    let data = "";
    res.setEncoding("utf8");
    res.on("data", (chunk) => { data += chunk; });
    res.on("end", () => callback(null, res.statusCode, data));
    res.on("error", (error) => callback(error));
  });
  req.on("timeout", () => req.destroy(new Error("Request timeout")));
  req.on("error", (error) => callback(error));
  req.end(body);
}

function request(method, path, { label, headers = {}, body, parse = true }) {
  return new Promise((resolve, reject) => {
    sendRequest(method, `${API}${path}`, headers, body, (error, status, data) => {
      if (status && !(status >= 200 && status < 300)) {
        reject(new Error(`${label} HTTP ${status}`));
        return;
      }
      if (error || !status) {
        reject(new Error(`${label}网络请求失败`));
        return;
      }
      if (!parse) {
        resolve();
        return;
      }
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error(`${label}返回了无效 JSON`));
      }
    });
  });
}

async function getAccessToken(clientId, clientSecret) {
  const result = await request("post", "/oauth/token", {
    label: "获取 OAuth 令牌",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=client_credentials&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}`,
  });
  if (typeof result?.access_token !== "string" || !result.access_token) {
    throw new Error("OAuth 响应缺少访问令牌");
  }
  return result.access_token;
}

async function readDevices(headers) {
  const result = await request("get", "/tailnet/-/devices", {
    label: "读取 Machines 列表",
    headers,
  });
  if (!Array.isArray(result?.devices)) throw new Error("响应缺少设备列表");

  const devices = result.devices.filter((device) => device?.isExternal !== true);
  return devices.map((device) => {
    const id = device?.nodeId || device?.id;
    if ((typeof id !== "string" && typeof id !== "number") || !id) {
      throw new Error("设备列表中有设备缺少 ID");
    }
    if (typeof device.keyExpiryDisabled !== "boolean") {
      throw new Error("设备列表中有设备缺少密钥过期状态");
    }
    return { id: String(id), name: device.hostname || device.name || String(id), expiryDisabled: device.keyExpiryDisabled };
  });
}

async function main() {
  console.log(`【${SCRIPT_NAME}】`);
  const clientId = (IS_SURGE ? CLIENT_ID : process.env.CLIENT_ID || "").trim();
  const clientSecret = (IS_SURGE ? CLIENT_SECRET : process.env.CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) {
    throw new Error(IS_SURGE
      ? "请在本机脚本顶部填写 CLIENT_ID 和 CLIENT_SECRET"
      : "请在青龙环境变量中填写并启用 CLIENT_ID 和 CLIENT_SECRET");
  }

  const headers = { Authorization: `Bearer ${await getAccessToken(clientId, clientSecret)}` };
  const devices = await readDevices(headers);
  const pending = devices.filter((device) => device.expiryDisabled === false);
  console.log(`设备 ${devices.length} 台，已关闭过期 ${devices.length - pending.length} 台，待设置 ${pending.length} 台`);
  if (pending.length === 0) {
    return { subtitle: "检查完成", content: `检查 ${devices.length} 台设备，无需修改。` };
  }

  for (let index = 0; index < pending.length; index += BATCH_SIZE) {
    await Promise.all(pending.slice(index, index + BATCH_SIZE).map(async (device) => {
      try {
        await request("post", `/device/${encodeURIComponent(device.id)}/key`, {
          label: "关闭密钥过期",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ keyExpiryDisabled: true }),
          parse: false,
        });
        console.log(`已提交：${device.name}`);
      } catch (error) {
        console.log(`${device.name}：${error.message}`);
      }
    }));
  }

  const verified = await readDevices(headers);
  const remaining = verified.filter((device) => device.expiryDisabled === false);
  if (remaining.length > 0) {
    throw new Error(`还有 ${remaining.length} 台待设置：${remaining.map((device) => device.name).join("、")}`);
  }
  console.log(`已复查 ${verified.length} 台，所有设备均已关闭密钥过期`);
  const verifiedIds = new Set(verified.map((device) => device.id));
  const updated = pending.filter((device) => verifiedIds.has(device.id));
  const details = updated.length > 0
    ? `已关闭 ${updated.length} 台设备的密钥过期：${updated.map((device) => device.name).join("、")}`
    : "待设置设备已不在当前列表。";
  return { subtitle: "检查完成", content: `已复查 ${verified.length} 台设备。\n${details}` };
}

main().then(({ subtitle, content }) => notify(subtitle, content)).catch(async (error) => {
  console.log(`检查未完成：${error.message}`);
  if (!IS_SURGE) process.exitCode = 1;
  await notify("检查未完成", error.message);
}).finally(() => {
  if (IS_SURGE) $done();
});
