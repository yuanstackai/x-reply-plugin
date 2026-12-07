(() => {
  const primarySelector = 'main [data-testid="primaryColumn"]';
  const viewerSelector = '[data-testid="AppTabBar_Profile_Link"][href]';
  const authorSelector = '[data-testid="User-Name"]';
  const cardClass = "ys-author-card";
  const panelClass = "ys-author-filter";
  const MAX_ROWS = 24;
  const labels = {
    mutual: "互关", following: "你已关注", followsYou: "关注了你", none: "未互关", unknown: "互关未知"
  };
  const filters = [
    ["all", "全部作者"], ["mutual", "已确认互关"], ["following", "我已关注"],
    ["followsYou", "对方关注了我"], ["newFollower", "有新关注通知"], ["unknown", "互关未知"]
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

  function updateCard(node, author, data, newFollower = false) {
    const signature = JSON.stringify([author, data, newFollower]);
    if (node.dataset.ysAuthorFacts === signature) return;
    node.dataset.ysAuthorFacts = signature;
    const link = AuthorRelations.profileLink(author, data);
    const anchor = element("a", "ys-author-link", link.label);
    anchor.href = link.href;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.addEventListener("click", (event) => event.stopPropagation());
    const counts = "关注 " + (data?.followingCount ?? "未知") + " · 粉丝 " + (data?.followers ?? "未知");
    node.replaceChildren(
      element("span", "ys-author-name", "@" + author),
      element("span", "ys-author-counts", counts),
      element("span", "ys-author-status", describe(data)),
      ...(newFollower ? [element("span", "ys-author-event", "有新关注通知")] : []),
      anchor
    );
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
      const card = post.querySelector(":scope > ." + cardClass);
      if (!inViewport(post) || post.parentElement.closest("article")) continue;
      const author = authorHandle(post);
      if (!author || author === viewer) {
        card?.remove();
        continue;
      }
      authors.add(author);
      const node = card ?? element("div", cardClass);
      updateCard(node, author, facts[author]);
      if (!card) post.append(node);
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
    const notices = [...view.primary.querySelectorAll('article[data-testid="notification"], article[data-testid="tweet"]')]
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
    const matches = [...authors].filter(([author, newFollower]) => AuthorRelations.matchesFilter(select.value, data[author], newFollower));
    status.textContent = matches.length + " 位匹配 · 本次读取 " + authors.size + " 位可见作者";
    if (!matches.length) {
      results.replaceChildren(element("li", "ys-author-empty", authors.size ? "当前筛选没有匹配作者" : "当前视口没有可识别的通知作者"));
      return;
    }
    results.replaceChildren(...matches.map(([author, newFollower]) => {
      const row = element("li", "ys-author-result");
      updateCard(row, author, data[author], newFollower);
      return row;
    }));
  }

  async function loadNotifications(view, scan = false) {
    const read = ++view.read;
    view.button.disabled = true;
    view.status.textContent = "正在读取作者信息…";
    if (scan) view.authors = notificationAuthors(view, view.viewer);
    try {
      const data = await readFacts(view.viewer, [...view.authors.keys()]);
      if (read !== view.read || view.viewer !== activeViewer || panel !== view) return;
      view.data = data;
      renderNotifications(view);
    } catch {
      if (read === view.read && panel === view) {
        renderNotifications(view);
        view.status.textContent = "作者信息暂时不可用，可重新读取";
      }
    } finally {
      if (read === view.read) view.button.disabled = false;
    }
  }

  function mountNotifications(primary, viewer) {
    if (panel?.node.isConnected && panel.primary === primary && panel.viewer === viewer) return;
    const navigation = [...primary.querySelectorAll("nav")].find((nav) =>
      [...nav.querySelectorAll("a[href]")].some((link) => AuthorRelations.surface(link.href) === "notifications"));
    if (!navigation) return;
    panel?.node.remove();
    const root = element("details", panelClass);
    const title = element("summary", "", "关系筛选");
    const controls = element("div", "ys-author-controls");
    const button = element("button", "", "读取可见通知");
    button.type = "button";
    const select = element("select");
    select.ariaLabel = "按关系筛选通知作者";
    for (const [value, label] of filters) {
      const option = element("option", "", label);
      option.value = value;
      select.append(option);
    }
    const status = element("div", "ys-author-note", "读取当前视口中的通知作者");
    status.setAttribute("aria-live", "polite");
    const results = element("ul", "ys-author-results");
    const view = { node: root, primary, viewer, authors: new Map(), data: {}, results, status, select, button, read: 0 };
    button.addEventListener("click", () => loadNotifications(view, true));
    select.addEventListener("change", () => { if (view.read && !button.disabled) renderNotifications(view); });
    controls.append(button, select);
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
    else if (surface === "notifications") mountNotifications(primary, viewer);
    else {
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

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["href", "data-testid", "aria-label"] });
  addEventListener("scroll", schedule, { passive: true, capture: true });
  addEventListener("popstate", schedule);
  addEventListener("focus", refresh);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });
  schedule();
})();
