(() => {
  const primarySelector = 'main [data-testid="primaryColumn"]';
  const viewerSelector = '[data-testid="AppTabBar_Profile_Link"][href]';
  const authorSelector = '[data-testid="User-Name"]';
  const noticeSelector = 'article[data-testid="notification"], article[data-testid="tweet"]';
  const cardClass = "ys-author-card";
  const panelClass = "ys-author-filter";
  const MAX_ROWS = 24;
  const FEED_SOURCE = "ys-author-feed";
  const feedFacts = new Map();
  let feedViewer;
  const labels = {
    mutual: "互关", following: "你已关注", followsYou: "关注了你", none: "未互关", unknown: "互关未知"
  };
  const filters = [
    ["all", "全部关系"], ["mutual", "互关"], ["following", "我已关注"],
    ["followsYou", "关注了我"], ["newFollower", "新关注通知"], ["unknown", "互关未知"]
  ];
  let activeViewer;
  let activeSurface;
  let facts = {};
  let timelineKey;
  let timelineRead = 0;
  let savedProfile;
  let panel;
  let scheduled = false;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function visible(node) {
    if (!node?.getClientRects().length || node.closest('[hidden], [aria-hidden="true"]')) return false;
    return getComputedStyle(node).visibility === "visible";
  }

  function inViewport(node, top = 0) {
    if (!visible(node)) return false;
    const rect = node.getBoundingClientRect();
    return rect.bottom > top && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
  }

  function viewerHandle() {
    return AuthorRelations.profileHandle(document.querySelector(viewerSelector)?.getAttribute("href"));
  }

  function authorHandle(post) {
    const header = post.querySelector(authorSelector);
    if (!header || header.closest("article") !== post || header.closest('[data-testid="quoteTweet"], [role="link"]')) return null;
    return [...header.querySelectorAll("a[href]")]
      .map((link) => AuthorRelations.profileHandle(link.getAttribute("href"))).find(Boolean) ?? null;
  }

  function describe(data) {
    const relation = AuthorRelations.relationship(data);
    if (relation !== "unknown") return labels[relation];
    const directions = [];
    if (data?.following === true) directions.push(labels.following);
    if (data?.followedBy === true) directions.push(labels.followsYou);
    return [labels.unknown, ...directions].join(" · ");
  }

  function knownFacts(author, saved) {
    return { ...feedFacts.get(author), ...saved };
  }

  function updateCard(node, author, data, newFollower = false) {
    const signature = JSON.stringify([author, data, newFollower]);
    if (node.dataset.ysAuthorFacts === signature) return;
    node.dataset.ysAuthorFacts = signature;
    const link = AuthorRelations.profileLink(author, data);
    const anchor = element("a", "ys-author-link", link.label);
    anchor.href = link.href;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.setAttribute("aria-label", link.label + " @" + author);
    anchor.addEventListener("click", (event) => event.stopPropagation());
    const counts = "关注 " + (data?.followingCount ?? "未知") + " · 粉丝 " + (data?.followers ?? "未知");
    const status = element("span", "ys-author-status", describe(data));
    status.dataset.relation = AuthorRelations.relationship(data);
    const metadata = element("div", "ys-author-metadata");
    metadata.append(element("span", "ys-author-counts", counts), status);
    if (newFollower) metadata.append(element("span", "ys-author-event", "新关注通知"));

    const info = element("div", "ys-author-info");
    if (node.classList.contains("ys-author-result")) {
      info.append(element("span", "ys-author-name", "@" + author));
    }
    info.append(metadata);
    node.replaceChildren(info, anchor);
  }

  async function readFacts(viewer, authors) {
    if (!viewer || !authors.length) return {};
    const data = await chrome.runtime.sendMessage({ type: "authorFacts:read", viewer, authors });
    if (!data?.ok) throw new Error("作者信息暂时不可用");
    return data.facts ?? {};
  }

  function renderTimeline(primary, viewer) {
    const authors = new Set();
    for (const post of primary.querySelectorAll('article[data-testid="tweet"]')) {
      if (!inViewport(post) || post.parentElement.closest("article")) continue;
      const card = post.querySelector("." + cardClass);
      const author = authorHandle(post);
      if (!author || author === viewer) {
        card?.remove();
        continue;
      }
      const reply = post.querySelector('button[data-testid="reply"]');
      const toolbar = reply?.closest('[role="group"]');
      if (!toolbar || toolbar.closest("article") !== post) continue;
      authors.add(author);
      const node = card ?? element("div", cardClass);
      updateCard(node, author, knownFacts(author, facts[author]));
      if (toolbar.nextElementSibling !== node) toolbar.after(node);
    }
    const requested = [...authors].sort().slice(0, AuthorRelations.MAX_AUTHORS);
    const key = requested.join(",");
    if (key === timelineKey) return;
    timelineKey = key;
    const read = ++timelineRead;
    readFacts(viewer, requested).then((data) => {
      if (read !== timelineRead || viewer !== activeViewer || activeSurface !== "timeline") return;
      facts = data;
      schedule();
    }).catch(() => {});
  }

  function hasFollowNotice(notice) {
    return [...notice.querySelectorAll("span")].some((node) => !node.childElementCount
      && !node.closest('[data-testid="tweetText"], [data-testid="User-Name"], a')
      && /^(?:(?:及另外|及其他|和另外)\s*[\d,.]+\s*人\s*|and\s+[\d,.]+\s+others?\s+)?(?:关注了你|關注了你|followed you)[.!。！]?$/i.test(node.textContent.trim()));
  }

  function notificationAuthors(view, viewer) {
    const authors = new Map();
    const top = Math.max(0, view.node.getBoundingClientRect().bottom);
    const notices = [...view.primary.querySelectorAll(noticeSelector)]
      .filter((notice) => !notice.parentElement.closest("article") && inViewport(notice, top))
      .slice(0, MAX_ROWS);
    for (const notice of notices) {
      const isPost = notice.dataset.testid === "tweet";
      const newFollower = !isPost && hasFollowNotice(notice);
      const names = isPost ? [authorHandle(notice)] : [...notice.querySelectorAll("a[href]")]
        .filter((link) => link.querySelector("img") && !link.closest('[data-testid="tweetText"]'))
        .map((link) => AuthorRelations.profileHandle(link.getAttribute("href")));
      for (const author of names) {
        if (!author || author === viewer) continue;
        authors.set(author, newFollower || authors.get(author) === true);
        if (authors.size === AuthorRelations.MAX_AUTHORS) return authors;
      }
    }
    return authors;
  }

  function renderNotifications(view) {
    const { authors, status, results, select, data } = view;
    const rows = [...authors].map(([author, newFollower]) => ({ author, newFollower, evidence: knownFacts(author, data[author]) }));
    const matches = rows.filter(({ newFollower, evidence }) => AuthorRelations.matchesFilter(select.value, evidence, newFollower));
    const verified = rows.filter(({ evidence }) => AuthorRelations.relationship(evidence) !== "unknown").length;
    status.textContent = select.value === "all"
      ? "本屏 " + authors.size + " 位作者 · 已核实关系 " + verified + " 位"
      : "匹配 " + matches.length + " 位 · 本屏 " + authors.size + " 位作者";
    if (!matches.length) {
      results.replaceChildren(element("li", "ys-author-empty", authors.size ? "本次读取的作者里没有符合这项关系的账号" : "当前屏幕没有可识别的通知作者，滚动后可重新读取"));
      return;
    }
    results.replaceChildren(...matches.map(({ author, newFollower, evidence }) => {
      const row = element("li", "ys-author-result");
      updateCard(row, author, evidence, newFollower);
      return row;
    }));
  }

  async function loadNotifications(view, scan = false) {
    if (view.path !== location.pathname) return;
    const read = ++view.read;
    view.button.disabled = true;
    view.status.textContent = "正在读取作者信息…";
    if (scan) view.authors = notificationAuthors(view, view.viewer);
    try {
      const data = await readFacts(view.viewer, [...view.authors.keys()]);
      if (read !== view.read || view.viewer !== activeViewer || panel !== view || view.path !== location.pathname) return;
      view.data = data;
      renderNotifications(view);
    } catch {
      if (read === view.read && panel === view && view.path === location.pathname) {
        renderNotifications(view);
        view.status.textContent = "作者信息暂时不可用，可重新读取";
      }
    } finally {
      if (read === view.read) view.button.disabled = false;
    }
  }

  function mountNotifications(primary, viewer) {
    const path = location.pathname;
    if (panel?.node.isConnected && panel.primary === primary && panel.viewer === viewer && panel.path === path) return;
    const navigation = [...primary.querySelectorAll("nav")].find((nav) =>
      [...nav.querySelectorAll("a[href]")].some((link) => AuthorRelations.surface(link.href) === "notifications"));
    if (!navigation) return;
    const previous = panel?.viewer === viewer ? panel : null;
    panel?.node.remove();
    const root = element("details", panelClass);
    root.open = previous?.node.open ?? false;
    const title = element("summary", "", "关系筛选");
    const controls = element("div", "ys-author-controls");
    const button = element("button", "", "重新读取");
    button.title = "重新读取当前屏幕上的通知作者";
    button.type = "button";
    const select = element("select");
    select.ariaLabel = "按关系筛选通知作者";
    for (const [value, label] of filters) {
      const option = element("option", "", label);
      option.value = value;
      select.append(option);
    }
    if (previous) select.value = previous.select.value;
    const status = element("div", "ys-author-note", "读取当前屏幕上的通知作者");
    status.setAttribute("aria-live", "polite");
    const results = element("ul", "ys-author-results");
    const view = { node: root, primary, navigation, path, viewer, authors: new Map(), data: {}, results, status, select, button, read: 0 };
    button.addEventListener("click", () => loadNotifications(view, true));
    root.addEventListener("toggle", schedule);
    select.addEventListener("change", () => { if (view.read && !button.disabled) renderNotifications(view); });
    controls.append(select, button);
    root.append(title, controls, status, results);
    navigation.after(root);
    panel = view;
  }

  function profileObservation(primary, author) {
    const outsidePost = (node) => visible(node) && !node.closest('article, aside, [role="dialog"], [data-testid="cellInnerDiv"]');
    const findCount = (paths) => {
      for (const link of primary.querySelectorAll("a[href]")) {
        const path = AuthorRelations.xUrl(link.getAttribute("href"))?.pathname.toLowerCase();
        if (!paths.includes(path) || !outsidePost(link)) continue;
        const count = AuthorRelations.countText(link.firstElementChild?.textContent);
        if (count !== null) return count;
      }
      return null;
    };
    const followingCount = findCount(["/" + author + "/following"]);
    const followers = findCount(["/" + author + "/followers", "/" + author + "/verified_followers"]);
    if (followingCount === null && followers === null) return null;
    const followingButton = [...primary.querySelectorAll('button[data-testid$="-follow"], button[data-testid$="-unfollow"]')]
      .find((node) => outsidePost(node) && node.getAttribute("aria-label")?.toLowerCase().match(/@[a-z0-9_]+/g)?.includes("@" + author));
    const followsBack = [...primary.querySelectorAll('[data-testid="userFollowIndicator"]')].some(outsidePost);
    const buttonText = (followingButton?.ariaLabel ?? "") + " " + (followingButton?.textContent ?? "");
    const pending = /pending|cancel|requested|已请求|已請求|取消|待批准|待核准/i.test(buttonText);
    return {
      followingCount, followers,
      following: followingButton && !pending ? followingButton.dataset.testid.endsWith("-unfollow") : null,
      followedBy: followsBack || /follow back|回关|回關/i.test(buttonText) ? true : null
    };
  }

  function captureProfile(primary, viewer, author) {
    if (!viewer || author === viewer) return;
    const data = profileObservation(primary, author);
    if (!data) return;
    const key = JSON.stringify([viewer, author, data]);
    if (key === savedProfile) return;
    savedProfile = key;
    chrome.runtime.sendMessage({ type: "authorFacts:save", viewer, author, data }).then((result) => {
      if (!result?.ok && savedProfile === key) savedProfile = undefined;
    }).catch(() => { if (savedProfile === key) savedProfile = undefined; });
  }

  function update() {
    scheduled = false;
    const surface = AuthorRelations.surface(location.href);
    const viewer = viewerHandle();
    if (viewer && feedViewer && viewer !== feedViewer) feedFacts.clear();
    if (viewer) feedViewer = viewer;
    if (viewer !== activeViewer || surface !== activeSurface) {
      ++timelineRead;
      timelineKey = undefined;
      facts = {};
      panel?.node.remove();
      panel = undefined;
      savedProfile = undefined;
      activeViewer = viewer;
      activeSurface = surface;
      for (const card of document.querySelectorAll("." + cardClass)) card.remove();
    }
    const primary = document.querySelector(primarySelector);
    if (!primary) return;
    if (surface === "timeline") renderTimeline(primary, viewer);
    else if (surface === "notifications") {
      mountNotifications(primary, viewer);
      const selected = panel?.navigation.querySelector('a[aria-selected="true"]');
      if (panel?.node.open && !panel.read && selected?.pathname === location.pathname.replace(/\/$/, "") && primary.querySelector(noticeSelector)) {
        loadNotifications(panel, true);
      }
    } else {
      const author = AuthorRelations.profileHandle(location.href);
      if (author) captureProfile(primary, viewer, author);
      else savedProfile = undefined;
    }
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(update);
  }

  function refresh() {
    timelineKey = undefined;
    savedProfile = undefined;
    if (panel?.read && document.visibilityState === "visible" && !panel.button.disabled) {
      loadNotifications(panel);
    }
    schedule();
  }

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== "authorFacts:updated" || sender.id !== chrome.runtime.id || message.viewer !== activeViewer) return;
    if (activeSurface === "timeline") {
      timelineKey = undefined;
      schedule();
    }
    if (panel?.authors.has(message.author)) loadNotifications(panel);
  });

  addEventListener("message", (event) => {
    if (event.source !== window || event.origin !== location.origin || !AuthorRelations.surface(location.href)) return;
    const message = event.data;
    if (message?.source !== FEED_SOURCE || message.type !== "authors" || !Array.isArray(message.authors) || message.authors.length > 256) return;
    const viewer = viewerHandle();
    if (viewer && feedViewer && viewer !== feedViewer) feedFacts.clear();
    if (viewer) feedViewer = viewer;
    let refreshPanel = false;
    for (const pair of message.authors) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const author = AuthorRelations.handle(pair[0]);
      if (!author || author === viewer) continue;
      const fields = AuthorRelations.normalizeEvidence(pair[1]);
      if (!Object.keys(fields).length) continue;
      const previous = feedFacts.get(author);
      feedFacts.delete(author);
      feedFacts.set(author, { ...previous, ...fields });
      if (panel?.authors.has(author)) refreshPanel = true;
    }
    while (feedFacts.size > 256) feedFacts.delete(feedFacts.keys().next().value);
    if (refreshPanel && panel.node.open && !panel.button.disabled) renderNotifications(panel);
    schedule();
  });
  window.postMessage({ source: FEED_SOURCE, type: "read" }, location.origin);

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["href", "data-testid", "aria-label", "aria-selected"] });
  addEventListener("scroll", schedule, { passive: true, capture: true });
  addEventListener("popstate", schedule);
  addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });
  schedule();
})();
