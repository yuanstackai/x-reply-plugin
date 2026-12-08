const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function transport() {
  const scope = vm.createContext({ URL, AbortSignal, Uint8Array, atob, btoa });
  vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../generation-transport.js"), "utf8"), scope);
  return scope.GenerationTransport;
}

test("accepts only the X image CDN and recognized public video thumbnail paths", () => {
  const { validateMediaUrl } = transport();
  assert.equal(validateMediaUrl?.("https://pbs.twimg.com/amplify_video_thumb/123/img/file.jpg?name=small")?.hostname, "pbs.twimg.com");
  assert.throws(() => validateMediaUrl("https://video.twimg.com/ext_tw_video/123/file.mp4"), /媒体网址/);
  assert.throws(() => validateMediaUrl("https://other.example/ext_tw_video_thumb/123/pu/img/file.jpg"), /媒体网址/);
});

test("rejects invalid frame input before decoding or uploading", async () => {
  const { loadVideoFrame } = transport();
  assert.equal(typeof loadVideoFrame, "function");
  for (const value of ["data:image/png;base64,YQ==", "https://x.com/video", "data:image/jpeg;base64,%%%%"]) {
    await assert.rejects(loadVideoFrame(value, new AbortController().signal), /视频画面/);
  }
});
