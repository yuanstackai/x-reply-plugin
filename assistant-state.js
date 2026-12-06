// All workspace writes run in this extension service worker.
(() => {
  const WORKSPACE_KEY = "xAssistantWorkspace";
  const LEGACY_KEY = "repliedLog";
  const CONTENT_ACTIONS = new Set(["queueSave", "queueGet", "recordDraft", "sampleAdd", "noteAccount"]);
  const QUEUE_STATUSES = new Set(["pending", "draft", "handled", "skipped"]);
  const MAX_RULE_LENGTH = 1200;
  const MAX_SAMPLE_LENGTH = 400;
  const MAX_STORED_SAMPLES = 30;
  const MAX_SENT_SAMPLES = 3;
  const MAX_DRAFT_LENGTH = 30000;
  const RECENT_DRAFT_COUNT = 24;
  const REVIEW_DRAFT_LENGTH = 1000;
  const wordSegments = new Intl.Segmenter(undefined, { granularity: "word" });
  let lastOperation = Promise.resolve();

  function serialize(operation) {
    const result = lastOperation.then(operation);
    lastOperation = result.catch(() => {});
    return result;
  }

  function normalizeAccount(value) {
    const account = typeof value === "string" ? value.trim().replace(/^@/, "").toLowerCase() : "";
    if (account && !/^[a-z0-9_]{1,15}$/.test(account)) {
      throw new Error("请输入有效的 X 账号名（最多 15 位字母、数字或下划线）。");
    }
    return account;
  }

  function normalizePost(value) {
    const raw = typeof value === "string" ? value.trim() : "";
    const originalPath = /^https:\/\/x\.com(?::443)?(\/[^?#]*)(?:[?#]|$)/i.exec(raw)?.[1];
    const post = originalPath?.match(/^\/(?:([a-zA-Z0-9_]{1,15})\/status|i\/web\/status)\/([1-9][0-9]{0,19})\/?$/);
    if (!post) {
      throw new Error("请输入 X 原帖链接，例如 https://x.com/账号/status/123。");
    }
    const [, owner, id] = post;
    const named = Boolean(owner && owner.toLowerCase() !== "i");
    return {
      id,
      raw,
      named,
      url: named ? "https://x.com/" + owner + "/status/" + id : "https://x.com/i/web/status/" + id
    };
  }

  function readText(value, limit, label) {
    const text = typeof value === "string" ? value.trim() : "";
    if (text.length > limit) throw new Error(label + "最多可输入 " + limit + " 字。");
    return text;
  }

  function isWorkbench(sender) {
    return sender?.id === chrome.runtime.id
      && sender.url?.split(/[?#]/, 1)[0] === chrome.runtime.getURL("assistant.html");
  }

  function isXContent(sender) {
    if (sender?.id !== chrome.runtime.id || !sender.url) return false;
    try {
      const url = new URL(sender.url);
      return url.origin === "https://x.com" && !url.username && !url.password
        && (!sender.origin || sender.origin === "https://x.com");
    } catch {
      return false;
    }
  }

  function emptyStyle() {
    return { rules: "", enabled: false, sendSamples: false, samples: [] };
  }

  function accountData(workspace, account) {
    const key = "@" + account;
    return workspace.accounts[key] ??= { queue: [], style: emptyStyle() };
  }

  function setDraft(entry, text, now) {
    entry.draft = text;
    entry.updatedAt = now;
    if (entry.status === "pending" || entry.status === "draft") entry.status = text ? "draft" : "pending";
  }

  function queueReview(value) {
    if (!["timeline", "notifications"].includes(value?.source)) return null;
    const clean = (text) => typeof text === "string" ? text.trim().slice(0, 140) : "";
    const reason = clean(value.reason);
    return reason ? { source: value.source, reason, angle: clean(value.angle) } : null;
  }

  function updateQueue(action, message, queue, post, now) {
    const position = queue.findIndex((entry) => entry.id === post.id);
    let entry = queue[position] ?? null;

    if (action === "queueGet") return { entry };

    if (action === "queueSave") {
      const draft = readText(message.draft, MAX_DRAFT_LENGTH, "草稿");
      if (!entry) {
        entry = {
          id: post.id, url: post.url, status: "pending", draft: "", createdAt: now,
          updatedAt: now, handledAt: null, confirmedReply: false
        };
        queue.unshift(entry);
      } else if (post.named && entry.url.startsWith("https://x.com/i/web/status/")) {
        entry.url = post.url;
      }
      if (draft) setDraft(entry, draft, now);
      if (!entry.review) {
        const review = queueReview(message.review);
        if (review) entry.review = review;
      }
      return { entry };
    }

    if (action === "recordDraft") {
      if (entry) setDraft(entry, message.text, now);
      return { entry };
    }

    if (!entry) throw new Error("队列中已找不到这条原帖。");

    if (action === "queueDelete") {
      queue.splice(position, 1);
      return { entry: null };
    }

    if (action === "queueDraft") {
      setDraft(entry, readText(message.draft, MAX_DRAFT_LENGTH, "草稿"), now);
      return { entry };
    }

    if (!QUEUE_STATUSES.has(message.status)) throw new Error("请选择有效的队列状态。");
    if (message.status === "draft" && !entry.draft) throw new Error("保存草稿后可以使用「有草稿」状态。");
    entry.status = message.status;
    entry.updatedAt = now;
    entry.handledAt = entry.status === "handled" ? now : null;
    entry.confirmedReply = entry.status === "handled" && message.confirmedReply === true;
    return { entry };
  }

  function updateStyle(action, message, style, now) {
    if (action === "styleSave") {
      style.rules = readText(message.rules, MAX_RULE_LENGTH, "风格规则");
      style.enabled = message.enabled === true;
      style.sendSamples = message.sendSamples === true;
      return { style };
    }

    const index = style.samples.findIndex((sample) => sample.id === message.id);
    if (action === "sampleDelete") {
      if (index < 0) throw new Error("这条样本已删除。");
      style.samples.splice(index, 1);
      return { sample: null };
    }

    const text = readText(message.text, MAX_SAMPLE_LENGTH, "风格样本");
    if (!text) throw new Error("请输入要保存在本机的风格样本。");
    if (action === "sampleAdd") {
      const duplicate = style.samples.find((sample) => sample.text === text);
      if (duplicate) return { sample: duplicate };
      if (style.samples.length >= MAX_STORED_SAMPLES) {
        throw new Error("当前账号已保存 " + MAX_STORED_SAMPLES + " 条样本，请先删除一条。");
      }
      const sample = { id: crypto.randomUUID(), text, selected: false, createdAt: now };
      style.samples.unshift(sample);
      return { sample };
    }

    if (index < 0) throw new Error("这条样本已删除。");
    const sample = style.samples[index];
    sample.text = text;
    sample.selected = message.selected === true;
    return { sample };
  }

  function viewWorkspace(workspace, requestedAccount) {
    const account = normalizeAccount(requestedAccount ?? workspace.recentAccount);
    const data = accountData(workspace, account);
    return {
      account,
      accounts: Object.keys(workspace.accounts).map((key) => key.slice(1)).filter(Boolean).sort(),
      queue: data.queue,
      style: account ? data.style : null
    };
  }

  async function runAction(action, message) {
    const keys = action === "recordDraft" ? [WORKSPACE_KEY, LEGACY_KEY] : [WORKSPACE_KEY];
    const stored = await chrome.storage.local.get(keys);
    const workspace = stored[WORKSPACE_KEY] ?? { accounts: {}, recentAccount: "" };
    if (action === "workspace") return viewWorkspace(workspace, message.account);
    const account = normalizeAccount(message.account);
    const data = accountData(workspace, account);
    const now = Date.now();
    let result;
    const changes = { [WORKSPACE_KEY]: workspace };

    switch (action) {
      case "noteAccount":
        if (!account || workspace.recentAccount === account) return { account };
        result = { account };
        break;
      case "queueGet":
        return updateQueue(action, message, data.queue, normalizePost(message.url), now);
      case "queueSave":
      case "queueDelete":
      case "queueDraft":
      case "queueStatus":
        result = updateQueue(action, message, data.queue, normalizePost(message.url), now);
        break;
      case "recordDraft": {
        const text = readText(message.text, MAX_DRAFT_LENGTH, "草稿");
        if (!text) throw new Error("当前草稿为空。");
        const post = normalizePost(message.url);
        const repliedLog = stored[LEGACY_KEY] ?? {};
        repliedLog[post.raw] = { text, at: now };
        changes[LEGACY_KEY] = repliedLog;
        if (account && text.length <= REVIEW_DRAFT_LENGTH) {
          const earlier = (data.recentDrafts || []).filter((entry) => entry.postId !== post.id);
          data.recentDrafts = [{ postId: post.id, text }, ...earlier].slice(0, RECENT_DRAFT_COUNT);
        }
        result = updateQueue(action, { text }, data.queue, post, now);
        break;
      }
      case "styleSave":
      case "sampleAdd":
      case "sampleSave":
      case "sampleDelete":
        if (!account) throw new Error("请先确认当前 X 账号，再保存风格。");
        result = updateStyle(action, message, data.style, now);
        break;
      default:
        throw new Error("未知的工作台操作。");
    }

    if (account) workspace.recentAccount = account;
    await chrome.storage.local.set(changes);
    return result;
  }

  async function handle(message, sender) {
    const action = message.type.slice("assistant:".length);
    if (!isWorkbench(sender) && !(CONTENT_ACTIONS.has(action) && isXContent(sender))) {
      throw new Error("请在 X 页面使用当前操作，或打开 X 助手工作台。");
    }
    if (action === "queueSave" && message.review && !isWorkbench(sender)) {
      throw new Error("确认筛选结果请使用 X 助手工作台。");
    }
    return serialize(() => runAction(action, message));
  }

  function preferredLanguage(text) {
    const sample = text.slice(0, 3000);
    const han = sample.match(/\p{Script=Han}/gu)?.length ?? 0;
    const latin = sample.match(/\p{Script=Latin}/gu)?.length ?? 0;
    if (!han && !latin) return "";
    return han * 2 >= latin ? "han" : "latin";
  }

  function topicTerms(text) {
    const words = wordSegments.segment(text.slice(0, 3000).normalize("NFKC").toLowerCase());
    const terms = new Set();
    for (const { isWordLike, segment } of words) {
      if (isWordLike && segment.length >= 2 && !/^\d+$/.test(segment)) terms.add(segment);
    }
    return terms;
  }

  function rankedSamples(samples, post) {
    const language = preferredLanguage(post);
    const postTerms = topicTerms(post);
    const selected = samples.filter((sample) => sample.selected).map((sample) => ({
      text: sample.text,
      languageMatch: Number(Boolean(language) && preferredLanguage(sample.text) === language),
      topicMatch: [...topicTerms(sample.text)].filter((term) => postTerms.has(term)).length
    }));
    selected.sort((left, right) => right.languageMatch - left.languageMatch || right.topicMatch - left.topicMatch);
    return selected.slice(0, MAX_SENT_SAMPLES).map((sample) => sample.text);
  }

  function getStyle(value, post = "") {
    return serialize(async () => {
      const account = normalizeAccount(value);
      const empty = { rules: "", samples: [] };
      if (!account) return empty;
      const stored = await chrome.storage.local.get([WORKSPACE_KEY]);
      const style = stored[WORKSPACE_KEY]?.accounts["@" + account]?.style;
      if (!style?.enabled) return empty;

      return {
        rules: style.rules,
        samples: style.sendSamples ? rankedSamples(style.samples, typeof post === "string" ? post : "") : []
      };
    });
  }

  function getDraftReview(value, url) {
    return serialize(async () => {
      const account = normalizeAccount(value);
      if (!account || !url) return [];
      const post = normalizePost(url);
      const stored = await chrome.storage.local.get([WORKSPACE_KEY]);
      const drafts = stored[WORKSPACE_KEY]?.accounts["@" + account]?.recentDrafts || [];
      return drafts.filter((draft) => draft.postId !== post.id).map((draft) => draft.text);
    });
  }

  globalThis.AssistantState = { handle, getStyle, getDraftReview };
})();
