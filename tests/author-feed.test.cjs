const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");

function feed() {
  const file = path.resolve(__dirname, "../author-feed.js");
  assert.ok(existsSync(file), "author metrics can be read from X responses");
  return require(file);
}

const user = {
  __typename: "User",
  core: { screen_name: "Example" },
  relationship_counts: { followers: 4312, following: 0 },
  relationship_perspectives: { following: true, followed_by: false },
  profile_bio: { description: "fixture bio" }
};

test("extracts only allowlisted evidence from new and legacy X user shapes", () => {
  const { extractAuthors } = feed();
  const output = extractAuthors({
    data: { timeline: { item: { user_results: { result: user } } } },
    globalObjects: { users: {
      42: { screen_name: "Legacy", followers_count: 0, friends_count: 15, followed_by: true },
      43: { screen_name: "Ancillary", description: "missing stats" }
    } }
  });
  assert.deepEqual(Object.fromEntries(output), {
    example: { followingCount: "0", followers: "4,312", following: true, followedBy: false },
    legacy: { followingCount: "15", followers: "0", followedBy: true }
  });
});

test("merges duplicate partial records without turning omissions into false", () => {
  const { extractAuthors } = feed();
  assert.deepEqual(extractAuthors([
    user,
    { screen_name: "example", followers_count: 4313 },
    { core: { screen_name: "pending" }, relationship_perspectives: { follow_request_sent: true, following: false, followed_by: true } }
  ]), [
    ["example", { followingCount: "0", followers: "4,313", following: true, followedBy: false }],
    ["pending", { followedBy: true }]
  ]);
});

test("observes only expected feed, search, notifications or user lookups on the same X origin", () => {
  const { isAuthorResponse } = feed();
  assert.ok(isAuthorResponse("https://x.com/i/api/graphql/hash/HomeTimeline?variables=ignored"));
  assert.ok(isAuthorResponse("/i/api/graphql/hash/SearchTimeline"));
  assert.ok(isAuthorResponse("/i/api/graphql/hash/NotificationsTimeline"));
  assert.ok(isAuthorResponse("/i/api/2/notifications/all.json"));
  assert.ok(isAuthorResponse("/i/api/2/notifications/priority.json"));
  assert.ok(isAuthorResponse("/i/api/graphql/hash/NotificationsTimelinePriority"));
  assert.ok(isAuthorResponse("/i/api/graphql/hash/UserByScreenName"));
  for (const url of [
    "https://other.example/i/api/graphql/hash/HomeTimeline",
    "https://other.example/i/api/graphql/hash/SearchTimeline",
    "/i/api/graphql/hash/CreateTweet",
    "/i/api/graphql/hash/DmInbox",
    "/i/api/1.1/friendships/show.json"
  ]) assert.equal(isAuthorResponse(url), false);
});

test("reads author evidence from native search responses on keyword and hashtag pages", async () => {
  const { install } = feed();
  const url = "https://x.com/i/api/graphql/hash/SearchTimeline";
  const payload = { data: { search_by_raw_query: { search_timeline: { timeline: { instructions: [
    { entries: [{ content: { itemContent: { tweet_results: { result: { core: { user_results: { result: user } } } } } } }] }
  ] } } } } };

  for (const pathname of ["/search?q=%23blue&f=live", "/hashtag/blue?src=hashtag_click"]) {
    const messages = [];
    const bus = new EventEmitter();
    const page = {
      location: new URL(pathname, "https://x.com"),
      XMLHttpRequest: class {},
      addEventListener: bus.on.bind(bus),
      postMessage(message) { messages.push(message); },
      fetch: async () => ({ ok: true, url, clone: () => ({ text: async () => JSON.stringify(payload) }) })
    };
    install(page);
    await page.fetch(url);
    await new Promise(resolve => setImmediate(resolve));
    bus.emit("message", { source: page, origin: "https://x.com", data: { source: "ys-author-feed", type: "read" } });
    const evidence = { source: "ys-author-feed", type: "authors", authors: [
      ["example", { followingCount: "0", followers: "4,312", following: true, followedBy: false }]
    ] };
    assert.deepEqual(messages, [evidence, evidence], pathname);
  }
});

test("reads native responses and replays early evidence without creating any requests", async () => {
  const { install } = feed();
  const topic = "ys-author-feed";
  const url = "https://x.com/i/api/graphql/hash/HomeTimeline";
  const bus = new EventEmitter();
  const messages = [];
  let fetches = 0;
  let sends = 0;

  class Xhr extends EventEmitter {
    addEventListener(type, listener) { this.once(type, listener); }
    open(method, requestUrl) { this.responseURL = requestUrl; }
    send() {
      sends++;
      this.status = 200;
      this.responseType = "json";
      this.response = { data: { user: { ...user, core: { screen_name: "Another" } } } };
      this.emit("load");
    }
  }

  const page = {
    location: new URL("https://x.com/home"),
    XMLHttpRequest: Xhr,
    addEventListener: bus.on.bind(bus),
    postMessage(message) { messages.push(message); },
    fetch() {
      fetches++;
      return nativePromise;
    }
  };
  const nativePromise = Promise.resolve({
    ok: true, url,
    clone: () => ({ text: async () => JSON.stringify({ data: { user } }) })
  });
  install(page);
  assert.equal(page.fetch(url), nativePromise);
  await new Promise(resolve => setImmediate(resolve));
  page.location = new URL("https://x.com/notifications/priority");
  const xhr = new page.XMLHttpRequest();
  xhr.open("GET", "https://x.com/i/api/2/notifications/priority.json");
  xhr.send();
  bus.emit("message", { source: page, origin: "https://x.com", data: { source: topic, type: "read" } });
  assert.equal(fetches, 1);
  assert.equal(sends, 1);
  assert.deepEqual(messages.at(-1).authors.map(([author]) => author), ["example", "another"]);
});

test("installs observation in the page world before the timeline requests", () => {
  const manifest = require("../manifest.json");
  const listener = manifest.content_scripts.find(({ world }) => world === "MAIN");
  assert.equal(listener?.run_at, "document_start");
  assert.deepEqual(listener.js, ["reply-context.js", "author-feed.js"]);
});
