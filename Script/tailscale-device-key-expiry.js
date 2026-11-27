// 只需在本机副本中填写下面两项。OAuth 权限选 Devices → Core → Write。
const CLIENT_ID = "";
const CLIENT_SECRET = "";

// 每次运行都会检查设备，并关闭待处理设备的密钥过期。
// 如需每季度自动运行，把下面一行去掉开头的 //，加到 Surge 的 [Script] 段。
// Tailscale-Key-Expiry = type=cron, cronexp="10 4 1 * *", script-path=/Users/macstudio/SurgeScripts/tailscale-device-key-expiry.js, timeout=120

const API = "https://api.tailscale.com/api/v2";
const BATCH_SIZE = 6;

function request(method, path, { label, headers = {}, body, parse = true }) {
  return new Promise((resolve, reject) => {
    const options = { url: `${API}${path}`, headers, timeout: 10, "auto-redirect": false, "auto-cookie": false };
    if (body !== undefined) options.body = body;

    $httpClient[method](options, (error, response, data) => {
      const status = Number(response?.status);
      if (response && !(status >= 200 && status < 300)) {
        reject(new Error(`${label} HTTP ${status || "状态未知"}`));
        return;
      }
      if (error || !response) {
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
  const clientId = CLIENT_ID.trim();
  const clientSecret = CLIENT_SECRET.trim();
  if (!clientId || !clientSecret) {
    throw new Error("请先在本机脚本副本中填写 OAuth Client ID 和 Client Secret");
  }

  const headers = { Authorization: `Bearer ${await getAccessToken(clientId, clientSecret)}` };
  const devices = await readDevices(headers);
  const pending = devices.filter((device) => device.expiryDisabled === false);
  console.log(`设备 ${devices.length} 台，已关闭过期 ${devices.length - pending.length} 台，待设置 ${pending.length} 台`);
  if (pending.length === 0) return;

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
}

main().catch((error) => {
  console.log(error.message);
  $notification.post("Tailscale 设备密钥", "检查未完成", error.message);
}).finally(() => $done());