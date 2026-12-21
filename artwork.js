"use strict";

async function readVideoThumbnail(blob, cover, signal) {
  if (cover === undefined && /^video\/(mp4|quicktime)$/.test(blob.type)) {
    cover = (await readMp4Metadata(blob).catch(() => null))?.artwork;
  }
  if (cover) return cover;
  if (signal?.aborted) return null;
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.className = "thumbnail-source";
  video.setAttribute("aria-hidden", "true");
  const url = URL.createObjectURL(blob);
  try {
    document.body.append(video);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return null;
    const frame = await new Promise((resolve) => {
      let settled = false;
      let hasFrame = false;
      function capture() {
        if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
        try {
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          hasFrame = true;
        } catch {
          return false;
        }
        return true;
      }
      function finish() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(decodeTimer);
        signal?.removeEventListener("abort", finish);
        video.pause();
        resolve(hasFrame && !signal?.aborted ? canvas : null);
      }
      const timer = setTimeout(finish, 5000);
      // Some iPhone imports only decode their first frame after muted playback starts.
      const decodeTimer = setTimeout(() => {
        if (!hasFrame) video.play().catch(() => {});
      }, 500);
      function acceptFirstFrame() {
        if (settled || hasFrame || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        if (!capture()) return finish();
        video.pause();
        const sampleTime = Number.isFinite(video.duration) ? Math.min(2, video.duration / 5) : 0;
        if (sampleTime <= .05 || video.currentTime >= sampleTime - .03) return finish();
        try { video.currentTime = sampleTime; }
        catch { finish(); }
      }
      video.addEventListener("loadeddata", acceptFirstFrame);
      video.addEventListener("playing", acceptFirstFrame);
      video.addEventListener("seeked", () => {
        if (settled) return;
        capture();
        finish();
      }, { once: true });
      video.addEventListener("error", finish, { once: true });
      signal?.addEventListener("abort", finish, { once: true });
      video.src = url;
      video.load();
    });
    const thumbnail = frame ? await new Promise((resolve) => frame.toBlob(resolve, "image/jpeg", .82)) : null;
    canvas.width = canvas.height = 0;
    return thumbnail;
  } finally {
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  }
}

function captureVideoThumbnail(video) {
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return Promise.resolve(null);
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 320 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  try {
    const context = canvas.getContext("2d");
    if (!context) return Promise.resolve(null);
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve) => canvas.toBlob((thumbnail) => {
      canvas.width = canvas.height = 0;
      resolve(thumbnail);
    }, "image/jpeg", .82));
  } catch {
    canvas.width = canvas.height = 0;
    return Promise.resolve(null);
  }
}

const MAX_TAG_SIZE = 16 * 1024 * 1024;

