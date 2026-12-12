import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import mongoose from "mongoose";
import sharp from "sharp";
import { config } from "../config.js";
import { Projector, ProjectorPhoto } from "../models/index.js";
import { deleteMedia, saveMedia } from "./media.js";
import { R2_REF } from "./r2.js";
import { budget } from "./capacity.js";
import { fail } from "../routes/validation.js";

// "Khách gửi ảnh lên màn hình chiếu". Máy chủ là nơi quyết định ảnh nào đang chiếu và chiếu bao lâu, để mọi
// màn hình (TV, cửa sổ xem trước) luôn thấy cùng một ảnh; màn hình chiếu chỉ vẽ ảnh và báo "đã hiện" (ack).
// Giả định một máy chủ duy nhất (Render Starter): trạng thái chiếu giữ trong bộ nhớ và ghi vào MongoDB.

export const MAX_PHOTOS = 200;
export const MAX_EDGE = 3840;
export const JPEG_QUALITY = 93;
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const THUMB_EDGE = 480;
// Màn hình chiếu coi là đang mở nếu có kết nối SSE hoặc hỏi trạng thái trong chừng này mili giây.
const DISPLAY_ALIVE_MS = 15_000;
// Màn hình không báo "đã hiện" (lỗi tải ảnh…): sau chừng này vẫn tính giờ chiếu để hàng chờ không kẹt.
const ACK_GRACE_MS = 45_000;

export const clock = { now: () => Date.now() };
export const projectorEvents = new EventEmitter();
projectorEvents.setMaxListeners(100);

// ── Hàng đợi tuần tự cho mọi thay đổi trạng thái ───────────────────────────────────────
let chain = Promise.resolve();
const locked = (fn) => {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
};

// ── Cấu hình + trạng thái (một bản ghi) ────────────────────────────────────────────────
let cache = null;
let timer = null;
export const newDisplayKey = () => crypto.randomBytes(24).toString("hex");

