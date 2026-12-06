// An explicit local capture, an optional model review, and an explicit queue write.
(() => {
  const SOURCES = { timeline: "首页时间线", notifications: "通知" };
  const VERDICTS = { reply: "建议回复", skip: "建议跳过", defer: "暂缓判断" };
  const BATCH_PREFIX = "xAssistantReview:";

  function tabSource(tab) {
    if (!Number.isInteger(tab?.id) || !tab.url) return "";
    try {
      const url = new URL(tab.url);
      if (url.origin !== "https://x.com" || url.username || url.password) return "";
      if (/^\/(?:home\/?)?$/.test(url.pathname)) return "timeline";
      if (/^\/notifications(?:\/|$)/.test(url.pathname)) return "notifications";
    } catch {
      // Tabs can disappear or navigate while the chooser is open.
    }
    return "";
  }

  function normalizeAccount(value) {
    if (typeof value !== "string") return "";
    const account = value.trim().replace(/^@/, "").toLowerCase();
    return /^[a-z0-9_]{1,15}$/.test(account) ? account : "";
  }

  function postLink(value, id) {
    if (typeof value !== "string" || typeof id !== "string") return "";
    const prefix = /^https:\/\/x\.com(?::443)?(\/[^?#]*)(?:[?#]|$)/i.exec(value)?.[1];
    const match = /^\/(?:[a-zA-Z0-9_]{1,15}\/status|i\/web\/status)\/([1-9][0-9]{0,19})\/?$/.exec(prefix);
    return match?.[1] === id ? "https://x.com" + prefix.replace(/\/$/, "") : "";
  }

  function batchKey(account, source) {
    return BATCH_PREFIX + "@" + account + ":" + source;
  }

  function normalizePosts(values) {
    const ids = new Set();
    const posts = [];
    for (const item of Array.isArray(values) ? values : []) {
      const url = postLink(item?.url, item?.id);
      if (!url || ids.has(item.id)) continue;
      ids.add(item.id);
      posts.push({
        id: item.id,
        url,
        text: typeof item.text === "string" ? item.text : "",
        own: item.own === true,
        private: item.private === true,
        imageOnly: item.imageOnly === true
      });
    }
    return posts;
  }

  function normalizeReviews(values, posts) {
    const ids = new Set(posts.map((post) => post.id));
    const reviews = [];
    for (const item of Array.isArray(values) ? values : []) {
      if (!ids.has(item?.id) || !Object.hasOwn(VERDICTS, item.verdict)) continue;
      const reason = typeof item.reason === "string" ? item.reason.trim().slice(0, 500) : "";
      if (!reason) continue;
      ids.delete(item.id);
      reviews.push({
        id: item.id,
        verdict: item.verdict,
        reason,
        angle: typeof item.angle === "string" ? item.angle.trim().slice(0, 500) : "",
        locked: item.locked === true
      });
    }
    return reviews;
  }

  function create({ sendTab, sendWorker, storage, storageError = () => {} }) {
    const latest = new Map();
    let writing = Promise.resolve();

    async function save(batch) {
      const key = batchKey(batch.account, batch.source);
      latest.set(key, batch);
      const write = writing.then(() => storage.set({ [key]: batch }));
      writing = write.catch(storageError);
      await writing;
      return batch;
    }

    async function restore(value, source) {
      const account = normalizeAccount(value);
      if (!Object.hasOwn(SOURCES, source) || !account && source === "notifications") return null;
      const key = batchKey(account, source);
      if (!latest.has(key)) {
        const result = await storage.get([key]);
        const stored = result[key];
        const agrees = stored?.account === account && stored.source === source;
        if (!latest.has(key)) latest.set(key, agrees ? stored : null);
      }
      return latest.get(key);
    }

    async function capture(tab) {
      const source = tabSource(tab);
      if (!source) throw new Error("请选择 X 首页时间线或通知页面。");
      let response;
      try {
        response = await sendTab(tab.id, { type: "assistantCaptureVisible" });
      } catch {
        throw new Error("无法读取这个 X 标签页。请切到该页并确认帖子已加载，再重新读取。");
      }
      if (!response?.ok) throw new Error(response?.error || "没有读到当前可见帖。");
      if (response.source !== source) throw new Error("X 页面已切换。请重新选择来源标签页。");
      const account = normalizeAccount(response.account);
      if (!account && source === "notifications") throw new Error("未能识别当前 X 账号，暂不读取这批通知。");
      const posts = normalizePosts(response.posts);
      if (!posts.length) throw new Error("当前可见区域没有可筛选的 X 原帖。");
      return save({
        id: crypto.randomUUID(), account, source, createdAt: Date.now(), posts,
        reviews: [], mode: "", warning: "", topics: "", checked: [], queued: []
      });
    }

    function current(batch) {
      if (!batch) throw new Error("请先读取当前可见帖。");
      const found = latest.get(batchKey(batch.account, batch.source));
      if (found?.id !== batch.id) throw new Error("这批帖子已有更新，请重新查看当前结果。");
      return found;
    }

    async function analyze(batch, topics) {
      const snapshot = current(batch);
      const context = typeof topics === "string" ? topics.trim().slice(0, 200) : "";
      const { account, source, posts } = snapshot;
      const result = await sendWorker({ type: "reviewPosts", account, source, posts, topics: context });
      if (!result?.ok) throw new Error(result?.error || "筛选失败，可以用这批可见帖再试一次。");
      if (result.mode !== "model" && result.mode !== "local") throw new Error("未收到可用的筛选结果。");
      const checkedAgainst = current(snapshot);
      const reviews = normalizeReviews(result.reviews, posts);
      const available = new Set(reviews.filter((review) => !review.locked).map((review) => review.id));
      return save({
        ...checkedAgainst,
        reviews,
        topics: context,
        checked: checkedAgainst.checked.filter((id) => available.has(id)),
        mode: result.mode,
        warning: typeof result.warning === "string" ? result.warning.slice(0, 300) : ""
      });
    }

    async function setChecked(batch, id, checked) {
      const snapshot = current(batch);
      if (snapshot.queued.includes(id) || !snapshot.reviews.some((review) => review.id === id && !review.locked)) {
        return snapshot;
      }
      const selected = new Set(snapshot.checked);
      if (checked) selected.add(id);
      else selected.delete(id);
      return save({ ...snapshot, checked: [...selected] });
    }

    async function confirm(batch) {
      const snapshot = current(batch);
      const jobs = snapshot.reviews.filter((review) =>
        !review.locked && snapshot.checked.includes(review.id) && !snapshot.queued.includes(review.id)
      );
      if (!jobs.length) return { batch: snapshot, added: 0, errors: [] };

      const outcomes = await Promise.allSettled(jobs.map(async (item) => {
        const post = snapshot.posts.find((entry) => entry.id === item.id);
        const result = await sendWorker({
          type: "assistant:queueSave", account: snapshot.account, url: post.url,
          review: { reason: item.reason, angle: item.angle, source: snapshot.source }
        });
        if (!result?.ok) throw new Error(result?.error || "有条目未能加入队列。");
        return post.id;
      }));
      const succeeded = outcomes.filter((result) => result.status === "fulfilled").map((result) => result.value);
      const errors = outcomes.filter((result) => result.status === "rejected").map((result) => result.reason);
      const now = current(snapshot);
      const result = await save({
        ...now,
        checked: now.checked.filter((id) => !succeeded.includes(id)),
        queued: [...now.queued, ...succeeded]
      });
      return { batch: result, added: succeeded.length, errors };
    }

    return { capture, analyze, setChecked, confirm, restore };
  }

  function createPanel(switchAccount) {
    const $ = (id) => document.getElementById(id);
    const chooser = $("review-tab");
    const captureButton = $("review-capture");
    const analyzeButton = $("review-analyze");
    const confirmButton = $("review-confirm");
    const date = new Intl.DateTimeFormat("zh-CN", {
      month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
    });
    const flow = create({
      async sendTab(id, message) {
        const tab = await chrome.tabs.get(id);
        if (!tabSource(tab) || !tab.active) throw new Error("请先切到所选 X 标签页");
        try {
          return await chrome.tabs.sendMessage(id, message);
        } catch {
          await chrome.scripting.executeScript({ target: { tabId: id }, files: ["review-capture.js"] });
          return chrome.tabs.sendMessage(id, message);
        }
      },
      sendWorker: (message) => chrome.runtime.sendMessage(message),
      storage: chrome.storage.session,
      storageError: () => tell("浏览器未能保留本次操作。重新打开工作台后，结果可能没有保存。", true)
    });
    let account;
    let source = "timeline";
    let visible = false;
    let tabs = [];
    let batch = null;
    let topicsBatch = null;
    let operation = "";
    let viewVersion = 0;
    let tabSelection = 0;
    let queryVersion = 0;
    let tabRefreshTimer;

    function tell(message, error = false) {
      const feedback = $("review-feedback");
      feedback.dataset.error = String(error);
      feedback.textContent = message;
    }

    function updateControls() {
      captureButton.disabled = Boolean(operation) || !chooser.value;
      analyzeButton.disabled = Boolean(operation) || !batch;
      confirmButton.disabled = Boolean(operation) || !batch?.checked.length;
      $("review-selection").textContent = "已勾选 " + (batch?.checked.length || 0) + " 条";
      for (const checkbox of $("review-results").querySelectorAll(".review-check")) {
        checkbox.disabled = Boolean(operation);
      }
    }

    function currentView(candidate) {
      return account === candidate.account && source === candidate.source;
    }

    function resultCard(post, review) {
      const node = $("review-template").content.firstElementChild.cloneNode(true);
      const excerpt = node.querySelector(".review-excerpt");
      excerpt.textContent = post.text || (post.imageOnly ? "当前可见内容以图片为主。" : "当前可见卡片没有文字片段。");
      const link = node.querySelector(".review-link");
      const url = postLink(post.url, post.id);
      if (url) link.href = url;
      else link.hidden = true;
      const verdict = node.querySelector(".review-verdict");
      verdict.textContent = review ? VERDICTS[review.verdict] : "待筛选";
      if (review) {
        const reason = node.querySelector(".review-reason");
        reason.hidden = false;
        reason.textContent = review.reason;
        const angle = node.querySelector(".review-angle");
        angle.hidden = !review.angle;
        angle.textContent = review.angle ? "切入点 · " + review.angle : "";
      }

      const queued = batch.queued.includes(post.id);
      node.querySelector(".review-queued").hidden = !queued;
      if (review && !review.locked && !queued) {
        const checkbox = node.querySelector(".review-check");
        node.querySelector(".review-label").hidden = false;
        checkbox.checked = batch.checked.includes(post.id);
        checkbox.setAttribute("aria-label", "勾选原帖 " + post.id + " 加入待回复");
        checkbox.addEventListener("change", () => {
          const snapshot = batch;
          flow.setChecked(snapshot, post.id, checkbox.checked).then(async () => {
            const updated = await flow.restore(snapshot.account, snapshot.source);
            if (currentView(snapshot) && batch?.id === updated?.id) {
              batch = updated;
              updateControls();
            }
          }).catch((error) => tell(error.message, true));
        });
      }
      return node;
    }

    function render() {
      for (const name of Object.keys(SOURCES)) {
        $("review-" + name).setAttribute("aria-pressed", String(source === name));
      }
      $("review-empty").hidden = Boolean(batch);
      $("review-empty").textContent = source === "notifications" && !account
        ? "识别 X 账号后，这里会显示该账号的通知筛选结果。"
        : "当前账号在这个来源还没有待查看的结果。";
      $("review-batch").hidden = !batch;
      const list = $("review-results");
      if (!batch) {
        list.replaceChildren();
        updateControls();
        return;
      }

      const owner = batch.account ? "@" + batch.account : "未识别账号";
      const mode = batch.mode === "model" ? "模型筛选" : batch.mode === "local" ? "本地筛选" : "待筛选";
      $("review-summary").textContent = [owner, SOURCES[batch.source], date.format(batch.createdAt),
        batch.posts.length + " 条", mode].join(" · ");
      if (topicsBatch !== batch.id) {
        $("review-topics").value = batch.topics;
        topicsBatch = batch.id;
      }
      const reviews = new Map(batch.reviews.map((item) => [item.id, item]));
      list.replaceChildren(...batch.posts.map((post) => resultCard(post, reviews.get(post.id))));
      $("review-confirm-row").hidden = !batch.reviews.length;
      updateControls();
    }

    async function loadView({ preserve = false } = {}) {
      const version = ++viewVersion;
      if (!preserve) {
        batch = null;
        render();
      }
      if (!visible || account === undefined) return;
      try {
        const restored = await flow.restore(account, source);
        if (version === viewVersion) {
          batch = restored;
          render();
          if (batch?.warning) tell(batch.warning);
        }
      } catch (error) {
        if (version === viewVersion) tell(error.message || "暂时无法查看这批筛选结果。", true);
      }
    }

    async function loadTabs() {
      const query = ++queryVersion;
      try {
        const found = await chrome.tabs.query({ currentWindow: true, url: "https://x.com/*" });
        if (query !== queryVersion || !visible) return;
        const prior = chooser.value;
        tabs = found.filter((item) => tabSource(item));
        const selected = tabs.find((item) => item.active)
          || tabs.find((item) => String(item.id) === prior) || (tabs.length === 1 ? tabs[0] : null);
        chooser.replaceChildren(new Option(tabs.length ? "选择首页时间线或通知" : "当前窗口暂无可用的 X 标签页", ""));
        for (const tab of tabs) {
          const extra = tabs.filter((item) => tabSource(item) === tabSource(tab)).length > 1
            ? " · 标签页 " + (tab.index + 1) : "";
          chooser.add(new Option(SOURCES[tabSource(tab)] + extra + (tab.active ? " · 当前" : ""), String(tab.id)));
        }
        chooser.value = selected ? String(selected.id) : "";
        chooser.disabled = !tabs.length;
        updateControls();
      } catch (error) {
        if (query === queryVersion) tell(error.message || "无法查看当前窗口的 X 标签页。", true);
      }
    }

    async function perform(name, job) {
      if (operation) return;
      operation = name;
      const before = viewVersion;
      updateControls();
      try {
        await job();
      } catch (error) {
        if (before === viewVersion) tell(error.message, true);
      } finally {
        operation = "";
        updateControls();
      }
    }

    chooser.addEventListener("change", () => {
      ++tabSelection;
      updateControls();
    });
    $("review-tabs-refresh").addEventListener("click", () => { void loadTabs(); });
    const scheduleTabs = () => {
      if (!visible) return;
      clearTimeout(tabRefreshTimer);
      tabRefreshTimer = setTimeout(loadTabs, 100);
    };
    chrome.tabs.onActivated?.addListener(scheduleTabs);
    chrome.tabs.onRemoved?.addListener(scheduleTabs);
    chrome.tabs.onUpdated?.addListener((_id, change) => {
      if (change.url || change.status === "complete") scheduleTabs();
    });
    for (const name of Object.keys(SOURCES)) {
      $("review-" + name).addEventListener("click", () => {
        if (source === name) return;
        source = name;
        tell("");
        void loadView();
      });
    }

    captureButton.addEventListener("click", () => perform("capture", async () => {
      const tab = tabs.find((item) => String(item.id) === chooser.value);
      const start = viewVersion;
      const selected = tabSelection;
      tell("正在读取所选 X 标签页的可见区域…");
      const captured = await flow.capture(tab);
      if (!visible || start !== viewVersion || selected !== tabSelection) return;
      source = captured.source;
      if (captured.account !== account && !await switchAccount(captured.account)) return;
      if (currentView(captured)) {
        await loadView({ preserve: true });
        if (currentView(captured)) tell("已读取 " + captured.posts.length + " 条可见帖。");
      }
    }));

    analyzeButton.addEventListener("click", () => perform("analyze", async () => {
      const snapshot = batch;
      tell("正在筛选这批可见帖…");
      const analyzed = await flow.analyze(snapshot, $("review-topics").value);
      if (currentView(analyzed)) {
        batch = analyzed;
        render();
        tell(analyzed.warning || "筛选结果已就绪。请勾选你想加入待回复的帖子。");
      }
    }));

    confirmButton.addEventListener("click", () => perform("confirm", async () => {
      const result = await flow.confirm(batch);
      if (currentView(result.batch)) {
        batch = result.batch;
        render();
        if (result.errors.length) {
          tell("已加入 " + result.added + " 条，" + result.errors.length + " 条暂未保存。可以重试未保存的条目。", true);
        } else {
          tell("已将 " + result.added + " 条加入当前账号的待回复队列。");
        }
      }
    }));

    return {
      setAccount(value) {
        if (account === value) return;
        account = value;
        tell("");
        void loadView();
      },
      setVisible(value) {
        if (visible === value) return;
        visible = value;
        if (!visible) ++viewVersion;
        if (visible) {
          void loadTabs();
          void loadView({ preserve: Boolean(batch) });
        }
      }
    };
  }

  globalThis.XAssistantReviewFlow = { create, tabSource, createPanel };
})();
