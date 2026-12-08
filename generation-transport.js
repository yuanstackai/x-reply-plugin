(() => {
  "use strict";

  const MAX_STREAM_BYTES = 4 * 1024 * 1024;
  const MAX_EVENT_CHARS = 512 * 1024;
  const MAX_CONTENT_CHARS = 64 * 1024;
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
  const MAX_IMAGE_PIXELS = 32 * 1024 * 1024;
  const MAX_IMAGE_EDGE = 1400;
  const MEDIA_TIMEOUT_MS = 8000;
  const IMAGE_TYPES = new Set(["image/jpeg", "image/png"]);
  const CANDIDATE_FIELDS = new Set(["anchor", "text", "translation", "source", "mediaIndex"]);
  const MEDIA_URL = /^https:\/\/pbs\.twimg\.com\/(?:media\/|(?:(?:amplify_video_thumb|ext_tw_video_thumb)\/\d+\/(?:pu\/)?img\/|tweet_video_thumb\/))[A-Za-z0-9_-]+(?:\.(?:jpe?g|png))?(?:\?[A-Za-z0-9=_&-]+)?$/;

  async function readEventStream(response, { onText } = {}) {
    if (!response.body) throw new Error("生成接口未返回流式正文");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const lineBreaks = /[\r\n]/g;
    let content = "";
    let pendingLine = "";
    let skipLeadingLf = false;
    let dataLines = [];
    let eventName = "";
    let eventChars = 0;
    let receivedBytes = 0;
    let ended = false;
    let sawStop = false;

    async function dispatchEvent() {
      const name = eventName;
      const raw = dataLines.join("\n").trim();
      eventName = "";
      dataLines = [];
      eventChars = 0;

      if (name === "error") throw new Error("生成接口返回了流式错误");
      if (!raw || name === "ping" || name === "keepalive") return false;
      if (raw === "[DONE]") return true;

      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        throw new Error("生成接口返回了无效的流式事件");
      }
      if (payload?.error != null) throw new Error("生成接口返回了流式错误");
      const choices = Array.isArray(payload?.choices) ? payload.choices : [];
      const choice = choices.find((entry) => entry?.index === 0) ??
        (choices[0]?.index == null ? choices[0] : undefined);
      const delta = choice?.delta?.content;
      if (typeof delta === "string" && delta.length) {
        if (content.length + delta.length > MAX_CONTENT_CHARS) {
          throw new Error("生成正文超出大小限制");
        }
        content += delta;
        if (onText) await onText(content);
      }
      const reason = choice?.finish_reason;
      if (reason === "length") throw new Error("生成达到模型的长度限制");
      if (reason === "content_filter") throw new Error("模型因内容过滤结束生成");
      if (reason && reason !== "stop") throw new Error("模型未正常结束生成");
      if (reason === "stop") sawStop = true;
      return false;
    }

    function recordField(line) {
      if (line.length > MAX_EVENT_CHARS) throw new Error("流式事件超出大小限制");
      const separator = line.indexOf(":");
      const field = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? "" : line.slice(separator + 1).replace(/^ /, "");
      if (field === "event") eventName = value;
      if (field === "data") {
        eventChars += value.length + 1;
        if (eventChars > MAX_EVENT_CHARS) throw new Error("流式事件超出大小限制");
        dataLines.push(value);
      }
    }

    async function consumeChunk(chunk) {
      if (!chunk) return false;
      let offset = skipLeadingLf && chunk[0] === "\n" ? 1 : 0;
      skipLeadingLf = false;
      lineBreaks.lastIndex = offset;
      for (let lineBreak; (lineBreak = lineBreaks.exec(chunk));) {
        const line = pendingLine + chunk.slice(offset, lineBreak.index);
        pendingLine = "";
        if (lineBreak[0] === "\r") {
          if (chunk[lineBreaks.lastIndex] === "\n") lineBreaks.lastIndex++;
          else if (lineBreaks.lastIndex === chunk.length) skipLeadingLf = true;
        }
        offset = lineBreaks.lastIndex;
        if (line) recordField(line);
        else if (await dispatchEvent()) return true;
      }
      pendingLine += chunk.slice(offset);
      if (pendingLine.length > MAX_EVENT_CHARS) throw new Error("流式事件超出大小限制");
      return false;
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          ended = true;
          if (await consumeChunk(decoder.decode())) return content;
          if (pendingLine) recordField(pendingLine);
          if (await dispatchEvent() || sawStop) return content;
          throw new Error("流式响应意外中断");
        }
        receivedBytes += value.byteLength;
        if (receivedBytes > MAX_STREAM_BYTES) throw new Error("流式响应超出大小限制");
        if (await consumeChunk(decoder.decode(value, { stream: true }))) return content;
      }
    } finally {
      if (!ended) reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  function readCompletedObjects(text) {
    if (typeof text !== "string" || text.length > MAX_CONTENT_CHARS) return [];
    const input = text.trimStart().replace(/^\x60{3}(?:json)?[ \t]*\r?\n\s*/i, "");
    if (input[0] !== "[") return [];

    const candidates = [];
    let objectStart = -1;
    let braces = 0;
    let quoted = false;
    let escaped = false;
    let expectingObject = true;
    for (let offset = 1; offset < input.length; offset++) {
      const char = input[offset];
      if (objectStart === -1) {
        if (/\s/.test(char)) continue;
        if (expectingObject && char === "{") {
          objectStart = offset;
          braces = 1;
        } else if (!expectingObject && char === ",") {
          expectingObject = true;
        } else {
          break;
        }
        continue;
      }

      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === "{") braces++;
      else if (char === "}" && --braces === 0) {
        let item;
        try {
          item = JSON.parse(input.slice(objectStart, offset + 1));
        } catch {
          break;
        }
        if (typeof item.anchor === "string" && item.anchor.trim() &&
            typeof item.text === "string" && item.text.trim() &&
            (!Object.hasOwn(item, "source") || typeof item.source === "string") &&
            (!Object.hasOwn(item, "mediaIndex") || Number.isSafeInteger(item.mediaIndex)) &&
            Object.keys(item).every((key) => CANDIDATE_FIELDS.has(key))) {
          candidates.push(item);
        }
        objectStart = -1;
        expectingObject = false;
      }
    }

    return candidates;
  }

  function validateMediaUrl(value) {
    if (typeof value !== "string" || value.length > 512 || !MEDIA_URL.test(value.trimEnd()) || value !== value.trimEnd()) {
      throw new Error("媒体网址必须指向 X 的公开图片");
    }

    const url = new URL(value);
    const names = new Set();
    for (const [key, parameter] of url.searchParams) {
      const valid = key === "format" && /^(?:jpe?g|png)$/.test(parameter) ||
        key === "name" && /^[a-z0-9]{1,16}$/.test(parameter);
      if (!valid || names.has(key)) throw new Error("媒体网址包含不支持的参数");
      names.add(key);
    }
    return url;
  }

  async function readImageBytes(response) {
    if (!response.body) throw new Error("媒体服务器未返回图片数据");
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    let ended = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          ended = true;
          break;
        }
        size += value.byteLength;
        if (size > MAX_IMAGE_BYTES) throw new Error("媒体图片超出大小限制");
        chunks.push(value);
      }
    } finally {
      if (!ended) reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  function imageDimensions(bytes, mimeType) {
    if (mimeType === "image/png") {
      const header = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
      if (bytes.length < 33 || !header.every((byte, index) => bytes[index] === byte)) return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return [view.getUint32(16), view.getUint32(20)];
    }

    if (bytes[0] !== 255 || bytes[1] !== 216) return null;
    for (let offset = 2; offset + 4 <= bytes.length && bytes[offset++] === 255;) {
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      const length = bytes[offset] * 256 + bytes[offset + 1];
      if (marker === 218 || marker === 217 || length < 2 || offset + length > bytes.length) break;
      if (length >= 8 && marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
        return [bytes[offset + 5] * 256 + bytes[offset + 6], bytes[offset + 3] * 256 + bytes[offset + 4]];
      }
      offset += length;
    }
    return null;
  }

  async function normalizeImage(bytes, mimeType, signal) {
    const dimensions = imageDimensions(bytes, mimeType);
    if (!dimensions) throw new Error("媒体图片的实际格式与响应类型不符");
    const [width, height] = dimensions;
    if (!width || !height || width * height > MAX_IMAGE_PIXELS) {
      throw new Error("媒体图片超出像素大小限制");
    }

    signal.throwIfAborted();
    if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return bytes;

    let bitmap;
    try {
      bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
      signal.throwIfAborted();
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale))
      );
      const context = canvas.getContext("2d");
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const image = await canvas.convertToBlob({ type: mimeType, quality: 0.86 });
      signal.throwIfAborted();
      if (image.type !== mimeType || !image.size || image.size > MAX_IMAGE_BYTES) {
        throw new Error("媒体图片转换后的格式或大小不符合限制");
      }
      const encoded = new Uint8Array(await image.arrayBuffer());
      signal.throwIfAborted();
      return encoded;
    } catch {
      signal.throwIfAborted();
      throw new Error("媒体图片无法解码或转换");
    } finally {
      bitmap?.close();
    }
  }

  async function loadImage(url, signal) {
    let response;
    try {
      response = await fetch(url.href, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal
      });
    } catch {
      signal.throwIfAborted();
      throw new Error("未能连接 X 媒体服务器或媒体网址发生跳转");
    }
    try {
      if (!response.ok || response.redirected) throw new Error("X 媒体服务器未返回可用图片");
      const mimeType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
      if (!IMAGE_TYPES.has(mimeType)) throw new Error("媒体图片必须是 JPEG 或 PNG");
      if (Number(response.headers.get("Content-Length")) > MAX_IMAGE_BYTES) {
        throw new Error("媒体图片超出大小限制");
      }
      const bytes = await readImageBytes(response);
      const image = await normalizeImage(bytes, mimeType, signal);
      return imageDataUrl(image, mimeType);
    } finally {
      if (response.body && !response.bodyUsed) response.body.cancel().catch(() => {});
    }
  }

  function imageDataUrl(image, mimeType) {
    const binary = [];
    for (let offset = 0; offset < image.length; offset += 8192) {
      binary.push(String.fromCharCode(...image.subarray(offset, offset + 8192)));
    }
    return "data:" + mimeType + ";base64," + btoa(binary.join(""));
  }

  async function loadVideoFrame(value, signal) {
    if (typeof value !== "string" || value.length > 840000 || !/^data:image\/jpeg;base64,[a-z0-9+/]+={0,2}$/i.test(value)) {
      throw new Error("视频画面不是受支持的 JPEG 图片");
    }
    try {
      const bytes = Uint8Array.from(atob(value.slice("data:image/jpeg;base64,".length)), (character) => character.charCodeAt(0));
      const image = await normalizeImage(bytes, "image/jpeg", signal);
      return imageDataUrl(image, "image/jpeg");
    } catch {
      signal.throwIfAborted();
      throw new Error("视频画面无法解码或转换");
    }
  }

  async function loadImages(urls, signal) {
    if (!Array.isArray(urls) || urls.length > 5) throw new Error("一次最多读取五张媒体画面");
    const allowed = urls.map(validateMediaUrl);
    if (!allowed.length) return [];
    const timeout = AbortSignal.timeout(MEDIA_TIMEOUT_MS);
    const downloadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      downloadSignal.throwIfAborted();
      return await Promise.all(allowed.map((url) => loadImage(url, downloadSignal)));
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      if (timeout.aborted) throw new Error("读取媒体图片超时");
      throw error;
    }
  }

  globalThis.GenerationTransport = Object.freeze({ readEventStream, readCompletedObjects, loadImages, loadVideoFrame, validateMediaUrl });
})();