async function findMp4Box(file, start, end, wanted) {
  for (let count = 0; start + 8 <= end && count < 4096; count++) {
    const header = new DataView(await file.slice(start, Math.min(end, start + 16)).arrayBuffer());
    let size = header.getUint32(0);
    let headerSize = 8;
    if (size === 1) {
      if (header.byteLength < 16) return null;
      size = Number(header.getBigUint64(8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - start;
    }
    if (!Number.isSafeInteger(size) || size < headerSize || size > end - start) return null;
    const type = String.fromCharCode(header.getUint8(4), header.getUint8(5), header.getUint8(6), header.getUint8(7));
    if (type === wanted) return { start: start + headerSize, end: start + size };
    start += size;
  }
  return null;
}

async function readMp4Metadata(file, includeArtwork = true) {
  const metadata = {};
  const movie = await findMp4Box(file, 0, file.size, "moov");
  if (!movie) return metadata;
  const user = await findMp4Box(file, movie.start, movie.end, "udta");
  const parent = user ?? movie;
  const meta = await findMp4Box(file, parent.start, parent.end, "meta");
  if (!meta) return metadata;
  const items = await findMp4Box(file, meta.start + 4, meta.end, "ilst");
  if (!items) return metadata;
  for (const [key, tag] of [["title", "©nam"], ["artist", "©ART"], ["album", "©alb"]]) {
    const item = await findMp4Box(file, items.start, items.end, tag);
    if (!item) continue;
    const data = await findMp4Box(file, item.start, item.end, "data");
    if (data && data.end - data.start > 8 && data.end - data.start <= 8192) {
      const payload = await file.slice(data.start, data.end).arrayBuffer();
      const type = new DataView(payload).getUint32(0);
      if (type !== 1 && type !== 2) continue;
      metadata[key] = new TextDecoder(type === 2 ? "utf-16be" : "utf-8").decode(payload.slice(8)).trim().slice(0, 300);
    }
  }
  if (includeArtwork) {
    const cover = await findMp4Box(file, items.start, items.end, "covr");
    const data = cover && await findMp4Box(file, cover.start, cover.end, "data");
    if (data && data.end - data.start > 8 && data.end - data.start <= MAX_TAG_SIZE) {
      const header = new DataView(await file.slice(data.start, data.start + 4).arrayBuffer());
      const type = { 13: "image/jpeg", 14: "image/png" }[header.getUint32(0)];
      if (type) metadata.artwork = file.slice(data.start + 8, data.end, type);
    }
  }
  return metadata;
}

function readSize(bytes, offset, length, syncSafe = false) {
  if (offset + length > bytes.length) return -1;
  let size = 0;
  for (const value of bytes.subarray(offset, offset + length)) {
    if (syncSafe && value >= 128) return -1;
    size = size * (syncSafe ? 128 : 256) + value;
  }
  return size;
}

function undoUnsynchronization(bytes) {
  const result = new Uint8Array(bytes.length);
  let length = 0;
  for (let index = 0; index < bytes.length; index++) {
    result[length++] = bytes[index];
    if (bytes[index] === 255 && bytes[index + 1] === 0) ++index;
  }
  return result.subarray(0, length);
}

function imageType(bytes) {
  const signature = (offset, values) => values.every((value, index) => bytes[offset + index] === value);
  if (signature(0, [255, 216, 255])) return "image/jpeg";
  if (signature(0, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (signature(0, [71, 73, 70, 56])) return "image/gif";
  if (signature(0, [82, 73, 70, 70]) && signature(8, [87, 69, 66, 80])) return "image/webp";
  return null;
}

function readPicture(frame, version) {
  const encoding = frame[0];
  if (encoding === undefined || encoding > 3) return null;
  // ID3v2.2 uses a fixed three-byte image format, later versions use a MIME string.
  const formatEnd = version === 2 ? 3 : frame.indexOf(0, 1);
  if (formatEnd < 1) return null;
  const type = frame[formatEnd + 1];
  const unit = encoding === 1 || encoding === 2 ? 2 : 1;
  for (let index = formatEnd + 2; index + unit <= frame.length; index += unit) {
    if (frame[index] !== 0 || (unit === 2 && frame[index + 1] !== 0)) continue;
    const image = frame.subarray(index + unit);
    const mime = imageType(image);
    return mime ? { type, image: new Blob([image], { type: mime }) } : null;
  }
  return null;
}

function readTagText(frame) {
  const encodings = ["iso-8859-1", "utf-16le", "utf-16be", "utf-8"];
  const marker = frame[0];
  let encoding = encodings[marker];
  if (!encoding || frame.length < 2 || frame.length > 8192) return "";
  let bytes = frame.subarray(1);
  if (marker === 1 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = "utf-16be";
    bytes = bytes.subarray(2);
  }
  return new TextDecoder(encoding).decode(bytes).split("\0")[0].trim();
}

async function readTrackMetadata(file, includeArtwork = true) {
  const metadata = { artwork: null, title: "", artist: "", album: "" };
  const header = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (header[0] !== 73 || header[1] !== 68 || header[2] !== 51) return metadata;
  const version = header[3];
  const tagFlags = header[5];
  if (version < 2 || version > 4 || (version === 2 && tagFlags & 0x40)) return metadata;
  const tagSize = readSize(header, 6, 4, true);
  if (tagSize <= 0 || tagSize > MAX_TAG_SIZE || tagSize + 10 > file.size) return metadata;
  let tag = new Uint8Array(await file.slice(10, 10 + tagSize).arrayBuffer());
  if (version < 4 && tagFlags & 0x80) tag = undoUnsynchronization(tag);

  let offset = 0;
  if (version >= 3 && tagFlags & 0x40) {
    const extendedSize = readSize(tag, 0, 4, version === 4);
    if (extendedSize < 6) return metadata;
    offset = version === 3 ? 4 + extendedSize : extendedSize;
  }
  const idLength = version === 2 ? 3 : 4;
  const headerSize = version === 2 ? 6 : 10;
  const pictureId = version === 2 ? "PIC" : "APIC";
  const textFields = version === 2
    ? { TT2: "title", TP1: "artist", TAL: "album" }
    : { TIT2: "title", TPE1: "artist", TALB: "album" };
  let frontCover = false;
  while (offset + headerSize <= tag.length && tag[offset] !== 0) {
    const id = String.fromCharCode(...tag.subarray(offset, offset + idLength));
    const size = readSize(tag, offset + idLength, idLength, version === 4);
    const frameFlags = version === 2 ? 0 : tag[offset + 9];
    const bodyStart = offset + headerSize;
    offset = bodyStart + size;
    if (size <= 0 || offset > tag.length) break;
    const field = textFields[id];
    if (!field && (!includeArtwork || id !== pictureId || frontCover)) continue;
    // Compressed or encrypted frames cannot be read directly.
    if (frameFlags & (version === 3 ? 0xc0 : 0x0c)) continue;
    let frame = tag.subarray(bodyStart, offset);
    if (version === 4) {
      if (frameFlags & 0x02 || tagFlags & 0x80) frame = undoUnsynchronization(frame);
      if (frameFlags & 0x40) frame = frame.subarray(1);
      if (frameFlags & 0x01) frame = frame.subarray(4);
    } else if (version === 3 && frameFlags & 0x20) {
      frame = frame.subarray(1);
    }
    if (field) {
      if (!metadata[field]) metadata[field] = readTagText(frame);
    } else if (!frontCover) {
      const picture = readPicture(frame, version);
      if (picture && (!metadata.artwork || picture.type === 3)) {
        metadata.artwork = picture.image;
        frontCover = picture.type === 3;
      }
    }
  }
  return metadata;
}