async function load() {
  if (cache) return cache;
  let doc;
  try {
    doc = await Projector.findOneAndUpdate(
      { key: "main" },
      { $setOnInsert: { displayKey: newDisplayKey() } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
  } catch (error) {
    if (error.code !== 11000) throw error;
    doc = await Projector.findOne({ key: "main" }).lean();
  }
  cache = doc;
  schedule();
  return cache;
}
// Dùng cho kiểm thử: bỏ bộ nhớ đệm để đọc lại từ cơ sở dữ liệu.
export function resetProjectorCache() {
  cache = null;
  clearTimeout(timer);
  timer = null;
  displays.sse = 0;
  displays.lastSeen = 0;
}
async function patch(fields) {
  const c = await load();
  Object.assign(c, fields, { version: c.version + 1 });
  await Projector.updateOne({ key: "main" }, { $set: { ...fields, version: c.version } });
  bump();
}
function bump() {
  projectorEvents.emit("change", cache.version);
  schedule();
}

// ── Màn hình chiếu đang mở? ─────────────────────────────────────────────────────────────
const displays = { sse: 0, lastSeen: 0 };
export const touchDisplay = () => { displays.lastSeen = clock.now(); };
export const displayConnected = (delta) => { displays.sse = Math.max(0, displays.sse + delta); touchDisplay(); };
const displayAlive = (t = clock.now()) => displays.sse > 0 || t - displays.lastSeen < DISPLAY_ALIVE_MS;
export const displayCount = () => displays.sse;

// ── Chọn ảnh chiếu ──────────────────────────────────────────────────────────────────────
const sameId = (a, b) => a && b && String(a) === String(b);
const nextWaiting = (exclude) =>
  ProjectorPhoto.findOne({ status: "waiting", ...(exclude && { _id: { $ne: exclude } }) }).sort({ _id: 1 }).lean();
async function nextOld(currentId) {
  return (await ProjectorPhoto.findOne({ status: "shown", _id: { $gt: currentId } }).sort({ _id: 1 }).lean())
    || (await ProjectorPhoto.findOne({ status: "shown" }).sort({ _id: 1 }).lean());
}

async function select(photoId) {
  const c = await load();
  const t = new Date(clock.now());
  if (c.currentId && !sameId(c.currentId, photoId))
    await ProjectorPhoto.updateOne({ _id: c.currentId }, { status: "shown", shownAt: t });
  await ProjectorPhoto.updateOne({ _id: photoId }, { status: "showing" });
  await patch({ currentId: photoId, seq: c.seq + 1, selectedAt: t, ackedAt: null });
}
async function clearCurrent() {
  const c = await load();
  if (c.currentId) await ProjectorPhoto.updateOne({ _id: c.currentId, status: "showing" }, { status: "shown", shownAt: new Date(clock.now()) });
  await patch({ currentId: null, selectedAt: null, ackedAt: null });
}

// Một bước: nếu đã đến lúc, chuyển sang ảnh kế tiếp (hoặc giữ / lặp / để trống theo cài đặt).
async function tickNow() {
  const c = await load();
  const t = clock.now();
  if (!displayAlive(t)) return;
  const current = c.currentId ? await ProjectorPhoto.findById(c.currentId).lean() : null;
  if (!current) {
    if (c.currentId) await clearCurrent();
    const next = await nextWaiting();
    if (next) await select(next._id);
    return;
  }
  const ack = c.ackedAt
    || (c.selectedAt && t - new Date(c.selectedAt).getTime() > ACK_GRACE_MS ? c.selectedAt : null);
  if (!ack || t - new Date(ack).getTime() < c.seconds * 1000) return;
  const next = await nextWaiting(current._id);
  if (next) return select(next._id);
  // Không còn ảnh chờ.
  if (c.keepLast) return;
  if (c.loopOld) {
    const old = await nextOld(current._id);
    if (old && !sameId(old._id, current._id)) await select(old._id);
    return;
  }
  await clearCurrent();
}
export const tick = () => locked(tickNow);

// Hẹn giờ chuyển ảnh đúng lúc hết số giây (không cần chờ màn hình hỏi lại).
function schedule() {
  clearTimeout(timer);
  timer = null;
  const c = cache;
  if (!c?.currentId) return;
  const ack = c.ackedAt || (c.selectedAt && new Date(new Date(c.selectedAt).getTime() + ACK_GRACE_MS));
  if (!ack) return;
  const wait = Math.max(0, new Date(ack).getTime() + c.seconds * 1000 - clock.now()) + 30;
  timer = setTimeout(() => tick().catch((e) => console.error("Màn hình chiếu: chuyển ảnh lỗi:", e.message)), Math.min(wait, 2 ** 31 - 1));
  timer.unref?.();
}

// Màn hình báo ảnh (lần chọn seq) đã thực sự hiện: từ đây mới tính số giây chiếu.
export const ack = (seq) => locked(async () => {
  const c = await load();
  if (!c.currentId || c.ackedAt || Number(seq) !== c.seq) return false;
  await patch({ ackedAt: new Date(clock.now()) });
  return true;
});

// ── Dữ liệu cho màn hình chiếu / khách / quản lý ───────────────────────────────────────
export const publicSettings = (c) => ({
  keepLast: c.keepLast,
  seconds: c.seconds,
  loopOld: c.loopOld,
  fillPortrait: c.fillPortrait,
  sharpness: c.sharpness,
  bgColor: c.bgColor,
  hasBackground: Boolean(c.bgFile),
  bgVersion: c.bgVersion,
});

// Các ô chữ sửa được trên trang khách (khớp với photobooth-fe/src/projector/texts.js).
export const TEXT_KEYS = ["kicker", "title", "lead", "choose", "chooseMore", "limitNote", "clearAll", "confirm", "preparing",
  "sending", "progress", "retry", "sentTag", "waitingTitle", "waitingOne", "waitingMany", "waitingAhead", "waitingHint",
  "showingTitle", "showingText", "doneTitle", "doneText", "again"];
export async function guestTexts() {
  return (await load()).texts || {};
}

export async function displayKeyMatches(key) {
  const c = await load();
  const a = crypto.createHash("sha256").update(String(key)).digest();
  const b = crypto.createHash("sha256").update(c.displayKey).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function displayState() {
  touchDisplay();
  await tick();
  const c = await load();
  const [current, next] = await Promise.all([
    c.currentId ? ProjectorPhoto.findById(c.currentId).lean() : null,
    nextWaiting(c.currentId),
  ]);
  return {
    version: c.version,
    current: current && { id: String(current._id), seq: c.seq, width: current.width, height: current.height },
    next: next ? { id: String(next._id) } : null,
    settings: publicSettings(c),
  };
}

// Trạng thái ảnh của MỘT phiên khách: chỉ ảnh có đúng mã phiên mới được trả về.
export async function guestStatus(session, ids) {
  const c = await load();
  const photos = await ProjectorPhoto.find({ session, _id: { $in: ids } }).select("status createdAt").lean();
  const byId = new Map(photos.map((p) => [String(p._id), p]));
  return Promise.all(ids.map(async (id) => {
    const p = byId.get(String(id));
    if (!p) return { id: String(id), state: "gone" };
    if (p.status === "waiting")
      return { id: String(id), state: "waiting", ahead: await ProjectorPhoto.countDocuments({ status: "waiting", _id: { $lt: p._id } }) };
    if (p.status === "showing" && sameId(c.currentId, p._id))
      return { id: String(id), state: c.ackedAt ? "showing" : "waiting", ahead: 0 };
    return { id: String(id), state: "shown" };
  }));
}

export async function adminOverview() {
  const c = await load();
  const photos = await ProjectorPhoto.find().sort({ _id: -1 }).limit(MAX_PHOTOS).lean();
  return {
    version: c.version,
    displayKey: c.displayKey,
    settings: publicSettings(c),
    texts: c.texts || {},
    displays: displays.sse,
    currentId: c.currentId ? String(c.currentId) : null,
    photos: photos.map((p) => ({
      id: String(p._id),
      status: p.status,
      createdAt: p.createdAt,
      width: p.width,
      height: p.height,
      bytes: p.bytes,
      current: sameId(c.currentId, p._id),
    })),
  };
}

export const getPhoto = (id) => ProjectorPhoto.findById(id).lean();
export async function backgroundFile() {
  return (await load()).bgFile || "";
}

// ── Ảnh ─────────────────────────────────────────────────────────────────────────────────
const storedName = (name) => (config.mediaStorageProvider === "r2" ? `${R2_REF}projector/${name}` : `projector-${name}`);

// Xử lý ảnh nặng RAM: chờ lượt như hàng chờ lưu ảnh (1 ảnh một lúc trên máy 512 MB).
let running = 0;
const waiters = [];
async function withSlot(fn) {
  if (running >= Math.max(1, budget.saves)) await new Promise((resolve) => waiters.push(resolve));
  running++;
  try {
    return await fn();
  } finally {
    running--;
    waiters.shift()?.();
  }
}

const LIMITS = { failOn: "error", limitInputPixels: 64_000_000 };
// Ảnh thật (JPEG/PNG/WebP) → JPEG đứng đúng chiều, cạnh dài tối đa 3840 px, chất lượng 93%, đã bỏ thông tin vị trí (EXIF).
export function normalizeImage(buffer, { edge = MAX_EDGE, quality = JPEG_QUALITY, detail = true } = {}) {
  return withSlot(async () => {
    let meta;
    try {
      meta = await sharp(buffer, LIMITS).metadata();
    } catch {
      fail(415, "Tệp này không phải ảnh JPG, PNG hoặc WebP hợp lệ.");
    }
    if (!["jpeg", "png", "webp"].includes(meta.format))
      fail(415, "Chỉ nhận ảnh JPG, PNG hoặc WebP. Ảnh iPhone (HEIC) sẽ được chuyển trên điện thoại trước khi gửi.");
    try {
      const { data, info } = await sharp(buffer, LIMITS)
        .rotate()
        .flatten({ background: "#ffffff" })
        .resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality, ...(detail && { chromaSubsampling: "4:4:4" }) })
        .toBuffer({ resolveWithObject: true });
      return { data, width: info.width, height: info.height };
    } catch {
      fail(415, "Không đọc được ảnh này. Vui lòng chọn ảnh khác.");
    }
  });
}

export async function addPhoto({ session, uploadId, buffer }) {
  const existing = await ProjectorPhoto.findOne({ session, uploadId }).lean();
  if (existing) return existing;
  const main = await normalizeImage(buffer);
  const thumb = await normalizeImage(main.data, { edge: THUMB_EDGE, quality: 76, detail: false });
  const _id = new mongoose.Types.ObjectId();
  const file = storedName(`${_id}.jpg`);
  const thumbFile = storedName(`${_id}-t.jpg`);
  await saveMedia(file, main.data, "image/jpeg");
  await saveMedia(thumbFile, thumb.data, "image/jpeg");
  let photo;
  try {
    photo = (await ProjectorPhoto.create({
      _id, session, uploadId, file, thumbFile, width: main.width, height: main.height, bytes: main.data.length,
    })).toObject();
  } catch (error) {
    await deleteMedia([file, thumbFile]).catch(() => {});
    if (error.code === 11000) return ProjectorPhoto.findOne({ session, uploadId }).lean();
    throw error;
  }
  await locked(async () => {
    await trim();
    await patch({});
    await tickNow();
  });
  return photo;
}

// Quá 200 ảnh: xoá ảnh cũ nhất (không xoá ảnh đang chiếu).
async function trim() {
  const c = await load();
  const total = await ProjectorPhoto.countDocuments();
  if (total <= MAX_PHOTOS) return;
  const old = await ProjectorPhoto.find(c.currentId ? { _id: { $ne: c.currentId } } : {})
    .sort({ _id: 1 }).limit(total - MAX_PHOTOS).lean();
  await ProjectorPhoto.deleteMany({ _id: { $in: old.map((p) => p._id) } });
  await deleteMedia(old.flatMap((p) => [p.file, p.thumbFile])).catch((e) => console.error("Xoá ảnh cũ lỗi:", e.message));
}

export const removePhoto = (id) => locked(async () => {
  const c = await load();
  const photo = await ProjectorPhoto.findByIdAndDelete(id).lean();
  if (!photo) fail(404, "Không tìm thấy ảnh.");
  await deleteMedia([photo.file, photo.thumbFile]).catch((e) => console.error("Xoá ảnh lỗi:", e.message));
  if (sameId(c.currentId, photo._id)) await patch({ currentId: null, selectedAt: null, ackedAt: null });
  else await patch({});
  await tickNow();
});

export const showNow = (id) => locked(async () => {
  if (!(await ProjectorPhoto.exists({ _id: id }))) fail(404, "Không tìm thấy ảnh.");
  await select(id);
});

// ── Cài đặt ─────────────────────────────────────────────────────────────────────────────
export const updateSettings = (fields) => locked(async () => {
  await patch(fields);
  await tickNow();
  return publicSettings(cache);
});
export const setTexts = (texts) => locked(async () => {
  await load();
  await patch({ texts });
  return cache.texts || {};
});
export const regenerateKey = () => locked(async () => {
  await patch({ displayKey: newDisplayKey() });
  return cache.displayKey;
});
export const setBackground = (buffer) => locked(async () => {
  const c = await load();
  const old = c.bgFile;
  let bgFile = "";
  if (buffer) {
    const image = await normalizeImage(buffer, { edge: 3840, quality: 88, detail: false });
    bgFile = storedName(`bg-${crypto.randomBytes(8).toString("hex")}.jpg`);
    await saveMedia(bgFile, image.data, "image/jpeg");
  }
  await patch({ bgFile, bgVersion: c.bgVersion + 1 });
  if (old) await deleteMedia([old]).catch(() => {});
  return publicSettings(cache);
});
