const ReplyContext = (() => {
  const MAX_CONTEXT_CHARS = 16000;
  const MAX_POST_CHARS = 2400;
  const MAX_POSTS = 120;
  const ID = /^\d{1,25}$/;
  const HANDLE = /^[a-z0-9_]{1,15}$/i;

  function cleanPost(value) {
    if (!value || typeof value.id !== "string" || !ID.test(value.id) || typeof value.text !== "string") return null;
    const text = value.text.trim();
    const author = typeof value.author === "string" && HANDLE.test(value.author) ? value.author.toLowerCase() : "";
    const parentId = value.parentId === null ? null
      : typeof value.parentId === "string" && ID.test(value.parentId) ? value.parentId : undefined;
    return { id: value.id, parentId, author, text: text.slice(0, MAX_POST_CHARS), shortened: text.length > MAX_POST_CHARS || value.shortened === true };
  }

  function extract(payload) {
    const found = new Map();
    let visited = 0;
    function visit(value, depth) {
      if (!value || typeof value !== "object" || depth > 48 || ++visited > 50000) return;
      const { legacy, rest_id: id } = value;
      if (typeof id === "string" && typeof legacy?.full_text === "string" && (!value.__typename || value.__typename === "Tweet")) {
        const user = value.core?.user_results?.result;
        const row = cleanPost({
          id,
          parentId: legacy.in_reply_to_status_id_str ?? (legacy.conversation_id_str === id ? null : undefined),
          author: user?.core?.screen_name ?? user?.legacy?.screen_name,
          text: value.note_tweet?.note_tweet_results?.result?.text ?? legacy.full_text
        });
        if (row && (found.size < MAX_POSTS || found.has(row.id))) found.set(row.id, row);
      }
      for (const [key, nested] of Object.entries(value)) {
        if (key === "quoted_status_result" || key === "retweeted_status_result") continue;
        visit(nested, depth + 1);
      }
    }
    visit(payload, 0);
    return [...found.values()];
  }

  function ancestors(records, targetId) {
    const turns = [];
    const visited = new Set([targetId]);
    let parent = records.get(targetId)?.parentId;
    while (parent && !visited.has(parent)) {
      const post = records.get(parent);
      if (!post) break;
      visited.add(parent);
      if (post.text) turns.unshift(post);
      parent = post.parentId;
    }
    return { turns, complete: parent === null };
  }

  function format(turns, viewer) {
    return turns.map(({ author, text, shortened }) => {
      const speaker = author ? (author === viewer ? "我 @" : "@") + author : "上文";
      return speaker + "\n" + text + (shortened ? "…" : "");
    }).join("\n\n");
  }

  function limit(rows, viewer) {
    const candidates = rows.map(cleanPost).filter((row) => row?.text);
    const turns = [];
    const root = candidates[0];
    let size = root ? format([root], viewer).length : 0;
    for (let i = candidates.length - 1; i > 0; i--) {
      const item = candidates[i];
      const added = format([item], viewer).length + 2;
      if (size + added > MAX_CONTEXT_CHARS) break;
      turns.unshift(item);
      size += added;
    }
    if (root) turns.unshift(root);
    return {
      turns, text: format(turns, viewer),
      truncated: turns.length < candidates.length || candidates.some((item) => item.shortened)
    };
  }

  return { MAX_CONTEXT_CHARS, MAX_POSTS, cleanPost, extract, ancestors, format, limit };
})();

if (typeof module !== "undefined") module.exports = ReplyContext;
