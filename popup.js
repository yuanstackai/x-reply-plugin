const DEFAULT_MODEL = "glm-5.3-flash";
const baseUrl = document.getElementById("baseUrl");
const apiKey = document.getElementById("apiKey");
const model = document.getElementById("model");
const customModel = document.getElementById("customModel");
const modelStatus = document.getElementById("modelStatus");
const save = document.getElementById("save");
const message = document.getElementById("msg");
let listRequest = 0;
let modelDetails = new Map();
let listNotice = "";

function option(value, label) {
  const item = document.createElement("option");
  item.value = value;
  item.textContent = label;
  return item;
}

function updateModelStatus() {
  const entry = modelDetails.get(model.value || customModel.value.trim());
  const detail = entry?.reason || (entry?.vision ? "支持读图" : "");
  modelStatus.textContent = [listNotice, detail].filter(Boolean).join(" · ");
}

function showModels(models, selected = model.value) {
  modelDetails = new Map(models.map((entry) => [entry.id, entry]));
  const available = document.createElement("optgroup");
  available.label = "可用于回复";
  const unavailable = document.createElement("optgroup");
  unavailable.label = "当前不可用";
  const ids = new Set([DEFAULT_MODEL, ...modelDetails.keys()]);
  if (selected) ids.add(selected);
  for (const id of ids) {
    const entry = modelDetails.get(id);
    const isUnavailable = entry && entry.state !== "available";
    const label = id + (id === DEFAULT_MODEL ? "（默认）" : "") + (!isUnavailable && entry?.vision ? " · 可读图" : "");
    const item = option(id, label);
    item.disabled = !!isUnavailable;
    (isUnavailable ? unavailable : available).appendChild(item);
  }
  model.replaceChildren(available, ...(unavailable.childElementCount ? [unavailable] : []), option("", "自定义模型…"));
  model.value = selected;
  customModel.hidden = selected !== "";
  updateModelStatus();
}

async function loadModelList() {
  const request = ++listRequest;
  const address = baseUrl.value.trim().replace(/\/+$/, "");
  showModels([]);
  listNotice = "正在读取模型目录…";
  updateModelStatus();
  try {
    const result = await chrome.runtime.sendMessage({ type: "modelCatalog", baseUrl: address });
    if (request !== listRequest) return;
    if (!result?.ok) throw new Error(result?.error || "读取失败");
    listNotice = result.offline ? "目录暂不可达，仍可使用默认或自定义模型。"
      : result.go ? "使用 Chat Completions 的模型可选。" : "自定义 API 使用 Chat Completions。";
    showModels(result.models);
  } catch {
    if (request !== listRequest) return;
    listNotice = "未能读取模型目录，检查 API 地址或重新打开设置。";
    updateModelStatus();
  }
}

model.addEventListener("change", () => {
  customModel.hidden = model.value !== "";
  if (!customModel.hidden) customModel.focus();
  updateModelStatus();
});
customModel.addEventListener("input", updateModelStatus);
baseUrl.addEventListener("change", loadModelList);

save.addEventListener("click", async () => {
  const selected = model.value || customModel.value.trim();
  if (!selected) {
    message.textContent = "请输入自定义模型名称。";
    customModel.focus();
    return;
  }
  const entry = modelDetails.get(selected);
  if (entry && entry.state !== "available" && entry.state !== "unknown") {
    message.textContent = entry.reason;
    return;
  }
  try {
    await chrome.storage.local.set({
      baseUrl: baseUrl.value.trim(),
      apiKey: apiKey.value.trim(),
      model: selected
    });
    message.textContent = "已保存";
  } catch {
    message.textContent = "保存失败，请重试。";
  }
});

document.getElementById("workspace").addEventListener("click", async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!chrome.sidePanel?.open || !Number.isInteger(tab?.id)) throw new Error("no side panel");
    await chrome.sidePanel.open({ tabId: tab.id });
  } catch {
    await chrome.tabs.create({ url: chrome.runtime.getURL("assistant.html") });
  }
  if (window.innerWidth < 500) window.close();
});

const imagePermission = document.getElementById("imagePermission");
const imageOrigins = ["https://pbs.twimg.com/*"];
chrome.permissions.contains({ origins: imageOrigins }).then((allowed) => { imagePermission.hidden = allowed; });
imagePermission.addEventListener("click", async () => {
  try {
    const allowed = await chrome.permissions.request({ origins: imageOrigins });
    if (allowed) imagePermission.hidden = true;
    message.textContent = allowed ? "已允许读取勾选的 X 图片。" : "未授权图片访问，仍可起草正文回复。";
  } catch {
    message.textContent = "无法申请图片访问权限。";
  }
});

async function readSettings() {
  try {
    const settings = await chrome.storage.local.get(["baseUrl", "apiKey", "model"]);
    baseUrl.value = settings.baseUrl || "";
    apiKey.value = settings.apiKey || "";
    showModels([], settings.model || DEFAULT_MODEL);
    save.disabled = false;
    loadModelList();
  } catch {
    message.textContent = "未能读取设置，请重新打开。";
  }
}

readSettings();
