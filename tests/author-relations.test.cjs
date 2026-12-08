const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
const searchRoutes = ["/search?q=%23blue&f=live", "/hashtag/blue?src=hashtag_click"];

function api() {
  const file = path.join(root, "author-relations.js");
  assert.ok(fs.existsSync(file), "The author relationships module is registered by the extension");
  return require(file);
}

test("recognizes canonical profile routes and count text without guessing", () => {
  const { profileHandle, countText, surface } = api();
  for (const route of ["/notifications", "/notifications/priority", "/notifications/mentions", "/notifications/verified"]) {
    assert.equal(surface(route), "notifications");
  }
  assert.equal(profileHandle("https://x.com/Example_1?ref=home"), "example_1");
  for (const url of [undefined, null, "", "https://x.com/notifications", "https://x.com/i", "https://x.com/foo/status/42", "https://x.example/foo"]) {
    assert.equal(profileHandle(url), null);
  }
  for (const value of ["0", "9,551", "1.2万", "2.4K", "1 234"]) assert.equal(countText(value), value);
  for (const value of ["", "正在关注", "text 123", "1,234 followers"]) assert.equal(countText(value), null);
});

test("requires evidence in both directions, and keeps follow notifications separate", () => {
  const { relationship, matchesFilter } = api();
  assert.equal(relationship({ following: true, followedBy: true }), "mutual");
  assert.equal(relationship({ following: false, followedBy: true }), "followsYou");
  assert.equal(relationship({ following: true, followedBy: false }), "following");
  assert.equal(relationship({ following: false, followedBy: false }), "none");
  assert.equal(relationship({ following: true, followedBy: null }), "unknown");
  const unknown = { following: true };
  assert.equal(matchesFilter("following", unknown, false), true);
  assert.equal(matchesFilter("mutual", unknown, true), false);
  assert.equal(matchesFilter("unknown", unknown, true), true);
  assert.equal(matchesFilter("newFollower", unknown, true), true);
  assert.equal(matchesFilter("newFollower", { followedBy: true }, false), false);
});

test("mounts author cards on X search and hashtag routes", () => {
  const { surface } = api();
  for (const route of searchRoutes) assert.equal(surface(route), "timeline", route);
  for (const route of ["/hashtag", "/hashtag/blue/other", "/search/advanced", "https://x.example/search"]) {
    assert.equal(surface(route), null, route);
  }
});

test("routes follow and unfollow entry points to the native public profile", () => {
  const { profileLink } = api();
  assert.deepEqual(profileLink("Example", { following: true }), { href: "https://x.com/example", label: "去主页取关" });
  assert.deepEqual(profileLink("Example", { following: false }), { href: "https://x.com/example", label: "去主页关注" });
  assert.deepEqual(profileLink("Example", null), { href: "https://x.com/example", label: "打开主页" });
  assert.equal(profileLink("foo/status/1", {}), null);
});

test("only accepts top-frame X messages and prevents evidence writes for the wrong profile", async () => {
  const { handleMessage } = api();
  const cache = { write: async () => {}, read: async () => ({}) };
  const sender = { id: "extension", frameId: 0, tab: { id: 12 }, url: "https://x.com/author" };
  const write = { type: "authorFacts:save", viewer: "me", author: "author", data: { followers: "1" } };
  await handleMessage(write, sender, "extension", cache);
  for (const wrong of [{ frameId: 1 }, { url: "https://x.example/author" }, { url: "https://x.com/other" }, { id: "other" }]) {
    await assert.rejects(handleMessage(write, { ...sender, ...wrong }, "extension", cache));
  }
  const read = { type: "authorFacts:read", viewer: "me", authors: ["author"] };
  await assert.rejects(handleMessage(read, sender, "extension", cache));
  await handleMessage(read, { ...sender, url: "https://x.com/notifications" }, "extension", cache);
  for (const route of searchRoutes) {
    assert.deepEqual(await handleMessage(read, { ...sender, url: "https://x.com" + route }, "extension", cache), { facts: {} });
  }
});

test("expires each observation independently and isolates results by signed-in viewer", async () => {
  const { createCache, MAX_AGE } = api();
  const data = {};
  const session = {
    get: async () => structuredClone(data),
    set: async (update) => Object.assign(data, structuredClone(update))
  };
  let now = 0;
  const cache = createCache(session, () => now);
  await Promise.all([
    cache.write("viewer", "author", { followers: "9,622", following: false, followedBy: true }),
    cache.write("other", "author", { following: true })
  ]);
  assert.deepEqual(await cache.read("viewer", ["author"]), { author: { followers: "9,622", following: false, followedBy: true } });
  assert.deepEqual(await cache.read("other", ["author"]), { author: { following: true } });
  now = MAX_AGE - 5;
  await cache.write("viewer", "author", { followers: "9,630", following: null });
  now += 6;
  assert.deepEqual(await cache.read("viewer", ["author"]), { author: { followers: "9,630" } });
  assert.deepEqual(await cache.read("other", ["author"]), {});
});

test("loads author cards through the existing MV3 entries", () => {
  const manifest = require("../manifest.json");
  assert.equal(manifest.manifest_version, 3);
  const entry = manifest.content_scripts.find(({ js }) => js.includes("author-cards.js"));
  assert.ok(entry.js.indexOf("author-relations.js") >= 0);
  assert.ok(entry.js.indexOf("author-cards.js") > entry.js.indexOf("author-relations.js"));
  assert.ok(entry.css.includes("author-cards.css"));
  assert.match(fs.readFileSync(path.join(root, manifest.background.service_worker), "utf8"), /importScripts\([^\n]*"author-relations.js"/);
});
