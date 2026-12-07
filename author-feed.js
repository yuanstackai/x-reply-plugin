(() => {
  const ORIGIN = "https://x.com";
  const SOURCE = "ys-author-feed";
  const LIMIT = 256;
  const MAX_BODY = 6_000_000;
  const OPERATIONS = new Set([
    "HomeTimeline", "HomeLatestTimeline", "HomeForYouTimeline", "HomeMixerTimeline", "ListLatestTweetsTimeline",
    "NotificationsTimeline", "NotificationsTimelineMentions", "NotificationsTimelinePriority", "NotificationsTimelineVerified",
    "NotificationTimeline", "NotificationTimelineMentions", "NotificationTimelinePriority", "NotificationTimelineVerified",
    "UserByScreenName", "UserByRestId", "UserHoverCard"
  ]);

  function isAuthorResponse(value) {
    try {
      const url = new URL(typeof value === "string" ? value : value?.url ?? value?.href, ORIGIN);
      if (url.origin !== ORIGIN) return false;
      const operation = url.pathname.match(/^\/i\/api\/graphql\/[^/]+\/([a-z0-9_]+)$/i)?.[1];
      return OPERATIONS.has(operation) || /^\/i\/api\/2\/notifications\/(?:all|mentions|priority|verified)\.json$/.test(url.pathname);
    } catch {
      return false;
    }
  }

  function isFeed(path) {
    return /^\/(?:home\/?|notifications(?:\/(?:mentions|priority|verified))?\/?)?$/.test(path);
  }

  function count(value) {
    const number = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : value;
    return Number.isSafeInteger(number) && number >= 0 ? number.toLocaleString("en-US") : undefined;
  }

  function extractUser(user) {
    if (user.__typename && user.__typename !== "User") return null;
    const legacy = user.legacy;
    const name = user.core?.screen_name ?? legacy?.screen_name ?? user.screen_name;
    if (typeof name !== "string" || !/^[a-z0-9_]{1,15}$/i.test(name)) return null;
    const counts = user.relationship_counts;
    const relation = user.relationship_perspectives;
    const following = relation?.following ?? legacy?.following ?? user.following;
    const followedBy = relation?.followed_by ?? legacy?.followed_by ?? user.followed_by;
    const pending = relation?.follow_request_sent ?? legacy?.follow_request_sent ?? user.follow_request_sent;
    const fields = {
      followingCount: count(counts?.following ?? legacy?.friends_count ?? user.friends_count),
      followers: count(counts?.followers ?? legacy?.followers_count ?? user.followers_count),
      following: typeof following === "boolean" && pending !== true ? following : undefined,
      followedBy: typeof followedBy === "boolean" ? followedBy : undefined
    };
    const facts = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    return Object.keys(facts).length ? [name.toLowerCase(), facts] : null;
  }

  function extractAuthors(payload) {
    const users = new Map();
    let objects = 0;
    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 44 || ++objects > 60_000) return;
      if (Array.isArray(node)) {
        for (const value of node) walk(value, depth + 1);
        return;
      }
      const user = extractUser(node);
      if (user) {
        const [author, facts] = user;
        if (users.size < LIMIT || users.has(author)) users.set(author, { ...users.get(author), ...facts });
        return;
      }
      for (const value of Object.values(node)) walk(value, depth + 1);
    }
    walk(payload, 0);
    return [...users];
  }

  function install(page) {
    const recent = new Map();
    const emit = (authors) => page.postMessage({ source: SOURCE, type: "authors", authors }, ORIGIN);

    function record(payload) {
      if (!isFeed(page.location.pathname)) return;
      const authors = extractAuthors(payload);
      for (const [name, facts] of authors) {
        const previous = recent.get(name);
        recent.delete(name);
        recent.set(name, { ...previous, ...facts });
      }
      while (recent.size > LIMIT) recent.delete(recent.keys().next().value);
      if (authors.length) emit(authors);
    }

    function recordText(text) {
      if (typeof text !== "string" || text.length > MAX_BODY) return;
      try {
        record(JSON.parse(text));
      } catch {
        // X may return an empty or non-JSON response.
      }
    }

    page.addEventListener("message", (event) => {
      if (event.source === page && event.origin === ORIGIN && event.data?.source === SOURCE && event.data?.type === "read") {
        if (isFeed(page.location.pathname) && recent.size) emit([...recent]);
      }
    });

    const nativeFetch = page.fetch;
    page.fetch = function (...args) {
      const response = nativeFetch.apply(this, args);
      if (isFeed(page.location.pathname) && isAuthorResponse(args[0])) {
        response.then((result) => {
          if (result.ok && isAuthorResponse(result.url)) return result.clone().text().then(recordText);
        }).catch(() => {});
      }
      return response;
    };

    const prototype = page.XMLHttpRequest.prototype;
    const nativeOpen = prototype.open;
    const nativeSend = prototype.send;
    const requests = new WeakSet();
    prototype.open = function (method, url, ...args) {
      const result = nativeOpen.call(this, method, url, ...args);
      if (isFeed(page.location.pathname) && isAuthorResponse(url)) requests.add(this);
      else requests.delete(this);
      return result;
    };

    prototype.send = function (...args) {
      if (requests.has(this)) {
        this.addEventListener("load", () => {
          try {
            if (this.status < 200 || this.status >= 300 || !isAuthorResponse(this.responseURL)) return;
            if (this.responseType === "json") record(this.response);
            if (this.responseType === "" || this.responseType === "text") recordText(this.responseText);
          } catch {
            // A failed read must not affect X's own response handling.
          }
        }, { once: true });
      }
      return nativeSend.apply(this, args);
    };
  }

  if (typeof window !== "undefined" && window.location.origin === ORIGIN) install(window);
  else if (typeof module !== "undefined") module.exports = { extractAuthors, isAuthorResponse, install };
})();
