const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");

function context() {
  const source = path.resolve(__dirname, "../reply-context.js");
  assert.ok(existsSync(source), "reply generation can trace an earlier conversation");
  return require(source);
}

function tweet(id, parent, author, text) {
  return {
    __typename: "Tweet", rest_id: id,
    legacy: { conversation_id_str: "100", in_reply_to_status_id_str: parent, full_text: text },
    core: { user_results: { result: { core: { screen_name: author } } } }
  };
}

test("collects the original and all prior turns on the selected branch in order", () => {
  const { extract, ancestors, format } = context();
  const rows = extract({
    data: [
      tweet("120", "110", "Alice", "第二轮回复"),
      tweet("111", "100", "Elsewhere", "隔壁回复分支"),
      tweet("130", "120", "Me", "目标回复"),
      { __typename: "TweetWithVisibilityResults", tweet: tweet("110", "100", "Me", "我之前回的内容") },
      tweet("140", "130", "Alice", "更晚的回复"),
      { ...tweet("100", undefined, "Alice", "缩略正文"), note_tweet: { note_tweet_results: { result: { text: "完整的原帖正文" } } } }
    ]
  });
  const result = ancestors(new Map(rows.map(row => [row.id, row])), "130");
  assert.equal(result.complete, true);
  assert.deepEqual(result.turns.map(row => row.id), ["100", "110", "120"]);
  assert.equal(format(result.turns, "me"), "@alice\n完整的原帖正文\n\n我 @me\n我之前回的内容\n\n@alice\n第二轮回复");
});

test("identifies a missing parent without importing a sibling or marking the chain complete", () => {
  const { extract, ancestors } = context();
  const rows = extract([tweet("130", "120", "Me", "目标回复"), tweet("120", "110", "Alice", "可见的上文"), tweet("100", undefined, "Alice", "未证实连接")]);
  const result = ancestors(new Map(rows.map(row => [row.id, row])), "130");
  assert.deepEqual(result.turns.map(row => row.id), ["120"]);
  assert.equal(result.complete, false);
});

test("limits excessive context while keeping the original and the nearest replies", () => {
  const { limit, MAX_CONTEXT_CHARS } = context();
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: String(i), author: "Alice", text: "文".repeat(900) }));
  const kept = limit(rows, "me");
  assert.equal(kept.turns[0].id, "0");
  assert.equal(kept.turns.at(-1).id, "29");
  assert.ok(kept.text.length <= MAX_CONTEXT_CHARS);
  assert.equal(kept.truncated, true);
});

test("recognizes only X conversation reads for passive context", () => {
  const { isConversationResponse } = require("../author-feed.js");
  assert.ok(isConversationResponse?.("https://x.com/i/api/graphql/hash/TweetDetail"));
  assert.ok(isConversationResponse("/i/api/graphql/hash/TweetResultByRestId"));
  assert.equal(isConversationResponse("/i/api/graphql/hash/CreateTweet"), false);
  assert.equal(isConversationResponse("https://elsewhere.example/i/api/graphql/hash/TweetDetail"), false);
});
