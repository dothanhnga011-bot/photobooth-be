import express, { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { z } from "zod";
import { sensitive } from "../middleware/rate-limits.js";
import { sendMedia } from "../services/media.js";
import {
  MAX_UPLOAD_BYTES,
  ack,
  addPhoto,
  backgroundFile,
  displayConnected,
  displayKeyMatches,
  displayState,
  getPhoto,
  guestStatus,
  guestTexts,
  projectorEvents,
} from "../services/projector.js";
import { fail, id } from "./validation.js";

// Khách gửi ảnh (không đăng nhập) + màn hình chiếu (vào bằng link bí mật). Khách chỉ gửi ảnh và xem trạng thái
// ảnh CỦA MÌNH (mã phiên ngẫu nhiên trong trình duyệt); không xem được ảnh người khác, không xoá, không vào trang quản lý.
export const projectorRouter = Router();
const noStore = (res) => res.set("Cache-Control", "no-store");

const SESSION = /^[a-f0-9]{16,64}$/;
const UPLOAD_ID = /^[A-Za-z0-9_-]{8,64}$/;
const limitMessage = { message: "Bạn gửi ảnh quá nhiều lần. Vui lòng thử lại sau ít phút." };
const byIp = rateLimit({ windowMs: 10 * 60_000, limit: 80, standardHeaders: "draft-8", legacyHeaders: false, message: limitMessage,
  keyGenerator: (req) => ipKeyGenerator(req.ip) });
const bySession = rateLimit({ windowMs: 10 * 60_000, limit: 24, standardHeaders: "draft-8", legacyHeaders: false, message: limitMessage,
  keyGenerator: (req) => `projector:${req.get("X-Projector-Session") || ipKeyGenerator(req.ip)}`,
  // Gửi lại cùng một ảnh (mất mạng) không tính thêm.
  skip: (req) => !UPLOAD_ID.test(req.get("X-Upload-Id") || "") });

const rawImage = express.raw({
  type: ["image/jpeg", "image/png", "image/webp", "application/octet-stream"],
  limit: MAX_UPLOAD_BYTES,
  inflate: false,
});

// Khách gửi một ảnh (trình duyệt đã chuyển sang JPEG đúng chiều, tối đa 3840 px). Máy chủ kiểm tra lại: phải là ảnh thật.
projectorRouter.post("/photos", byIp, bySession, rawImage, async (req, res) => {
  const session = req.get("X-Projector-Session") || "";
  const uploadId = req.get("X-Upload-Id") || "";
  if (!SESSION.test(session) || !UPLOAD_ID.test(uploadId)) fail(400, "Thiếu mã phiên gửi ảnh. Vui lòng tải lại trang.");
  if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, "Ảnh không có dữ liệu.");
  const photo = await addPhoto({ session, uploadId, buffer: req.body });
  noStore(res);
  res.status(201).json({ id: String(photo._id), state: "waiting" });
});

// Chữ trên trang khách (phần quản trị viên đã sửa).
projectorRouter.get("/texts", async (req, res) => {
  noStore(res);
  res.json({ texts: await guestTexts() });
});

// Trạng thái các ảnh của phiên này: waiting (đang chờ chiếu) → showing (đang được chiếu) → shown (đã chiếu xong).
projectorRouter.get("/status", async (req, res) => {
  const session = req.get("X-Projector-Session") || "";
  if (!SESSION.test(session)) fail(400, "Thiếu mã phiên gửi ảnh.");
  const ids = z.array(id).max(8).parse(String(req.query.ids || "").split(",").filter(Boolean));
  noStore(res);
  res.json({ photos: ids.length ? await guestStatus(session, ids) : [] });
});

// ── Màn hình chiếu: vào bằng link bí mật, chỉ đọc ảnh đang chiếu ──────────────────────────
// Sai mã: 404 và đếm vào giới hạn thử sai (25 lần / 15 phút / IP), không cho dò mã.
// Đúng mã thì không đếm: kết nối trực tiếp (SSE) không bao giờ "xong" nên bộ đếm không tự trừ lại, TV mở lại hay
// mạng chập chờn vài chục lần sẽ bị khoá 15 phút; người ngoài dò mã trên cùng IP cũng không làm TV đứng hình.
const display = Router({ mergeParams: true });
const rightKey = (req) => displayKeyMatches(req.params.key);
projectorRouter.use("/display/:key", sensitive({ skip: rightKey }), display);
display.use(async (req, res, next) => {
  try {
    if (!(await displayKeyMatches(req.params.key))) return res.status(404).json({ message: "Không tìm thấy." });
    noStore(res);
    next();
  } catch (error) {
    next(error);
  }
});

display.get("/state", async (req, res) => res.json(await displayState()));

display.post("/ack", async (req, res) => {
  const { seq } = z.object({ seq: z.number().int().nonnegative() }).parse(req.body);
  res.json({ ok: await ack(seq) });
});

// Ảnh không đổi theo mã nên trình duyệt giữ lại, không tải lại khi ảnh quay vòng.
async function sendImage(req, res, file) {
  if (!file) return res.status(404).json({ message: "Không tìm thấy." });
  res.set("Cache-Control", "private, max-age=86400, immutable");
  res.set("X-Content-Type-Options", "nosniff");
  return sendMedia(req, res, file, "image/jpeg");
}
display.get("/photo/:photo", async (req, res) => {
  const photo = await getPhoto(id.parse(req.params.photo));
  await sendImage(req, res, photo?.file);
});
display.get("/background", async (req, res) => {
  await sendImage(req, res, await backgroundFile());
});

// Cập nhật tức thời: máy chủ báo "có thay đổi" (SSE), màn hình hỏi lại trạng thái.
display.get("/stream", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  res.write("retry: 3000\n\n");
  displayConnected(1);
  const send = (version) => res.write(`event: state\ndata: ${JSON.stringify({ version })}\n\n`);
  send(0);
  projectorEvents.on("change", send);
  const ping = setInterval(() => { res.write(": ping\n\n"); displayConnected(0); }, 20_000);
  req.on("close", () => {
    clearInterval(ping);
    projectorEvents.off("change", send);
    displayConnected(-1);
  });
});
