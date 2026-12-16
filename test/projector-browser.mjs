// Kiểm tra "Khách gửi ảnh lên màn hình chiếu" trên trình duyệt thật (bản build photobooth-fe/dist):
// điện thoại chọn ảnh (kể cả ảnh bị xoay EXIF) → gửi → màn hình chiếu vẽ đúng ảnh, đúng khung hình, theo thứ tự.
// Chạy: (cd ../photobooth-fe && npm run build) && node test/projector-browser.mjs
import "./environment.js";
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import bcrypt from "bcryptjs";
import sharp from "sharp";
import { config, root } from "../src/config.js";
import { Projector, ProjectorPhoto, User } from "../src/models/index.js";
import { app } from "../src/app.js";

const PORT = 8083;
const origin = `http://localhost:${PORT}`;
const memory = await MongoMemoryServer.create();
await mongoose.connect(memory.getUri());
await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
config.secret = "browser-test-secret-not-for-production-123456789";
config.origin = origin;
config.frontendDist = path.resolve(root, "../photobooth-fe/dist");
await User.create({ name: "Admin", email: "admin@test.local", password: await bcrypt.hash("TestPassword!123", 10), role: "admin" });
const server = app.listen(PORT);
const folder = await fs.mkdtemp(path.join(tmpdir(), "projector-e2e-"));

// Ảnh thử: mỗi ảnh một màu chủ đạo riêng để nhận ra trên màn hình.
const half = (width, height, left, right) =>
  sharp({ create: { width, height, channels: 3, background: right } })
    .composite([{ input: { create: { width: Math.floor(width / 2), height, channels: 3, background: left } }, left: 0, top: 0 }]);
// A: ảnh nằm ngang 600×400 nhưng gắn thẻ xoay EXIF 6 → điện thoại hiển thị thành ảnh dọc 400×600 (nửa trái đỏ, nửa phải xanh).
const a = path.join(folder, "A-xoay.jpg");
await half(600, 400, "#ff0000", "#0000ff").jpeg({ quality: 95 }).withMetadata({ orientation: 6 }).toFile(a);
// B: ảnh ngang 1200×600 (xanh lá).
const b = path.join(folder, "B-ngang.png");
await sharp({ create: { width: 1200, height: 600, channels: 3, background: "#00c000" } }).png().toFile(b);
// C: ảnh vuông 800×800 (vàng) dạng WebP.
const c = path.join(folder, "C-vuong.webp");
await sharp({ create: { width: 800, height: 800, channels: 3, background: "#ffd000" } }).webp().toFile(c);
const d = path.join(folder, "D.jpg");
await sharp({ create: { width: 300, height: 300, channels: 3, background: "#808080" } }).jpeg().toFile(d);
const e = path.join(folder, "E.jpg");
await sharp({ create: { width: 300, height: 300, channels: 3, background: "#404040" } }).jpeg().toFile(e);

let browser;
const launch = async () => {
  for (const channel of ["msedge", "chrome", undefined]) {
    try { return await chromium.launch({ headless: true, ...(channel && { channel }) }); } catch { /* thử trình duyệt kế tiếp */ }
  }
  throw new Error("Không mở được trình duyệt (cần Edge, Chrome hoặc Chromium của Playwright).");
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, message, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await check(); if (last) return last; } catch (error) { last = error; }
    await wait(150);
  }
  throw new Error(`Quá thời gian chờ: ${message}${last instanceof Error ? ` (${last.message})` : ""}`);
}

