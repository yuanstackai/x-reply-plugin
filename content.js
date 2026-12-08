// 在 X 回复框旁起草候选。点击候选只填入当前编辑器。
(function () {
  const EDITOR_CONTAINER_SELECTOR = '[data-testid^="tweetTextarea_"][data-testid$="RichTextInputContainer"]';
  const EDITOR_SELECTOR = [
    '[data-testid^="tweetTextarea_"][contenteditable="true"]',
    `${EDITOR_CONTAINER_SELECTOR} [role="textbox"][contenteditable="true"]`
  ].join(", ");
  const POST_SELECTOR = '[data-testid="tweetText"]';
  const TOOLBAR_SELECTOR = '[data-testid="toolBar"], [data-testid="toolBarInline"]';
  const ACTION_SELECTOR = '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]';
  const widgets = new Map();
  let currentPath = location.pathname;
  let attachScheduled = false;

  const QUOTE_SELECTOR = '[data-testid="quoteTweet"], [data-testid="quotedTweet"], [data-testid="card.wrapper"], [role="link"]:not(a)';
  const PROFILE_SELECTOR = '[data-testid="AppTabBar_Profile_Link"][href]';
  const PHOTO_SELECTOR = '[data-testid="tweetPhoto"] img[src]';
  const VIDEO_SELECTOR = 'video, [data-testid="videoPlayer"]';
  const CONVERSATION_SELECTOR = '[aria-label="时间线：对话"], [aria-label="時間軸：對話"], [aria-label="Timeline: Conversation"]';
  const threadPosts = new Map();
  let activePanel;
  let currentAccount = getAccount();

  function isOwnContent(node, article) {
    const card = node.closest(QUOTE_SELECTOR);
    return node.closest("article") === article && (!card || card === article || !article.contains(card));
  }

  function statusPermalink(link) {
    if (!link) return null;
    const url = new URL(link.href);
    const match = url.pathname.match(/^\/(?:[a-z0-9_]{1,15}|i\/web)\/status\/(\d+)\/?$/i);
    if (!match || !["x.com", "twitter.com", "www.x.com", "www.twitter.com"].includes(url.hostname)) return null;
    return { id: match[1], url: `https://x.com${url.pathname.replace(/\/$/, "")}` };
  }

  function articlePermalink(article, statusId) {
    if (!article) return null;
    let fallback = null;
    for (const link of article.querySelectorAll('a[href*="/status/"]')) {
      if (!isOwnContent(link, article) || link.closest(POST_SELECTOR)) continue;
      const post = statusPermalink(link);
      if (!post || (statusId && post.id !== statusId)) continue;
      if (link.querySelector("time")) return post;
      fallback ||= post;
    }
    return fallback;
  }

  function getPostBody(article) {
    if (!article) return null;
    return Array.from(article.querySelectorAll(POST_SELECTOR)).find((node) => isOwnContent(node, article));
  }

  function getPostText(body) {
    if (!body) return "";
    const injectedTranslation = ".immersive-translate-target-wrapper";
    if (!body.querySelector(injectedTranslation)) return body.innerText.trim();
    // 第三方网页翻译加在正文里的文字只供浏览，不参与目标原文或语言识别。
    const original = body.cloneNode(true);
    for (const translated of original.querySelectorAll(injectedTranslation)) translated.remove();
    for (const lineBreak of original.querySelectorAll("br")) lineBreak.replaceWith("\n");
    return original.textContent.trim();
  }

  function matchesPreview(preview, full) {
    const compact = (text) => text.replace(/\s+/g, " ").trim();
    const body = compact(full);
    const shown = compact(preview);
    if (shown === body) return true;
    // X may append an image short link to its truncated reply preview.
    const prefix = shown.replace(/\s+https?:\/\/\s*pic\.(?:x|twitter)\.com\/[a-z0-9_-]+$/i, "")
      .replace(/[\s…]+$/, "");
    return prefix.length >= 120 && body.startsWith(prefix);
  }

  function dialogOriginal(preview, text) {
    const author = [...preview.querySelectorAll('a[href^="/"]')].find((a) =>
      !a.closest(POST_SELECTOR) && isOwnContent(a, preview) && /^\/[a-z0-9_]{1,15}$/i.test(a.pathname));
    if (!author || !text) return null;
    let original = null;
    for (const article of document.querySelectorAll("article")) {
      if (article.closest('[role="dialog"]') || article.parentElement.closest("article")) continue;
      const link = articlePermalink(article);
      if (!link || new URL(link.url).pathname.split("/")[1].toLowerCase() !== author.pathname.slice(1).toLowerCase()) continue;
      if (!matchesPreview(text, getPostText(getPostBody(article)))) continue;
      if (original && original.link.id !== link.id) return null;
      original = { article, link };
    }
    return original;
  }

  function targetImages(article, statusId) {
    if (!article) return [];
    const photos = new Map();
    for (const image of article.querySelectorAll(PHOTO_SELECTOR)) {
      if (!isOwnContent(image, article)) continue;
      const photoOwner = image.closest('a[href*="/status/"]')?.pathname.match(/\/status\/(\d+)(?:\/|$)/)?.[1];
      if (photoOwner && photoOwner !== statusId) continue;
      let src;
      try {
        src = new URL(image.getAttribute("src"));
      } catch {
        continue;
      }
      if (src.origin !== "https://pbs.twimg.com" || src.username || src.password || !src.pathname.startsWith("/media/")) continue;
      const imageId = src.pathname.slice("/media/".length).replace(/\.(?:jpe?g|png)$/i, "");
      if (imageId && !photos.has(imageId)) photos.set(imageId, { url: src.href, image });
      if (photos.size === 4) break;
    }
    return [...photos.values()];
  }

  function targetVideo(article) {
    if (!article) return null;
    const player = [...article.querySelectorAll(VIDEO_SELECTOR)].find((node) => isOwnContent(node, article));
    if (!player) return null;
    const video = player.matches("video") ? player : player.querySelector("video");
    const cover = [video?.poster, ...[...player.querySelectorAll("img[src]")].map((img) => img.src)]
      .find((url) => /^https:\/\/pbs\.twimg\.com\/(?:amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb)\//.test(url ?? ""));
    return { video, cover };
  }

  function videoInput(post) {
    const target = targetVideo(post.article) ?? targetVideo(post.originalArticle);
    const video = target?.video;
    if (video?.readyState >= 2 && video.videoWidth && (video.currentTime > 0 || !target.cover)) {
      try {
        const frame = document.createElement("canvas");
        const scale = Math.min(1, 960 / Math.max(video.videoWidth, video.videoHeight));
        frame.width = Math.max(1, Math.round(video.videoWidth * scale));
        frame.height = Math.max(1, Math.round(video.videoHeight * scale));
        frame.getContext("2d").drawImage(video, 0, 0, frame.width, frame.height);
        return { kind: "frame", data: frame.toDataURL("image/jpeg", .76) };
      } catch {
        // Some X video players allow playback but keep their pixels cross-origin.
      }
    }
    return target?.cover ? { kind: "cover", url: target.cover } : null;
  }

  function previewPhoto(photo, index, signal) {
    const { image } = photo;
    const preview = document.createElement("canvas");
    preview.width = 180;
    preview.height = 108;
    preview.setAttribute("role", "img");
    preview.setAttribute("aria-label", image.alt || `当前帖图片 ${index + 1}`);
    const context = preview.getContext("2d");
    function draw() {
      if (!context || !image.naturalWidth || !image.naturalHeight) return;
      const scale = Math.min(preview.width / image.naturalWidth, preview.height / image.naturalHeight);
      const width = image.naturalWidth * scale;
      const height = image.naturalHeight * scale;
      context.clearRect(0, 0, preview.width, preview.height);
      context.drawImage(image, (preview.width - width) / 2, (preview.height - height) / 2, width, height);
    }
    // 直接复用 X 已加载的图片，预览无需单独请求 CDN。
    if (image.complete) draw();
    else image.addEventListener("load", draw, { once: true, signal });
    return preview;
  }

  function getAccount() {
    const profile = document.querySelector(PROFILE_SELECTOR);
    const handle = profile?.pathname.match(/^\/([a-z0-9_]{1,15})\/?$/i)?.[1];
    return handle?.toLowerCase() || "";
  }

  function getPost(editor) {
    const dialog = editor.closest('[role="dialog"]');
    const statusId = location.pathname.match(/\/status\/(\d+)(?:\/|$)/)?.[1];
    let article = dialog ? null : editor.closest("article");
    let link = articlePermalink(article);
    let originalArticle;
    let preview;
    if (dialog || (!article && statusId)) {
      for (const candidate of (dialog || document).querySelectorAll("article")) {
        if (candidate.parentElement.closest("article")) continue;
        const permalink = articlePermalink(candidate, dialog ? undefined : statusId);
        if (dialog && !preview && (getPostText(getPostBody(candidate)) || targetImages(candidate, permalink?.id).length)) preview = candidate;
        if (permalink && (!dialog || !preview || candidate === preview)) {
          article = candidate;
          link = permalink;
          break;
        }
      }
    }
    if (!article && preview) {
      article = preview;
      // The reply dialog may show the original author and text without the timestamp link.
      const original = dialogOriginal(preview, getPostText(getPostBody(preview)));
      link = original?.link;
      originalArticle = original?.article;
    }
    const body = getPostBody(originalArticle || article);
    return {
      article,
      originalArticle,
      id: link?.id,
      url: link?.url,
      text: getPostText(body),
      language: body?.lang || "",
      path: location.pathname,
      account: getAccount()
    };
  }

  function photosForPost(post) {
    const photos = targetImages(post.article, post.id);
    return photos.length ? photos : targetImages(post.originalArticle, post.id);
  }

  function postHandle(link) {
    return link?.url.match(/^https:\/\/x\.com\/([a-z0-9_]{1,15})\/status\//i)?.[1] || "";
  }

  function conversationFor(post) {
    const trace = ReplyContext.ancestors(threadPosts, post.id);
    if (trace.complete || trace.turns.length) {
      return { ...ReplyContext.limit(trace.turns, post.account), incomplete: !trace.complete };
    }

    const cell = (post.originalArticle || post.article)?.closest('[data-testid="cellInnerDiv"]');
    const focalId = location.pathname.match(/\/status\/(\d+)(?:\/|$)/)?.[1];
    const turns = [];
    // X's detail timeline places its own ancestors before the focal post, and replies after it.
    if (post.id && post.id === focalId && cell?.closest(CONVERSATION_SELECTOR)) {
      for (let previous = cell.previousElementSibling; previous; previous = previous.previousElementSibling) {
        if (!previous.matches('[data-testid="cellInnerDiv"]')) continue;
        const article = previous.querySelector("article");
        if (!article?.getClientRects().length) continue;
        const link = articlePermalink(article);
        if (!link || link.id === post.id || turns.some((row) => row.id === link.id)) continue;
        const text = getPostText(getPostBody(article));
        if (text) turns.unshift({ id: link.id, author: postHandle(link), text });
      }
    }
    return { ...ReplyContext.limit(turns, post.account), incomplete: Boolean(turns.length || threadPosts.get(post.id)?.parentId) };
  }

  function getComposerText(editor) {
    return (editor.isContentEditable ? editor : editor.querySelector('[contenteditable="true"]'))?.innerText || "";
  }

  async function insertIntoComposer(editor, text, isCurrent, previousText) {
    const input = editor.isContentEditable ? editor : editor.querySelector('[contenteditable="true"]');
    function beforePaste() {
      return isCurrent() && (previousText === undefined || getComposerText(editor) === previousText);
    }
    if (!input?.isConnected || !beforePaste()) return false;
    input.focus();
    if (document.activeElement !== input) return false;

    if (input.textContent) {
      // 编辑器在获得焦点时会先恢复自己的选区。
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!beforePaste() || document.activeElement !== input) return false;

      const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT);
      const first = walker.nextNode();
      let last = first;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node;

      const selection = window.getSelection();
      if (!first || !selection) return false;
      selection.setBaseAndExtent(first, 0, last, last.length);
      // Draft.js 使用它同步后的选区来处理粘贴。
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!beforePaste() || document.activeElement !== input || selection.isCollapsed) return false;
    }

    if (!beforePaste()) return false;
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    if (input.dispatchEvent(paste)) document.execCommand("insertText", false, text);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return isCurrent() && input.innerText.trim() === text.trim();
  }

  async function sendToWorker(message) {
    let response;
    try {
      response = await chrome.runtime.sendMessage(message);
    } catch (error) {
      throw new Error("与扩展后台通信失败：" + error.message);
    }
    if (!response?.ok) throw new Error(response?.error || "扩展后台未返回结果");
    return response;
  }

  function button(label, className) {
    const control = document.createElement("button");
    control.type = "button";
    control.className = className;
    control.textContent = label;
    return control;
  }

  function statusLine(className) {
    const status = document.createElement("div");
    status.className = className;
    status.setAttribute("role", "status");
    return status;
  }

  function closePanel() {
    const open = activePanel;
    activePanel = null;
    open?.dispose?.();
    open?.node.remove();
  }

  function sameTarget(post, editor) {
    if (!editor.isConnected || !editor.matches(EDITOR_SELECTOR) || location.pathname !== post.path) return false;
    const current = getPost(editor);
    const samePost = post.id ? current.id === post.id : current.article === post.article;
    return samePost && current.account === post.account;
  }

  function openPanel(widget, editor, post, className, label) {
    closePanel();
    const node = document.createElement("div");
    node.className = className;
    node.setAttribute("role", "region");
    node.setAttribute("aria-label", label);
    node.addEventListener("click", (event) => event.stopPropagation());
    const status = statusLine("ys-draft-status");
    node.appendChild(status);
    widget.appendChild(node);
    const state = { node, status, isCurrent: () => node.isConnected && sameTarget(post, editor) };
    activePanel = state;
    return state;
  }

  function onQueueClick(widget, editor) {
    const post = getPost(editor);
    const { node, status, isCurrent } = openPanel(widget, editor, post, "ys-queue-panel", "稍后回复");
    if (!post.id) {
      status.textContent = "打开要回复的原帖后，再加入待回复。";
      return;
    }

    const actions = document.createElement("div");
    actions.className = "ys-panel-actions";
    const save = button("加入待回复", "ys-queue-save ys-panel-btn");
    const resume = button("继续草稿", "ys-resume-btn ys-panel-btn");
    const confirm = button("用已保存草稿替换", "ys-resume-confirm ys-panel-btn");
    confirm.hidden = true;
    actions.append(save, resume, confirm);
    node.appendChild(actions);
    status.textContent = "草稿保存在本机，可在工作台查看。";

    const target = { account: post.account, url: post.url };
    let pendingDraft;
    function setBusy(busy) {
      save.disabled = busy;
      resume.disabled = busy;
      confirm.disabled = busy;
    }

    save.addEventListener("click", async () => {
      if (!isCurrent()) return;
      confirm.hidden = true;
      pendingDraft = undefined;
      setBusy(true);
      const draft = getComposerText(editor);
      try {
        await sendToWorker({ type: "assistant:queueSave", ...target, ...(draft.trim() ? { draft } : {}) });
        if (isCurrent()) status.textContent = draft.trim() ? "已加入待回复，并保存当前草稿。" : "已加入待回复。";
      } catch (error) {
        if (isCurrent()) status.textContent = "保存失败：" + error.message;
      } finally {
        setBusy(false);
      }
    });

    async function restoreDraft(draft, previousText) {
      if (!await insertIntoComposer(editor, draft, isCurrent, previousText)) {
        if (isCurrent()) status.textContent = "未确认填入。请核对当前回复框后再试。";
        return;
      }
      status.textContent = "已填入已保存的草稿。";
    }

    resume.addEventListener("click", async () => {
      if (!isCurrent()) return;
      confirm.hidden = true;
      pendingDraft = undefined;
      setBusy(true);
      try {
        const { entry } = await sendToWorker({ type: "assistant:queueGet", ...target });
        if (!isCurrent()) return;
        const draft = entry?.draft;
        if (!draft?.trim()) {
          status.textContent = "这条帖子还没有已保存的草稿。";
          return;
        }
        const currentText = getComposerText(editor);
        if (currentText === draft) {
          status.textContent = "当前回复框已是已保存的草稿。";
        } else if (currentText.trim()) {
          pendingDraft = { draft, currentText };
          confirm.hidden = false;
          status.textContent = "当前回复框已有内容。可先保存当前内容，或确认用已保存草稿替换。";
        } else {
          await restoreDraft(draft, currentText);
        }
      } catch (error) {
        if (isCurrent()) status.textContent = "读取草稿失败：" + error.message;
      } finally {
        setBusy(false);
      }
    });

    confirm.addEventListener("click", async () => {
      if (!pendingDraft || !isCurrent()) return;
      const { draft, currentText } = pendingDraft;
      confirm.hidden = true;
      pendingDraft = undefined;
      if (getComposerText(editor) !== currentText) {
        status.textContent = "刚才的回复内容已变动，请重新点继续草稿。";
        return;
      }
      setBusy(true);
      try {
        await restoreDraft(draft, currentText);
      } catch {
        if (isCurrent()) status.textContent = "填入失败。请核对当前回复框后再试。";
      } finally {
        setBusy(false);
      }
    });
  }

  function onDraftClick(widget, editor, sessionId) {
    const post = getPost(editor);
    const photos = photosForPost(post);
    const video = targetVideo(post.article) ?? targetVideo(post.originalArticle);
    const state = openPanel(widget, editor, post, "ys-draft-panel", "拟回复");
    const { node: panel, status } = state;
    if (!post.text && !photos.length && !video) {
      status.textContent = "没读到帖子正文，先打开一条帖子再试";
      return;
    }

    const postIsCurrent = state.isCurrent;
    const photoUrls = photos.map((photo) => photo.url);
    function currentPhotoUrls() {
      const current = getPost(editor);
      return photosForPost(current).map((photo) => photo.url);
    }
    function samePhotos() {
      const current = currentPhotoUrls();
      return current.length === photoUrls.length && current.every((url, index) => url === photoUrls[index]);
    }
    let generationUsedImages = false;
    state.isCurrent = () => postIsCurrent()
      && getPost(editor).text === post.text
      && ((post.text && !generationUsedImages) || samePhotos());
    const isCurrent = state.isCurrent;
    const items = document.createElement("div");
    panel.appendChild(items);
    const options = document.createElement("details");
    options.className = "ys-options";
    const summary = document.createElement("summary");
    summary.textContent = "补充上文或回复方向";
    options.appendChild(summary);

    const contextLabel = document.createElement("label");
    const useContext = document.createElement("input");
    useContext.type = "checkbox";
    useContext.checked = true;
    useContext.className = "ys-use-context";
    const contextCount = document.createElement("span");
    contextLabel.append(useContext, contextCount);
    const contextPreview = document.createElement("div");
    contextPreview.className = "ys-context-preview";
    const contextNote = document.createElement("div");
    contextNote.className = "ys-context-note";
    options.append(contextLabel, contextPreview, contextNote);

    let earlier;
    function syncConversation() {
      earlier = conversationFor(post);
      const count = earlier.turns.length;
      contextLabel.hidden = !count;
      contextPreview.hidden = !count;
      contextCount.textContent = ` 带上前 ${count} 条对话上文`;
      contextPreview.textContent = earlier.text;
      contextNote.replaceChildren();
      if (earlier.incomplete) contextNote.textContent = "当前显示已读取的上文，更早的回复可能还未加载。";
      if (earlier.truncated) contextNote.append("较长的上文保留了片段。");
      if (!count && !earlier.incomplete) contextNote.textContent = "当前未读到上文。";
      if (post.url && post.id !== location.pathname.match(/\/status\/(\d+)(?:\/|$)/)?.[1] && (!count || earlier.incomplete)) {
        const link = document.createElement("a");
        link.href = post.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "在 X 打开对话";
        contextNote.append(" ", link);
      }
    }
    syncConversation();
    const intentLabel = document.createElement("label");
    intentLabel.textContent = post.text ? "回复方向（可选）" : "图片内容或回复方向（可手动补充）";
    const intent = document.createElement("textarea");
    intent.className = "ys-intent";
    intent.rows = 2;
    intent.maxLength = 300;
    intent.placeholder = post.text ? "例如：想问这个改动怎么测出来的" : "例如：图里比较了两种方案的耗时";
    intentLabel.appendChild(intent);
    options.appendChild(intentLabel);
    options.open = Boolean(earlier.turns.length) || !post.text;

    const previewsAbort = new AbortController();
    const useImages = document.createElement("input");
    useImages.type = "checkbox";
    useImages.className = "ys-use-images";
    useImages.checked = Boolean(photos.length);
    const useVideo = document.createElement("input");
    useVideo.type = "checkbox";
    useVideo.className = "ys-use-video";
    if (photos.length) {
      const media = document.createElement("div");
      media.className = "ys-media";
      const label = document.createElement("label");
      label.append(useImages, ` 读图（${photos.length} 张，生成时发送给模型）`);
      const previews = document.createElement("div");
      previews.className = "ys-photo-preview";
      photos.forEach((photo, index) => previews.appendChild(previewPhoto(photo, index, previewsAbort.signal)));
      media.append(label, previews);
      panel.appendChild(media);
    }

    if (video) {
      const media = document.createElement("div");
      media.className = "ys-media";
      const label = document.createElement("label");
      label.append(useVideo, " 带上视频画面（可选）");
      const note = document.createElement("div");
      note.className = "ys-context-note";
      note.textContent = "可先播放到想参考的位置。生成时取当前一帧，无法截取时使用封面。";
      media.append(label, note);
      panel.appendChild(media);
    }

    const actions = document.createElement("div");
    actions.className = "ys-panel-actions";
    const regenerate = button("生成", "ys-regenerate ys-panel-btn");
    const cancel = button("取消生成", "ys-cancel ys-panel-btn");
    cancel.hidden = true;
    actions.append(regenerate, cancel);
    panel.append(options, actions);

    const shown = new Map();
    let request;
    let filling = false;
    state.refreshThread = () => {
      if (!request && isCurrent()) syncConversation();
    };
    function refreshControls() {
      regenerate.disabled = Boolean(request) || filling;
      cancel.hidden = !request || filling;
      for (const field of [useContext, useImages, useVideo, intent]) field.disabled = Boolean(request) || filling;
    }

    function finish(current, message) {
      if (request !== current) return;
      request = undefined;
      current.port?.disconnect();
      if (!isCurrent()) return;
      if (message !== undefined) status.textContent = message;
      refreshControls();
    }

    state.dispose = () => {
      previewsAbort.abort();
      if (request) finish(request);
    };

    function showCandidate(value, translation) {
      const candidate = typeof value === "string" ? value.trim() : "";
      if (!candidate) return;
      const previous = shown.get(candidate);
      const item = previous || button(candidate, "ys-item");
      if (typeof translation === "string" && translation.trim() && !item.querySelector(".ys-item-translation")) {
        const preview = document.createElement("span");
        preview.className = "ys-item-translation";
        preview.lang = "zh-Hans";
        preview.textContent = translation;
        item.appendChild(preview);
      }
      if (previous) return;
      shown.set(candidate, item);
      item.translate = false;
      item.title = "点一下填入原稿";
      item.addEventListener("click", async () => {
        if (filling || !isCurrent()) return;
        filling = true;
        refreshControls();
        try {
          if (!await insertIntoComposer(editor, candidate, isCurrent)) {
            if (isCurrent()) status.textContent = "未确认填入。核对回复框后可再点一条。";
            return;
          }
          closePanel();
          if (post.url) {
            sendToWorker({ type: "assistant:recordDraft", account: post.account, url: post.url, text: candidate }).catch((error) => {
              console.warn("回复助手无法保存本地草稿记录", error.message);
            });
          }
        } catch {
          if (isCurrent()) status.textContent = "填入失败。核对回复框后可再点一条。";
        } finally {
          filling = false;
          if (isCurrent()) refreshControls();
        }
      });
      items.appendChild(item);
    }

    function onResult(current, result) {
      if (request !== current || !isCurrent()) return;
      if (result.type === "candidate") {
        showCandidate(result.text, result.translation);
      } else if (result.type === "translating") {
        status.textContent = "正在补中文译文…";
      } else if (result.type === "meta") {
        const details = [];
        if (result.imageCount) details.push(`读取 ${result.imageCount} 张图片`);
        if (result.videoKind) details.push(result.videoKind === "frame" ? "带上视频当前画面" : "带上视频封面");
        if (result.styleInUse) details.push(`使用风格档案（${result.sampleCount || 0} 条样本）`);
        current.details = details.join(" · ");
        if (current.details) status.textContent = "正在拟… " + current.details;
      } else if (result.type === "done") {
        for (const candidate of result.candidates || []) {
          const translation = result.translations && Object.hasOwn(result.translations, candidate)
            ? result.translations[candidate] : undefined;
          showCandidate(candidate, translation);
        }
        const message = result.demo ? "演示模式（未填 API key）：以下为本地模板" : result.notice;
        finish(current, [message, current.details].filter(Boolean).join(" · "));
      } else if (result.type === "error") {
        finish(current, "生成失败：" + (result.error || "扩展后台未返回结果"));
      }
    }

    function run() {
      if (request || filling || !isCurrent()) return;
      if (useImages.checked && !samePhotos()) {
        status.textContent = "当前帖图片已更新，请重新点「拟回复」查看预览。";
        return;
      }
      const images = useImages.checked ? photoUrls : [];
      const videoMedia = useVideo.checked ? videoInput(post) : null;
      if (useVideo.checked && !videoMedia) {
        status.textContent = "未读到视频画面。可先播放视频，或取消勾选再生成。";
        return;
      }
      const direction = intent.value.trim();
      const hasMedia = images.length > 0 || Boolean(videoMedia);
      if (!post.text && !hasMedia && !direction) {
        status.textContent = "请选中图片或视频画面，或补充回复方向后再生成。";
        return;
      }
      const parameters = {
        post: post.text || (!hasMedia ? direction : ""),
        sessionId,
        context: useContext.checked ? earlier.text : "",
        intent: (post.text || hasMedia) ? direction : "",
        account: post.account,
        url: post.url,
        postLanguage: post.language,
        language: post.text ? "" : navigator.language,
        images,
        ...(videoMedia ? { videoMedia } : {})
      };
      generationUsedImages = Boolean(images.length);
      const current = {};
      request = current;
      regenerate.textContent = "换一组";
      items.replaceChildren();
      shown.clear();
      status.textContent = "正在拟…";
      refreshControls();
      if (typeof chrome.runtime.connect !== "function") {
        sendToWorker({ type: "generateDraft", ...parameters })
          .then((result) => onResult(current, { type: "done", ...result }))
          .catch((error) => onResult(current, { type: "error", error: error.message }));
        return;
      }
      try {
        const port = chrome.runtime.connect({ name: "ys:generate" });
        current.port = port;
        port.onMessage.addListener((result) => onResult(current, result));
        port.onDisconnect.addListener(() => {
          const error = chrome.runtime.lastError?.message;
          current.port = undefined;
          onResult(current, { type: "error", error: error || "与扩展后台的连接已断开" });
        });
        port.postMessage({ type: "generate", ...parameters });
      } catch (error) {
        onResult(current, { type: "error", error: "与扩展后台通信失败：" + error.message });
      }
    }

    regenerate.addEventListener("click", run);
    cancel.addEventListener("click", () => {
      if (request) finish(request, "已取消生成。");
    });
    if (photos.length || video || earlier.turns.length) {
      status.textContent = "确认上文和媒体后，点击「生成」。";
    } else {
      run();
    }
  }

  function findMountAnchor(editor) {
    const fallback = editor.closest(EDITOR_CONTAINER_SELECTOR) || editor;
    let actionRow;
    for (let scope = fallback.parentElement; scope && scope !== document.body; scope = scope.parentElement) {
      if (scope.querySelectorAll(EDITOR_SELECTOR).length !== 1) break;
      const action = scope.querySelector(ACTION_SELECTOR);
      const toolbar = scope.querySelector(TOOLBAR_SELECTOR) || (action && scope.querySelector('[role="toolbar"]'));
      const control = toolbar || (actionRow ? null : action);
      if (control && !fallback.contains(control)) {
        // 沿工具栏分支向上找到与编辑器同属一个容器的整行，避开工具栏的裁剪区域。
        let row = control;
        while (row.parentElement !== scope && !row.parentElement.contains(editor)) {
          row = row.parentElement;
        }
        if (toolbar) {
          // 吸底工具栏会盖住外部的普通流元素，按钮需要随它一起移动。
          for (let anchor = toolbar; anchor !== row; anchor = anchor.parentElement) {
            const { position, overflowY } = getComputedStyle(anchor.parentElement);
            if (position === "sticky" && overflowY === "visible") return anchor;
          }
          return row;
        }
        actionRow = row;
      }
      if (scope.matches('[role="dialog"], main, article')) break;
    }
    return actionRow || fallback;
  }

  function createWidget(editor) {
    const sessionId = crypto.randomUUID();
    const widget = document.createElement("div");
    widget.className = "ys-draft-widget";
    const actions = document.createElement("div");
    actions.className = "ys-widget-actions";
    const draft = button("拟回复", "ys-draft-btn");
    const queue = button("稍后回复", "ys-queue-btn");
    const sample = button("存为风格样本", "ys-sample-btn");
    const status = statusLine("ys-widget-status");
    function refreshSample() {
      sample.hidden = !getComposerText(editor).trim();
    }

    draft.addEventListener("click", (event) => {
      event.stopPropagation();
      status.textContent = "";
      onDraftClick(widget, editor, sessionId);
    });
    queue.addEventListener("click", (event) => {
      event.stopPropagation();
      status.textContent = "";
      onQueueClick(widget, editor);
    });
    sample.addEventListener("click", async (event) => {
      event.stopPropagation();
      const text = getComposerText(editor);
      if (!text.trim() || !editor.isConnected) return;
      const post = getPost(editor);
      if (!post.account) {
        status.textContent = "未能识别当前 X 账号，请等侧栏资料链接加载后再试。";
        return;
      }
      sample.disabled = true;
      try {
        await sendToWorker({ type: "assistant:sampleAdd", account: post.account, text });
        if (sameTarget(post, editor)) status.textContent = "已存为本机风格样本。";
      } catch (error) {
        if (sameTarget(post, editor)) status.textContent = "保存失败：" + error.message;
      } finally {
        sample.disabled = false;
      }
    });
    editor.addEventListener("input", refreshSample);
    actions.append(draft, queue, sample);
    widget.append(actions, status);
    return {
      widget,
      status,
      refreshSample,
      dispose() {
        editor.removeEventListener("input", refreshSample);
        widget.remove();
      }
    };
  }

  function attach() {
    if (activePanel && !activePanel.isCurrent()) closePanel();
    const account = getAccount();
    const targetChanged = location.pathname !== currentPath || account !== currentAccount;
    if (currentAccount && account && account !== currentAccount) threadPosts.clear();
    currentPath = location.pathname;
    currentAccount = account;
    for (const [editor, mounted] of widgets) {
      if (editor.isConnected && editor.matches(EDITOR_SELECTOR)) continue;
      mounted.dispose();
      widgets.delete(editor);
    }
    for (const editor of document.querySelectorAll(EDITOR_SELECTOR)) {
      const anchor = findMountAnchor(editor);
      let mounted = widgets.get(editor);
      if (!mounted) {
        mounted = createWidget(editor);
        widgets.set(editor, mounted);
      }
      if (targetChanged) mounted.status.textContent = "";
      mounted.refreshSample();
      if (anchor.nextElementSibling !== mounted.widget) anchor.after(mounted.widget);
    }
  }

  function scheduleAttach() {
    if (attachScheduled) return;
    attachScheduled = true;
    requestAnimationFrame(() => {
      attachScheduled = false;
      attach();
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.source !== "ys-reply-thread"
        || event.data.type !== "posts" || !Array.isArray(event.data.rows) || event.data.rows.length > ReplyContext.MAX_POSTS) return;
    for (const value of event.data.rows) {
      const row = ReplyContext.cleanPost(value);
      if (!row) continue;
      const previous = threadPosts.get(row.id);
      if (previous && row.parentId === undefined) row.parentId = previous.parentId;
      threadPosts.delete(row.id);
      threadPosts.set(row.id, row);
    }
    while (threadPosts.size > ReplyContext.MAX_POSTS) threadPosts.delete(threadPosts.keys().next().value);
    activePanel?.refreshThread?.();
  });
  window.postMessage({ source: "ys-reply-thread", type: "read" }, location.origin);

  // X 站内切页时会替换回复框，也可能先插入节点、再补上编辑器和工具栏标记。
  const observer = new MutationObserver(scheduleAttach);
  observer.observe(document.documentElement, {
    childList: true,
    characterData: true,
    subtree: true,
    attributeFilter: ["data-testid", "role", "contenteditable", "href", "src"]
  });
  window.navigation?.addEventListener("currententrychange", scheduleAttach);
  window.addEventListener("popstate", scheduleAttach);
  window.addEventListener("pageshow", scheduleAttach);
  document.addEventListener("focusin", scheduleAttach);
  document.addEventListener("focusout", scheduleAttach);
  attach();
})();
