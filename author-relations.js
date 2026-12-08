const AuthorRelations = (() => {
  const MAX_AGE = 60 * 60 * 1000;
  const MAX_AUTHORS = 64;
  const STORAGE_KEY = "ysAuthorFacts";
  const RESERVED = new Set(["home", "notifications", "explore", "search", "messages", "compose", "settings", "i", "intent", "login", "logout", "privacy", "tos", "__proto__"]);

  function handle(value) {
    if (typeof value !== "string" || !/^[a-z0-9_]{1,15}$/i.test(value)) return null;
    const lower = value.toLowerCase();
    return RESERVED.has(lower) ? null : lower;
  }

  function xUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
      const url = new URL(value, "https://x.com");
      return url.origin === "https://x.com" ? url : null;
    } catch {
      return null;
    }
  }

  function profileHandle(value) {
    const match = xUrl(value)?.pathname.match(/^\/([^/]+)\/?$/);
    return handle(match?.[1]);
  }

  function surface(value) {
    const pathname = xUrl(value)?.pathname;
    if (/^\/(?:(?:home|search|hashtag\/[^/]+)\/?)?$/.test(pathname ?? "")) return "timeline";
    if (/^\/notifications(?:\/(?:priority|verified|mentions))?\/?$/.test(pathname ?? "")) return "notifications";
    return null;
  }

  function countText(value) {
    if (typeof value !== "string") return null;
    const count = value.trim();
    return count.length <= 22 && /^\d+(?:[, .\u00a0\u202f]\d+)*(?:[万萬亿億KMB])?$/i.test(count) ? count : null;
  }

  function relationship(data) {
    if (typeof data?.following !== "boolean" || typeof data.followedBy !== "boolean") return "unknown";
    if (data.following && data.followedBy) return "mutual";
    if (data.following) return "following";
    if (data.followedBy) return "followsYou";
    return "none";
  }

  function matchesFilter(filter, data, newFollower) {
    if (filter === "all") return true;
    if (filter === "following") return data?.following === true;
    if (filter === "followsYou") return data?.followedBy === true;
    if (filter === "newFollower") return newFollower;
    return filter === relationship(data);
  }

  function profileLink(value, data) {
    const author = handle(value);
    if (!author) return null;
    const label = data?.following === true ? "去主页取关" : data?.following === false ? "去主页关注" : "打开主页";
    return { href: "https://x.com/" + author, label };
  }

  function normalizeEvidence(value) {
    return Object.fromEntries(Object.entries({
      followingCount: countText(value?.followingCount),
      followers: countText(value?.followers),
      following: typeof value?.following === "boolean" ? value.following : null,
      followedBy: typeof value?.followedBy === "boolean" ? value.followedBy : null
    }).filter(([, field]) => field !== null));
  }

  function createCache(storage, now = Date.now) {
    let pending = Promise.resolve();
    function run(operation) {
      const result = pending.then(operation);
      pending = result.catch(() => {});
      return result;
    }

    function validFields(record, time) {
      return Object.fromEntries(Object.entries(record ?? {}).filter(([, field]) => time - field.at < MAX_AGE));
    }

    return {
      write(viewer, author, payload) {
        return run(async () => {
          const evidence = normalizeEvidence(payload);
          if (!Object.keys(evidence).length) return;
          const records = (await storage.get(STORAGE_KEY))[STORAGE_KEY] ?? {};
          const at = now();
          const key = viewer + ":" + author;
          const fields = Object.fromEntries(Object.entries(evidence).map(([name, value]) => [name, { at, value }]));
          const previous = validFields(records[key], at);
          delete records[key];
          records[key] = { ...previous, ...fields };
          const entries = Object.entries(records).slice(-256);
          await storage.set({ [STORAGE_KEY]: Object.fromEntries(entries) });
        });
      },
      read(viewer, authors) {
        return run(async () => {
          const records = (await storage.get(STORAGE_KEY))[STORAGE_KEY] ?? {};
          const time = now();
          const entries = [];
          for (const author of authors) {
            const fields = Object.entries(validFields(records[viewer + ":" + author], time));
            if (fields.length) entries.push([author, Object.fromEntries(fields.map(([name, field]) => [name, field.value]))]);
          }
          return Object.fromEntries(entries);
        });
      }
    };
  }

  async function handleMessage(message, sender, extensionId, cache) {
    const viewer = handle(message.viewer);
    if (sender?.id !== extensionId || sender.frameId !== 0 || !sender.tab || !sender.url?.startsWith("https://x.com/") || !viewer) {
      throw new Error("作者信息仅供 X 标签页使用");
    }
    const pageUrl = sender.tab.url?.startsWith("https://x.com/") ? sender.tab.url : sender.url;
    if (message.type === "authorFacts:read" && surface(pageUrl)) {
      if (!Array.isArray(message.authors) || message.authors.length > MAX_AUTHORS) throw new Error("作者列表无效");
      const authors = [...new Set(message.authors.map(handle).filter((name) => name && name !== viewer))];
      return { facts: await cache.read(viewer, authors) };
    }
    const author = handle(message.author);
    if (message.type === "authorFacts:save" && author && author !== viewer && profileHandle(pageUrl) === author) {
      await cache.write(viewer, author, message.data);
      return { updated: { viewer, author } };
    }
    throw new Error("作者信息与当前 X 页面不匹配");
  }

  return { MAX_AGE, MAX_AUTHORS, handle, xUrl, profileHandle, surface, countText, relationship, matchesFilter, profileLink, normalizeEvidence, createCache, handleMessage };
})();

if (typeof module !== "undefined") module.exports = AuthorRelations;
