// 仅处理工作台主动发起的可见帖子读取。
(function () {
  if (globalThis.xAssistantCaptureReady) return;
  const MAX_POSTS = 8;
  const MAX_EXCERPT = 700;
  const PROFILE = '[data-testid="AppTabBar_Profile_Link"][href]';
  const POST_BODY = '[data-testid="tweetText"]';
  const POST_PHOTO = '[data-testid="tweetPhoto"] img[src]';
  const EMBEDDED_CARD = '[data-testid="quoteTweet"], [data-testid="quotedTweet"], [data-testid="card.wrapper"], [role="link"]:not(a)';
  const PROTECTED = [
    '[data-testid="icon-lock"]',
    '[data-testid="protectedIcon"]',
    '[data-testid="UserProtectedBadge"]',
    '[aria-label="Protected account" i]',
    '[aria-label="Protected posts" i]',
    '[aria-label="受保护的账号"]',
    '[aria-label="受保護的帳戶"]',
    '[aria-label="私密账号"]'
  ].join(", ");
  const TIMELINES = {
    timeline: '[aria-label="Timeline: Your Home Timeline" i], [aria-label="时间线：你的主页时间线"], [aria-label="时间线：你的主页时间轴"]',
    notifications: '[aria-label="Timeline: Notifications" i], [aria-label="时间线：通知"], [aria-label="時間軸：通知"]'
  };
  const MAIN = 'main, [role="main"]';
  const HIDDEN = '[hidden], [inert], [aria-hidden="true"], [role="dialog"], [role="alertdialog"]';
  const PANEL_URL = chrome.runtime.getURL("assistant.html");

  function sourceFor(url) {
    if (url.origin !== "https://x.com") return "";
    if (/^\/(?:home\/?)?$/.test(url.pathname)) return "timeline";
    if (/^\/notifications(?:\/|$)/.test(url.pathname)) return "notifications";
    return "";
  }

  function accountHandle() {
    const link = document.querySelector(PROFILE);
    if (link?.origin !== "https://x.com") return "";
    return link.pathname.match(/^\/([a-z0-9_]{1,15})\/?$/i)?.[1].toLowerCase() || "";
  }

  function belongsToPost(element, article) {
    const card = element.closest(EMBEDDED_CARD);
    return element.closest("article") === article && (!card || card === article || !article.contains(card));
  }

  function rendered(element) {
    if (element.closest(HIDDEN) || !element.getClientRects().length) return false;
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true });
    }
    const style = getComputedStyle(element);
    return style.visibility === "visible" && Number(style.opacity) > 0;
  }

  function inViewport(element) {
    if (!rendered(element)) return false;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft || 0;
    const top = viewport?.offsetTop || 0;
    const right = left + (viewport?.width || document.documentElement.clientWidth);
    const bottom = top + (viewport?.height || document.documentElement.clientHeight);
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 &&
      rect.right > left && rect.bottom > top && rect.left < right && rect.top < bottom;
  }

  function statusLink(link) {
    if (link?.origin !== "https://x.com" || link.username || link.password) return null;
    const parts = link.pathname.match(/^\/([a-z0-9_]{1,15})\/status\/([0-9]{1,25})\/?$/i);
    if (!parts) return null;
    return { id: parts[2], handle: parts[1].toLowerCase(), url: `https://x.com/${parts[1]}/status/${parts[2]}` };
  }

  function postPermalink(article) {
    const timestampLinks = new Map();
    const directLinks = new Map();
    for (const link of article.querySelectorAll('a[href*="/status/"]')) {
      if (!belongsToPost(link, article) || !rendered(link)) continue;
      const post = statusLink(link);
      if (!post) continue;
      if (link.querySelector("time")) {
        timestampLinks.set(post.id, post);
      } else if (link.matches('[data-testid="tweetPermalink"], [data-testid="tweetTimestamp"]')) {
        directLinks.set(post.id, post);
      }
    }
    if (article.matches('[data-testid="tweet"]')) {
      const wrapper = statusLink(article.parentElement?.closest("a[href]"));
      if (wrapper) directLinks.set(wrapper.id, wrapper);
    }

    const canonical = timestampLinks.size ? timestampLinks : directLinks;
    return canonical.size === 1 ? canonical.values().next().value : null;
  }

  function postExcerpt(article) {
    for (const body of article.querySelectorAll(POST_BODY)) {
      if (!belongsToPost(body, article) || !rendered(body)) continue;
      const text = body.innerText.replace(/\s+/gu, " ").trim();
      if (text) return Array.from(text).slice(0, MAX_EXCERPT).join("");
    }
    return "";
  }

  function hasOwnPhoto(article, id) {
    for (const photo of article.querySelectorAll(POST_PHOTO)) {
      if (!belongsToPost(photo, article) || !rendered(photo)) continue;
      const link = photo.closest('a[href*="/status/"]');
      if (link && (link.origin !== "https://x.com" || link.pathname.match(/\/status\/(\d+)(?:\/|$)/)?.[1] !== id)) continue;
      const src = photo.getAttribute("src");
      if (/^https:\/\/pbs\.twimg\.com\/media\/[^/?#]+/u.test(src)) return true;
    }
    return false;
  }

  function capture() {
    const pageUrl = new URL(location.href);
    const source = sourceFor(pageUrl);
    if (!source || document.visibilityState !== "visible") {
      return { ok: false, error: "请打开当前可见的 X 首页时间线或通知页。" };
    }
    const main = Array.from(document.querySelectorAll(MAIN)).find(rendered);
    const column = main?.querySelector('[data-testid="primaryColumn"]') || main;
    const currentTimeline = column?.querySelector(TIMELINES[source]);
    const otherTimeline = column?.querySelector(TIMELINES[source === "timeline" ? "notifications" : "timeline"]);
    if (!currentTimeline && otherTimeline && rendered(otherTimeline)) {
      return { ok: false, error: "X 页面仍在切换，请等帖子加载后再读取。" };
    }
    const account = accountHandle();
    const posts = [];
    const seen = new Set();
    for (const article of (currentTimeline || column)?.querySelectorAll("article") || []) {
      if (article.parentElement.closest('article, aside, [role="complementary"]') || !inViewport(article)) continue;
      if (Array.from(article.querySelectorAll(PROTECTED)).some((element) => belongsToPost(element, article))) continue;
      const post = postPermalink(article);
      if (!post || seen.has(post.id)) continue;
      const text = postExcerpt(article);
      if (!text && !hasOwnPhoto(article, post.id)) continue;
      seen.add(post.id);
      posts.push({ id: post.id, url: post.url, text, own: post.handle === account, ...(!text ? { imageOnly: true } : {}) });
      if (posts.length === MAX_POSTS) break;
    }
    if (location.href !== pageUrl.href) {
      return { ok: false, error: "X 页面已切换，请回到需要审阅的页面后重新读取。" };
    }
    return { ok: true, account, source, posts };
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== "assistantCaptureVisible" || window.top !== window ||
        sender.id !== chrome.runtime.id || sender.url !== PANEL_URL ||
        (sender.frameId !== undefined && sender.frameId !== 0)) return;
    sendResponse(capture());
  });
  globalThis.xAssistantCaptureReady = true;
})();
