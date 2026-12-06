globalThis.ModelCatalog = (() => {
  const DEFAULT_MODEL = "glm-5.3-flash";
  const DEFAULT_BASE = "https://opencode.ai/zen/go/v1";
  const GO_LIST = "https://opencode.ai/inference/go/v1/models";
  const GO_PATH = /^\/(?:zen\/go|inference\/go(?:\/openai)?)\/v1$/;
  const PROTOCOL_NAMES = {
    responses: "Responses",
    messages: "Messages",
    interactions: "Interactions",
    "generate-content": "Generate Content"
  };
  let cache;
  let fetching;

  function base(value) {
    const url = new URL(value?.trim() || DEFAULT_BASE);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!(url.protocol === "https:" || (loopback && url.protocol === "http:")) ||
        url.username || url.password || url.search || url.hash) {
      throw new Error("API 地址应为不带账号、查询参数或片段的 HTTPS 地址。");
    }
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url;
  }

  function isGo(url) {
    return url.origin === "https://opencode.ai" && GO_PATH.test(url.pathname);
  }

  function isOpenCodeGo(url) {
    return url.origin === "https://opencode.ai" && /^\/(?:zen|inference)\/go\//.test(url.pathname);
  }

  function chatEndpoint(url) {
    return url.href.replace(/\/+$/, "") + "/chat/completions";
  }

  function descriptor(entry) {
    const inputs = entry.modalities?.input;
    const vision = Array.isArray(inputs) && inputs.some((input) => /^image(?:\/|$)/.test(input));
    const useStyle = entry.go?.training === false && entry.go?.zdr === true;
    const chatBase = entry.api?.["chat-completions"]?.base_url;
    const result = { id: entry.id, vision, useStyle, state: "available" };
    if (entry.type && entry.type !== "chat") {
      return { ...result, state: "unsupported", reason: "这个模型不能生成聊天回复。" };
    }
    if (entry.go?.training === true) {
      return { ...result, state: "blocked", reason: "这个模型的目录标明会使用请求做训练。" };
    }
    if (!chatBase) {
      const protocol = PROTOCOL_NAMES[entry.recommended_api]
        || Object.keys(entry.api || {}).map((key) => PROTOCOL_NAMES[key]).find(Boolean);
      return protocol
        ? { ...result, state: "unsupported", reason: "这个模型使用 " + protocol + "，扩展当前支持 Chat Completions。" }
        : { ...result, state: entry.api ? "unsupported" : "unknown", reason: "目录没有可确认的 Chat Completions 接口。" };
    }
    try {
      const url = base(chatBase);
      if (!isGo(url)) throw new Error("not a trusted Go route");
      return { ...result, endpoint: chatEndpoint(url) };
    } catch {
      return { ...result, state: "unsupported", reason: "目录返回的模型地址不在受信任的 OpenCode Go 路径内。" };
    }
  }

  async function getRows() {
    if (cache?.until > Date.now()) return cache.rows;
    if (!fetching) {
      fetching = (async () => {
        const response = await fetch(GO_LIST, {
          credentials: "omit", redirect: "error", signal: AbortSignal.timeout(4000)
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const data = await response.json();
        if (!Array.isArray(data?.data) || !data.data.length) throw new Error("模型目录为空");
        const entries = data.data.filter((item) => typeof item?.id === "string" && item.id);
        const rows = new Map(entries.map((entry) => [entry.id, descriptor(entry)]));
        cache = { rows, until: Date.now() + 10 * 60 * 1000, stale: false };
        return rows;
      })().catch((error) => {
        if (!cache) throw error;
        // Keep known protocol and privacy restrictions while the catalog is temporarily down.
        const rows = new Map([...cache.rows].map(([id, row]) => [id, { ...row, useStyle: false }]));
        cache = { rows, until: Date.now() + 30000, stale: true };
        return rows;
      }).finally(() => { fetching = undefined; });
    }
    return fetching;
  }

  function fallbackDefault(url) {
    return { id: DEFAULT_MODEL, endpoint: chatEndpoint(url), vision: true, useStyle: false, state: "available" };
  }

  async function list(configuredBase) {
    const url = base(configuredBase);
    if (!isGo(url)) return { go: false, models: [] };
    try {
      const rows = await getRows();
      const models = [...rows.values()].filter(({ id }) => id === DEFAULT_MODEL || !/embedding/i.test(id));
      const original = rows.get(DEFAULT_MODEL);
      if (!original || original.state === "unknown") {
        if (original) models.splice(models.indexOf(original), 1);
        models.unshift(fallbackDefault(url));
      }
      return { go: true, models, offline: cache.stale };
    } catch {
      return { go: true, models: [fallbackDefault(url)], offline: true };
    }
  }

  async function resolve(configuredBase, configuredModel) {
    const url = base(configuredBase);
    const id = configuredModel?.trim() || DEFAULT_MODEL;
    const custom = { id, endpoint: chatEndpoint(url), vision: false, useStyle: false, state: "unknown" };
    if (!isGo(url)) return custom;
    let model;
    try {
      model = (await getRows()).get(id);
    } catch {
      // The existing default remains usable during a temporary catalog failure.
    }
    if (model?.state === "available") return model;
    if (model?.state === "unsupported" || model?.state === "blocked") throw new Error(model.reason);
    if (id === DEFAULT_MODEL) return fallbackDefault(url);
    return custom;
  }

  return { DEFAULT_MODEL, isOpenCodeGo, list, resolve };
})();
