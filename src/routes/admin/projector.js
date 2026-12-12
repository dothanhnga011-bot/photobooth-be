import { Router } from "express";
import { z } from "zod";
import { admin } from "../../middleware/auth.js";
import { sendMedia } from "../../services/media.js";
import {
  TEXT_KEYS,
  adminOverview,
  backgroundFile,
  getPhoto,
  regenerateKey,
  removePhoto,
  setBackground,
  setTexts,
  showNow,
  updateSettings,
} from "../../services/projector.js";
import { fail, id } from "../validation.js";

// Quản lý màn hình chiếu: chỉ quản trị viên (đăng nhập + vai trò admin được kiểm tra ở máy chủ).
export const projectorAdminRouter = Router();
projectorAdminRouter.use(admin);

projectorAdminRouter.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await adminOverview());
});

const settingsSchema = z.object({
  keepLast: z.boolean(),
  seconds: z.number().int().min(3, "Số giây chiếu tối thiểu là 3.").max(3600, "Số giây chiếu tối đa là 3600."),
  loopOld: z.boolean(),
  fillPortrait: z.boolean(),
  sharpness: z.enum(["off", "medium", "strong"]),
  bgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Màu nền không hợp lệ."),
}).partial().strict();
projectorAdminRouter.put("/settings", async (req, res) => {
  res.json(await updateSettings(settingsSchema.parse(req.body)));
});

const textsSchema = z.object({
  texts: z.object(Object.fromEntries(TEXT_KEYS.map((key) => [key, z.string().max(300, "Mỗi ô tối đa 300 ký tự.")]))).partial().strict(),
});
projectorAdminRouter.put("/texts", async (req, res) => {
  res.json({ texts: await setTexts(textsSchema.parse(req.body).texts) });
});

const MAX_BACKGROUND_BYTES = 12 * 1024 * 1024;
projectorAdminRouter.put("/background", async (req, res) => {
  const d = z.object({ clear: z.literal(true) }).or(z.object({ image: z.string().max(18_000_000) })).parse(req.body);
  if ("clear" in d) return res.json(await setBackground(null));
  const match = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(d.image);
  if (!match) fail(400, "Ảnh nền phải là ảnh PNG, JPG hoặc WebP.");
  const buffer = Buffer.from(match[1], "base64");
  if (buffer.length > MAX_BACKGROUND_BYTES) fail(413, "Ảnh nền quá lớn. Vui lòng chọn ảnh dưới 12 MB.");
  res.json(await setBackground(buffer));
});

projectorAdminRouter.get("/background", async (req, res) => {
  const file = await backgroundFile();
  if (!file) fail(404, "Chưa có ảnh nền.");
  res.set("Cache-Control", "private, max-age=86400");
  await sendMedia(req, res, file, "image/jpeg");
});

projectorAdminRouter.post("/display-link", async (req, res) => {
  res.json({ displayKey: await regenerateKey() });
});

projectorAdminRouter.post("/photos/:id/show", async (req, res) => {
  await showNow(id.parse(req.params.id));
  res.json({ ok: true });
});
projectorAdminRouter.delete("/photos/:id", async (req, res) => {
  await removePhoto(id.parse(req.params.id));
  res.json({ ok: true });
});
projectorAdminRouter.get("/photos/:id/image", async (req, res) => {
  const photo = await getPhoto(id.parse(req.params.id));
  const thumb = req.query.size === "thumb";
  const file = photo && (thumb ? photo.thumbFile || photo.file : photo.file);
  if (!file) fail(404, "Không tìm thấy ảnh.");
  res.set("Cache-Control", "private, max-age=86400, immutable");
  if (req.query.download === "1")
    res.set("Content-Disposition", `attachment; filename="anh-chieu-${photo._id}.jpg"`);
  await sendMedia(req, res, file, "image/jpeg");
});