try {
  browser = await launch();
  // ── Quản trị: đăng nhập, mở trang Màn hình chiếu ─────────────────────────────────────
  const adminContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const admin = await adminContext.newPage();
  const errors = [];
  admin.on("pageerror", (error) => errors.push(error.message));
  const loginResponse = await adminContext.request.post(`${origin}/api/auth/login`, { data: { email: "admin@test.local", password: "TestPassword!123" } });
  assert.equal(loginResponse.status(), 200);
  await admin.goto(`${origin}/admin`);
  await admin.getByRole("button", { name: /Màn hình chiếu/ }).first().click();
  await admin.getByRole("heading", { name: "Mã QR cho khách" }).waitFor();
  await admin.getByRole("heading", { name: "Cài đặt" }).waitFor();
  const guestUrl = `${origin}/gui-anh`;
  assert.ok(await admin.getByText(guestUrl, { exact: true }).isVisible(), "link khách cố định");
  const key = (await Projector.findOne({ key: "main" })).displayKey;
  const displayUrl = `${origin}/chieu/${key}`;
  assert.equal(await admin.getByLabel(/Link riêng để mở trên TV/).inputValue(), displayUrl);
  // Cài đặt có tác dụng ngay và được lưu: số giây = 3, bật "Giữ nguyên".
  const seconds = admin.locator('input[type="number"]');
  await seconds.fill("3");
  await seconds.blur();
  await until(async () => (await Projector.findOne({ key: "main" })).seconds === 3, "lưu số giây");
  await admin.getByText("Độ nét", { exact: true }).waitFor();
  await admin.locator(".pa-segment label", { hasText: "Mạnh" }).click();
  await until(async () => (await Projector.findOne({ key: "main" })).sharpness === "strong", "lưu độ nét");
  // Hỏi lại trước khi xóa (kiểm tra ở bước sau khi đã có ảnh).

  // ── Màn hình chiếu: 1280×720, Retina ×2 ───────────────────────────────────────────────
  const tv = await (await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 })).newPage();
  tv.on("pageerror", (error) => errors.push(`tv: ${error.message}`));
  if (process.env.DEBUG_TV) { tv.on("console", (m) => console.log("tv console:", m.text())); tv.on("requestfailed", (r) => console.log("tv failed:", r.url(), r.failure()?.errorText)); tv.on("response", (r) => r.url().includes("/projector/") && console.log("tv:", r.status(), r.url().replace(key, "KEY"))); }
  await tv.goto(displayUrl);
  await tv.locator(".pj-root").waitFor();
  assert.equal((await tv.locator("body").innerText()).trim(), "", "màn hình chiếu không có chữ");
  assert.equal(await tv.locator("button, a, input, img, svg").count(), 0, "không có nút / logo / ảnh trang trí");
  assert.equal(await tv.evaluate(() => getComputedStyle(document.querySelector(".pj-root")).cursor), "none", "ẩn con trỏ chuột khi để yên");
  await tv.mouse.move(100, 100);
  await tv.mouse.move(200, 200);
  assert.equal(await tv.evaluate(() => getComputedStyle(document.querySelector(".pj-root")).cursor), "auto", "rê chuột thì hiện con trỏ");
  const canvasInfo = () => tv.evaluate(() => {
    const live = [...document.querySelectorAll("canvas")].filter((el) => Number(getComputedStyle(el).opacity) > 0.99)
      .sort((x, y) => Number(y.style.zIndex) - Number(x.style.zIndex))[0];
    if (!live) return null;
    const context = live.getContext("2d");
    const px = (x, y) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3);
    return { w: live.width, h: live.height, px: { tl: px(4, 4), left: px(8, live.height / 2), right: px(live.width - 8, live.height / 2), mid: px(live.width / 2, live.height / 2), top: px(live.width / 2, 6), bottom: px(live.width / 2, live.height - 6) } };
  });
  const close = (actual, expected, tolerance = 40) => actual.every((value, i) => Math.abs(value - expected[i]) <= tolerance);

  // Ghi lại mọi ảnh hiện trên màn hình theo thứ tự (lấy mẫu liên tục 5 lần / giây).
  const seen = new Map(), order = [];
  const label = (info) => !info ? null
    : close(info.px.top, [255, 0, 0], 60) ? "A"
    : close(info.px.mid, [0, 192, 0], 60) ? "B"
    : close(info.px.mid, [255, 208, 0], 60) ? "C"
    : close(info.px.mid, [128, 128, 128], 40) ? "D" : null;
  const sampler = setInterval(async () => {
    try {
      const info = await canvasInfo(), name = label(info);
      if (name && !seen.has(name)) { seen.set(name, info); order.push(name); }
    } catch { /* trang đang đổi */ }
  }, 200);

  // ── Điện thoại của khách ───────────────────────────────────────────────────────────────
  const phone = await (await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
  })).newPage();
  phone.on("pageerror", (error) => errors.push(`phone: ${error.message}`));
  await phone.goto(guestUrl);
  await phone.getByRole("heading", { name: "Gửi ảnh lên màn hình" }).waitFor();
  assert.equal(await phone.getByRole("button", { name: "Chọn ảnh" }).isVisible(), true);
  // Chọn 5 ảnh: chỉ nhận tối đa 4.
  await phone.locator('input[type="file"]').setInputFiles([a, b, c, d, e]);
  await until(async () => (await phone.locator(".pg-thumb img").count()) === 4, "4 ảnh xem trước");
  assert.match(await phone.locator(".pg-note").innerText(), /tối đa 4 ảnh/);
  assert.equal(await phone.getByRole("button", { name: "Chọn thêm ảnh" }).count(), 0, "đủ 4 ảnh thì ẩn nút chọn thêm");
  // Bỏ ảnh thứ 3 và 4 → còn A, B (chiều gửi: A, B).
  await phone.getByRole("button", { name: "Bỏ ảnh này" }).nth(3).click();
  await phone.getByRole("button", { name: "Bỏ ảnh này" }).nth(2).click();
  assert.equal(await phone.locator(".pg-thumb img").count(), 2);
  await phone.getByRole("button", { name: "Chọn thêm ảnh" }).waitFor();
  // Chưa bấm xác nhận thì chưa gửi.
  await wait(500);
  assert.equal(await ProjectorPhoto.countDocuments(), 0, "chưa bấm xác nhận thì chưa gửi");
  // Thêm ảnh vuông C: thứ tự gửi A, B, C.
  await phone.locator('input[type="file"]').setInputFiles([c]);
  await until(async () => (await phone.locator(".pg-thumb img").count()) === 3, "thêm ảnh C");
  // Giả lập mất mạng ở lần gửi đầu: báo lỗi rõ và cho thử lại mà không phải chọn lại ảnh.
  await phone.context().setOffline(true);
  await phone.getByRole("button", { name: "Xác nhận gửi ảnh" }).click();
  await phone.getByRole("alert").waitFor();
  assert.match(await phone.getByRole("alert").innerText(), /Mất kết nối mạng/);
  assert.equal(await phone.locator(".pg-thumb img").count(), 3, "ảnh vẫn còn sau khi lỗi mạng");
  assert.equal(await ProjectorPhoto.countDocuments(), 0);
  await phone.context().setOffline(false);
  await phone.getByRole("button", { name: "Thử lại" }).click();
  await phone.getByRole("heading", { name: /Đang chờ chiếu|Ảnh của bạn đang được chiếu/ }).waitFor({ timeout: 20000 });
  await until(async () => (await ProjectorPhoto.countDocuments()) === 3, "đủ 3 ảnh trên máy chủ");

  // Ảnh A phải đứng dọc 400×600 (đã xoay đúng theo EXIF), B 1200×600 giữ nguyên, C 800×800.
  const stored = await ProjectorPhoto.find().sort({ _id: 1 });
  assert.deepEqual(stored.map((p) => [p.width, p.height]), [[400, 600], [1200, 600], [800, 800]]);

  // ── Màn hình chiếu vẽ đúng, lần lượt theo thứ tự gửi ──────────────────────────────────
  await until(() => seen.has("C"), "cả 3 ảnh đã lên màn hình", 40000);
  assert.deepEqual(order.slice(0, 3), ["A", "B", "C"], "chiếu lần lượt theo thứ tự gửi, không bỏ sót");
  // Ảnh A (dọc, đã xoay đúng theo EXIF: nửa trên đỏ, nửa dưới xanh) phủ kín màn hình 2560×1440, không có viền đen.
  const first = seen.get("A");
  assert.deepEqual([first.w, first.h], [2560, 1440], "vẽ đúng độ phân giải thật (Retina ×2)");
  assert.ok(close(first.px.bottom, [0, 0, 255], 60), "nửa dưới xanh: ảnh đứng đúng chiều");
  assert.ok(first.px.left.some((v) => v > 30) && first.px.right.some((v) => v > 30), "ảnh dọc phủ kín, không viền đen hai bên");
  // Ảnh B (ngang 2:1): cũng phủ kín màn hình, không viền đen.
  const second = seen.get("B");
  assert.ok(!close(second.px.top, [0, 0, 0], 12) && !close(second.px.bottom, [0, 0, 0], 12), "ảnh ngang phủ kín màn hình");
  // Ảnh C (vuông): phóng to kín màn hình.
  const third = seen.get("C");
  assert.ok(third.px.top.some((v) => v > 100) && third.px.left.some((v) => v > 100), "ảnh vuông phủ kín màn hình");
  // Giữ nguyên ảnh cuối: sau 8 giây (hơn 2 lần số giây cài đặt) vẫn là ảnh C.
  await wait(8000);
  assert.ok(close((await canvasInfo()).px.mid, [255, 208, 0], 60), "ảnh cuối được giữ lại");
  // Điện thoại báo ảnh đang được chiếu.
  await phone.getByRole("heading", { name: "Ảnh của bạn đang được chiếu" }).waitFor({ timeout: 10000 });
  await phone.getByRole("button", { name: "Gửi ảnh khác" }).waitFor();
  assert.deepEqual((await ProjectorPhoto.find().sort({ _id: 1 })).map((p) => p.status), ["shown", "shown", "showing"]);

  // Mất mạng ở màn hình chiếu: giữ ảnh đang chiếu, có mạng lại thì tự nhận ảnh mới.
  await tv.context().setOffline(true);
  await wait(5000);
  assert.ok(close((await canvasInfo()).px.mid, [255, 208, 0], 60), "mất mạng vẫn giữ ảnh");
  await tv.context().setOffline(false);
  await phone.getByRole("button", { name: "Gửi ảnh khác" }).click();
  await phone.locator('input[type="file"]').setInputFiles([d]);
  await until(async () => (await phone.locator(".pg-thumb img").count()) === 1, "ảnh D");
  await phone.getByRole("button", { name: "Xác nhận gửi ảnh" }).click();
  await until(() => seen.has("D"), "ảnh mới tự hiện, không cần tải lại trang", 30000);
  clearInterval(sampler);

  // ── Quản trị: danh sách ảnh, hỏi lại trước khi xóa ───────────────────────────────────────
  await admin.reload();
  await admin.getByRole("button", { name: /Màn hình chiếu/ }).first().click();
  await admin.getByText("Ảnh khách đã gửi (4)").waitFor();
  assert.equal(await admin.getByRole("button", { name: /Chiếu ngay/ }).count(), 4);
  let asked = "";
  admin.once("dialog", (dialog) => { asked = dialog.message(); dialog.dismiss(); });
  await admin.getByRole("button", { name: /Xóa/ }).first().click();
  await wait(300);
  assert.match(asked, /Xóa ảnh này/);
  assert.equal(await ProjectorPhoto.countDocuments(), 4, "bấm Hủy thì không xóa");
  admin.once("dialog", (dialog) => dialog.accept());
  await admin.getByRole("button", { name: /Xóa/ }).first().click();
  await until(async () => (await ProjectorPhoto.countDocuments()) === 3, "xóa ảnh sau khi đồng ý");

  // Trang quản lý khi chưa đăng nhập bị chặn.
  const anonymous = await (await browser.newContext()).newPage();
  await anonymous.goto(`${origin}/admin`);
  await anonymous.getByRole("button", { name: /Đăng nhập/ }).first().waitFor();
  assert.equal((await anonymous.context().request.get(`${origin}/api/admin/projector`)).status(), 401);
  assert.equal(errors.length, 0, `lỗi JavaScript trong trang: ${errors.join(" | ")}`);
  console.log("ĐẠT: toàn bộ kiểm tra trên trình duyệt thật.");
} finally {
  await browser?.close().catch(() => {});
  server.close();
  await mongoose.disconnect();
  await memory.stop();
  await fs.rm(folder, { recursive: true, force: true });
}
process.exit(0);
