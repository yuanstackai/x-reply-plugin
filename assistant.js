(() => {
  const $ = (id) => document.getElementById(id);
  const accountSelect = $("account");
  const queueList = $("queue-list");
  const sampleList = $("sample-list");
  const date = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const queueCards = new Map();
  const sampleCards = new Map();
  let requestedAccount;
  let visibleAccount;
  let loadNumber = 0;
  let refreshTimer;
  let rulesDirty = false;
  let accountSelection = 0;
  const reviewPanel = XAssistantReviewFlow.createPanel(switchReviewAccount);

  async function switchReviewAccount(account) {
    const selection = ++accountSelection;
    if (account) await request("noteAccount", { account });
    if (selection !== accountSelection) return false;
    requestedAccount = account;
    await refresh();
    return selection === accountSelection && visibleAccount === account;
  }

  function notice(message, error = false) {
    const status = $("feedback");
    status.dataset.error = String(error);
    status.textContent = message;
  }

  async function request(action, values) {
    const result = await chrome.runtime.sendMessage({ type: "assistant:" + action, ...values });
    if (!result?.ok) throw new Error(result?.error || "扩展后台暂不可用。");
    return result;
  }

  async function withControl(control, operation) {
    if (control.disabled) return;
    control.disabled = true;
    try {
      await operation();
    } catch (error) {
      notice(error.message, true);
    } finally {
      control.disabled = false;
    }
  }

  function bindForm(form, operation) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      withControl(event.submitter || form.querySelector('[type="submit"]'), operation);
    });
  }

  function bindLocalText(node, textarea, id, label, value) {
    textarea.id = id;
    textarea.value = value;
    node.querySelector(label).htmlFor = id;
    textarea.addEventListener("input", () => { node.dataset.dirty = "true"; });
  }

  function queueCard(entry, account) {
    const node = $("queue-template").content.firstElementChild.cloneNode(true);
    const link = node.querySelector(".original-link");
    const time = node.querySelector("time");
    const locator = /^https:\/\/x\.com\/(?:([a-zA-Z0-9_]{1,15})\/status|i\/web\/status)\/([1-9][0-9]{0,19})$/.exec(entry.url);
    if (locator) {
      link.href = locator[0];
      const post = locator[1] ? "@" + locator[1] + " · " + locator[2] : "帖子 " + locator[2];
      link.setAttribute("aria-label", "打开原帖 " + post);
      node.querySelector(".post-id").textContent = post;
    } else {
      link.removeAttribute("href");
      link.textContent = "原帖链接不可用";
    }
    time.dateTime = new Date(entry.createdAt).toISOString();
    time.textContent = date.format(entry.createdAt);
    time.title = "加入队列时间";

    const provenance = entry.review;
    if (provenance?.reason) {
      node.querySelector(".queue-review").hidden = false;
      node.querySelector(".queue-review-source").textContent =
        provenance.source === "notifications" ? "来自 X 通知筛选" : "来自 X 时间线筛选";
      node.querySelector(".queue-review-reason").textContent = provenance.reason;
      const angle = node.querySelector(".queue-review-angle");
      angle.textContent = provenance.angle || "";
      angle.hidden = !provenance.angle;
    }

    const status = node.querySelector('[data-control="status"]');
    status.querySelector('[value="draft"]').disabled = !entry.draft;
    status.value = entry.confirmedReply ? "confirmed" : entry.status;
    let previousStatus = status.value;
    const values = { account, url: entry.url };
    status.addEventListener("change", () => {
      const confirmed = status.value === "confirmed";
      withControl(status, async () => {
        try {
          await request("queueStatus", { ...values, status: confirmed ? "handled" : status.value, confirmedReply: confirmed });
          previousStatus = status.value;
          await refresh();
          notice(confirmed ? "已标记为「我已回复」。" : "队列状态已更新。");
        } catch (error) {
          status.value = previousStatus;
          throw error;
        }
      });
    });

    const draft = node.querySelector('[data-control="draft"]');
    bindLocalText(node, draft, "draft-" + entry.id, ".draft-form label", entry.draft);
    node.querySelector("summary").textContent = entry.draft ? "查看或修改草稿" : "写本地草稿";
    bindForm(node.querySelector(".draft-form"), async () => {
      const text = draft.value;
      await request("queueDraft", { ...values, draft: text });
      if (draft.value === text) delete node.dataset.dirty;
      await refresh();
      notice(text.trim() ? "草稿已保存在本机。" : "本地草稿已清空。");
    });

    const remove = node.querySelector(".delete-entry");
    remove.addEventListener("click", () => withControl(remove, async () => {
      await request("queueDelete", values);
      await refresh();
      notice("原帖已从这个账号的队列中移除。");
    }));
    return node;
  }

  function sampleCard(sample, account) {
    const node = $("sample-template").content.firstElementChild.cloneNode(true);
    node.querySelector(".sample-preview").textContent = sample.text;
    node.querySelector("summary").textContent = sample.selected ? "编辑样本 · 已选原文" : "编辑样本 · 仅本机";
    const text = node.querySelector("textarea");
    const form = node.querySelector(".sample-edit");
    const selected = form.elements.namedItem("selected");
    bindLocalText(node, text, "sample-" + sample.id, ".sample-edit label.sr-only", sample.text);
    selected.checked = sample.selected;
    selected.addEventListener("change", () => { node.dataset.dirty = "true"; });

    bindForm(form, async () => {
      const value = text.value;
      const checked = selected.checked;
      await request("sampleSave", { account, id: sample.id, text: value, selected: checked });
      if (text.value === value && selected.checked === checked) delete node.dataset.dirty;
      await refresh();
      notice("样本已更新。");
    });

    const remove = node.querySelector(".delete-sample");
    remove.addEventListener("click", () => withControl(remove, async () => {
      await request("sampleDelete", { account, id: sample.id });
      await refresh();
      notice("已删除这条样本。");
    }));
    return node;
  }

  function syncRecords(list, cache, records, makeCard, account) {
    const allIds = new Set(records.map((record) => record.id));
    for (const [id, card] of cache) {
      if (!allIds.has(id)) {
        card.node.remove();
        cache.delete(id);
      }
    }

    records.forEach((record, index) => {
      const snapshot = JSON.stringify(record);
      const previous = cache.get(record.id);
      let card = previous?.node;

      if (!card || previous.snapshot !== snapshot && card.dataset.dirty !== "true") {
        const focused = card?.contains(document.activeElement) ? document.activeElement.dataset.control : "";
        const replacement = makeCard(record, account);
        if (card) {
          replacement.querySelector("details").open = card.querySelector("details").open;
          card.replaceWith(replacement);
          if (focused) replacement.querySelector('[data-control="' + focused + '"]')?.focus({ preventScroll: true });
        }
        card = replacement;
        cache.set(record.id, { node: card, snapshot });
      }

      if (list.children[index] !== card) list.insertBefore(card, list.children[index] || null);
    });
  }

  function renderAccounts(workspace) {
    const names = ["", ...workspace.accounts];
    if (JSON.stringify([...accountSelect.options].map((option) => option.value)) !== JSON.stringify(names)) {
      accountSelect.replaceChildren(...names.map((name) => new Option(name ? "@" + name : "未识别账号", name)));
    }
    accountSelect.value = workspace.account;
    accountSelect.disabled = false;
  }

  function renderWorkspace(workspace) {
    if (visibleAccount !== workspace.account) {
      queueList.replaceChildren();
      sampleList.replaceChildren();
      queueCards.clear();
      sampleCards.clear();
      if (visibleAccount !== undefined) $("sample-form").reset();
      visibleAccount = workspace.account;
      reviewPanel.setAccount(visibleAccount);
      rulesDirty = false;
    }

    renderAccounts(workspace);
    syncRecords(queueList, queueCards, workspace.queue, queueCard, workspace.account);
    $("queue-empty").textContent = "这个账号的队列为空。也可以在 X 原帖旁点「稍后回复」。";
    $("queue-empty").hidden = workspace.queue.length > 0;

    const style = workspace.style;
    $("style-unavailable").hidden = Boolean(style);
    $("style-content").hidden = !style;
    if (!style) return;
    if (!rulesDirty) {
      $("style-rules").value = style.rules;
      $("style-enabled").checked = style.enabled;
      $("style-share").checked = style.sendSamples;
    }
    syncRecords(sampleList, sampleCards, style.samples, sampleCard, workspace.account);
    $("sample-empty").hidden = style.samples.length > 0;
  }

  async function refresh() {
    const load = ++loadNumber;
    const workspace = await request("workspace", { account: requestedAccount });
    if (load !== loadNumber) return;
    requestedAccount = workspace.account;
    renderWorkspace(workspace);
  }

  function show(page) {
    for (const name of ["queue", "review", "style"]) {
      $("show-" + name).setAttribute("aria-pressed", String(name === page));
      $(name + "-page").hidden = name !== page;
    }
    reviewPanel.setVisible(page === "review");
  }

  $("show-queue").addEventListener("click", () => show("queue"));
  $("show-review").addEventListener("click", () => show("review"));
  $("show-style").addEventListener("click", () => show("style"));

  accountSelect.addEventListener("change", () => withControl(accountSelect, async () => {
    ++accountSelection;
    requestedAccount = accountSelect.value;
    reviewPanel.setAccount(requestedAccount);
    try {
      await refresh();
    } catch (error) {
      requestedAccount = visibleAccount;
      accountSelect.value = visibleAccount;
      reviewPanel.setAccount(visibleAccount);
      throw error;
    }
  }));

  const accountForm = $("account-form");
  bindForm(accountForm, async () => {
    const selection = ++accountSelection;
    const response = await request("noteAccount", { account: $("account-name").value });
    if (selection !== accountSelection) return;
    requestedAccount = response.account;
    reviewPanel.setAccount(requestedAccount);
    await refresh();
    accountForm.reset();
    $("add-account").open = false;
    accountSelect.focus();
    notice("账号标签已添加。");
  });

  const queueForm = $("queue-form");
  bindForm(queueForm, async () => {
    const field = $("post-url");
    const url = field.value;
    await request("queueSave", { account: visibleAccount, url });
    if (field.value === url) queueForm.reset();
    await refresh();
    field.focus();
    notice("原帖已保存在本机队列。");
  });

  const rulesForm = $("rules-form");
  rulesForm.addEventListener("input", () => { rulesDirty = true; });
  bindForm(rulesForm, async () => {
    const account = visibleAccount;
    const rules = $("style-rules").value;
    const enabled = $("style-enabled").checked;
    const sendSamples = $("style-share").checked;
    await request("styleSave", { account, rules, enabled, sendSamples });
    if (visibleAccount === account && $("style-rules").value === rules
      && $("style-enabled").checked === enabled && $("style-share").checked === sendSamples) {
      rulesDirty = false;
    }
    await refresh();
    notice("风格设置已保存。");
  });

  const sampleForm = $("sample-form");
  bindForm(sampleForm, async () => {
    const account = visibleAccount;
    const text = $("new-sample").value;
    await request("sampleAdd", { account, text });
    if (visibleAccount === account && $("new-sample").value === text) sampleForm.reset();
    await refresh();
    notice("样本已保存在本机。");
  });

  function refreshQuietly() {
    refresh().catch((error) => notice(error.message, true));
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.xAssistantWorkspace) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refreshQuietly, 75);
  });
  refreshQuietly();
})();
