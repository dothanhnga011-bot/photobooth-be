import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import http from "node:http";
import request from "supertest";
import bcrypt from "bcryptjs";
import sharp from "sharp";
import { app } from "../src/app.js";
import { config } from "../src/config.js";
import { Projector, ProjectorPhoto, User } from "../src/models/index.js";
import { clock, displayConnected, resetProjectorCache, tick, touchDisplay } from "../src/services/projector.js";

let memory, admin, staff;
const password = "TestPassword!123";
const hex = (n) => [...Array(n)].map(() => Math.floor(Math.random() * 16).toString(16)).join("");
const jpeg = (width = 120, height = 80, color = "#d6728a") =>
  sharp({ create: { width, height, channels: 3, background: color } }).jpeg({ quality: 90 }).toBuffer();
const login = async (email) => {
  const agent = request.agent(app);
  await agent.post("/api/auth/login").send({ email, password }).expect(200);
  return agent;
};
let session, now;
const upload = (buffer, opts = {}) =>
  request(app).post("/api/projector/photos")
    .set("Content-Type", opts.type || "image/jpeg")
    .set("X-Projector-Session", opts.session || session)
    .set("X-Upload-Id", opts.uploadId || `up_${hex(12)}`)
    .send(buffer);
const key = async () => (await Projector.findOne({ key: "main" })).displayKey;
const state = async () => (await request(app).get(`/api/projector/display/${await key()}/state`).expect(200)).body;
const ack = async (seq) => request(app).post(`/api/projector/display/${await key()}/ack`).send({ seq }).expect(200);
const wait = (ms) => { now += ms; };
const setSettings = (body) => admin.put("/api/admin/projector/settings").send(body);

before(async () => {
  config.secret = "test-secret-only-not-used-in-production-123456789";
  memory = await MongoMemoryServer.create();
  await mongoose.connect(memory.getUri());
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
  const hash = await bcrypt.hash(password, 10);
  await User.create([
    { name: "Admin", email: "admin@test.local", password: hash, role: "admin" },
    { name: "Lễ tân", email: "staff@test.local", password: hash, role: "staff", branch: "A" },
  ]);
  admin = await login("admin@test.local");
  staff = await login("staff@test.local");
});
after(async () => {
  resetProjectorCache();
  await mongoose.disconnect();
  await memory?.stop();
});
beforeEach(async () => {
  resetProjectorCache();
  await Promise.all([Projector.deleteMany({}), ProjectorPhoto.deleteMany({})]);
  now = Date.now();
  clock.now = () => now;
  session = hex(24);
  touchDisplay();
  await admin.get("/api/admin/projector").expect(200);
});

test("khách gửi ảnh JPEG, ảnh được xử lý đúng chiều và xếp hàng chờ chiếu", async () => {
  // Ảnh có thẻ xoay EXIF (chiều ngang 120×80 nhưng điện thoại cầm dọc).
  const rotated = await sharp({ create: { width: 120, height: 80, channels: 3, background: "#fff" } })
    .jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const res = await upload(rotated).expect(201);
  const photo = await ProjectorPhoto.findById(res.body.id);
  assert.equal(photo.width, 80, "ảnh phải đứng dọc sau khi xoay theo EXIF");
  assert.equal(photo.height, 120);
  const meta = await sharp((await request(app).get(`/api/projector/display/${await key()}/photo/${res.body.id}`).buffer().expect(200)).body).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.orientation, undefined);
});

test("chỉ thu nhỏ khi cạnh dài quá 3840 px và không phóng to ảnh nhỏ", async () => {
  const big = await sharp({ create: { width: 4200, height: 1000, channels: 3, background: "#123" } }).jpeg().toBuffer();
  const res = await upload(big).expect(201);
  const photo = await ProjectorPhoto.findById(res.body.id);
  assert.equal(photo.width, 3840);
  assert.equal(photo.height, Math.round(1000 * 3840 / 4200));
  const small = await upload(await jpeg(300, 200)).expect(201);
  assert.equal((await ProjectorPhoto.findById(small.body.id)).width, 300);
});

test("nhận PNG và WebP, từ chối tệp không phải ảnh, ảnh không đọc được và ảnh quá lớn", async () => {
  const png = await sharp({ create: { width: 50, height: 50, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
  const webp = await sharp({ create: { width: 50, height: 50, channels: 3, background: "#fa0" } }).webp().toBuffer();
  await upload(png, { type: "image/png" }).expect(201);
  await upload(webp, { type: "image/webp" }).expect(201);
  await upload(Buffer.from("<html>không phải ảnh</html>")).expect(415);
  await upload((await jpeg()).subarray(0, 40)).expect(415);
  await upload(Buffer.alloc(26 * 1024 * 1024, 1)).expect(413);
  await request(app).post("/api/projector/photos").set("Content-Type", "text/plain")
    .set("X-Projector-Session", session).set("X-Upload-Id", "up_12345678").send("x").expect(400);
});

test("gửi lại cùng một ảnh (mất mạng) không tạo ảnh trùng", async () => {
  const buffer = await jpeg();
  const a = await upload(buffer, { uploadId: "retry_0001" }).expect(201);
  const b = await upload(buffer, { uploadId: "retry_0001" }).expect(201);
  assert.equal(a.body.id, b.body.id);
  assert.equal(await ProjectorPhoto.countDocuments(), 1);
});

test("khách thiếu mã phiên bị từ chối, mã phiên khác không thấy ảnh của mình", async () => {
  await request(app).post("/api/projector/photos").set("Content-Type", "image/jpeg").send(await jpeg()).expect(400);
  const a = await upload(await jpeg()).expect(201);
  const mine = await request(app).get(`/api/projector/status?ids=${a.body.id}`).set("X-Projector-Session", session).expect(200);
  assert.equal(mine.body.photos[0].id, a.body.id);
  assert.notEqual(mine.body.photos[0].state, "gone");
  const other = await request(app).get(`/api/projector/status?ids=${a.body.id}`).set("X-Projector-Session", hex(24)).expect(200);
  assert.equal(other.body.photos[0].state, "gone");
  await request(app).get(`/api/projector/status?ids=${a.body.id}`).expect(400);
});

test("màn hình chiếu cần đúng mã link, sai mã không xem được gì", async () => {
  const photo = await upload(await jpeg()).expect(201);
  await request(app).get(`/api/projector/display/${hex(48)}/state`).expect(404);
  await request(app).get(`/api/projector/display/${hex(48)}/photo/${photo.body.id}`).expect(404);
  await request(app).get("/api/projector/display/abc/stream").expect(404);
  const good = await key();
  await request(app).get(`/api/projector/display/${good}/photo/${photo.body.id}`).expect(200);
});

test("khách không vào được trang quản lý, nhân viên không phải admin cũng bị chặn", async () => {
  await request(app).get("/api/admin/projector").expect(401);
  await request(app).put("/api/admin/projector/settings").send({ seconds: 5 }).expect(401);
  await request(app).delete(`/api/admin/projector/photos/${hex(24)}`).expect(401);
  await request(app).get(`/api/admin/projector/photos/${hex(24)}/image`).expect(401);
  await staff.get("/api/admin/projector").expect(403);
  await staff.put("/api/admin/projector/settings").send({ seconds: 5 }).expect(403);
  await staff.post("/api/admin/projector/display-link").expect(403);
  await admin.get("/api/admin/projector").expect(200);
});

test("ảnh mới tự lên màn hình; số giây chỉ tính sau khi màn hình báo đã hiện", async () => {
  const a = (await upload(await jpeg()).expect(201)).body.id;
  let s = await state();
  assert.equal(s.current.id, a);
  const status = async () => (await request(app).get(`/api/projector/status?ids=${a}`).set("X-Projector-Session", session)).body.photos[0].state;
  assert.equal(await status(), "waiting", "ảnh đã chọn nhưng màn hình chưa báo đã hiện");
  await ack(s.current.seq);
  assert.equal(await status(), "showing");
});

test("giữ nguyên ảnh đang chiếu cho tới khi có ảnh mới; nhiều ảnh chờ thì chiếu lần lượt đủ số giây", async () => {
  await setSettings({ seconds: 10, keepLast: true }).expect(200);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await upload(await jpeg(100 + i, 80)).expect(201)).body.id);
  let s = await state();
  assert.equal(s.current.id, ids[0]);
  assert.equal(s.next.id, ids[1]);
  await ack(s.current.seq);
  wait(9_000);
  assert.equal((await state()).current.id, ids[0], "chưa đủ 10 giây");
  wait(1_500);
  s = await state();
  assert.equal(s.current.id, ids[1]);
  await ack(s.current.seq);
  wait(10_500);
  s = await state();
  assert.equal(s.current.id, ids[2]);
  await ack(s.current.seq);
  wait(10 * 60_000);
  s = await state();
  assert.equal(s.current.id, ids[2], "ảnh cuối được giữ lại");
  const late = (await upload(await jpeg()).expect(201)).body.id;
  assert.equal((await state()).current.id, late, "ảnh mới tới thì hiện ngay dù ảnh cũ đã chiếu rất lâu");
  assert.deepEqual((await ProjectorPhoto.find().sort({ _id: 1 })).map((p) => p.status), ["shown", "shown", "shown", "showing"]);
});

test("gửi 3 ảnh liền nhau: cả 3 đều được chiếu lần lượt theo thứ tự gửi, không bỏ sót", async () => {
  await setSettings({ seconds: 3 }).expect(200);
  const sent = await Promise.all([0, 1, 2].map(async (i) => (await upload(await jpeg(100 + i, 100)).expect(201)).body.id));
  const shown = [];
  for (let i = 0; i < 3; i++) {
    const s = await state();
    shown.push(s.current.id);
    await ack(s.current.seq);
    wait(3_100);
  }
  assert.deepEqual([...shown].sort(), [...sent].sort());
  assert.equal(new Set(shown).size, 3);
  const order = (await ProjectorPhoto.find({ _id: { $in: shown } }).sort({ _id: 1 })).map((p) => String(p._id));
  assert.deepEqual(shown, order, "chiếu theo thứ tự đã gửi");
});

test("tắt giữ ảnh: hết giờ thì màn hình trống, hoặc lặp lại ảnh cũ nếu bật", async () => {
  await setSettings({ seconds: 5, keepLast: false, loopOld: false }).expect(200);
  const ids = [];
  for (let i = 0; i < 2; i++) ids.push((await upload(await jpeg(100 + i, 80)).expect(201)).body.id);
  let s = await state();
  await ack(s.current.seq);
  wait(5_100);
  s = await state();
  assert.equal(s.current.id, ids[1]);
  await ack(s.current.seq);
  wait(5_100);
  assert.equal((await state()).current, null, "hết ảnh và không giữ: trống");
  await setSettings({ loopOld: true }).expect(200);
  const again = await state();
  assert.equal(again.current, null);
  const fresh = (await upload(await jpeg(130, 80)).expect(201)).body.id;
  s = await state();
  assert.equal(s.current.id, fresh);
  await ack(s.current.seq);
  wait(5_100);
  s = await state();
  assert.ok(ids.includes(s.current.id), "không có ảnh mới: quay lại chiếu ảnh cũ");
});

test("không có màn hình nào mở thì hàng chờ đứng yên, ảnh không bị tính là đã chiếu", async () => {
  resetProjectorCache();
  await Projector.deleteMany({});
  now += 60_000;
  const a = (await upload(await jpeg()).expect(201)).body.id;
  assert.equal((await ProjectorPhoto.findById(a)).status, "waiting");
  displayConnected(1);
  await tick();
  assert.equal((await ProjectorPhoto.findById(a)).status, "showing");
  displayConnected(-1);
});

test("quản trị: chiếu ngay, tải về, xoá và cài đặt có kiểm tra", async () => {
  const a = (await upload(await jpeg(100, 60)).expect(201)).body.id;
  const b = (await upload(await jpeg(100, 70)).expect(201)).body.id;
  await admin.post(`/api/admin/projector/photos/${b}/show`).expect(200);
  assert.equal((await state()).current.id, b);
  const full = await admin.get(`/api/admin/projector/photos/${a}/image?download=1`).buffer().expect(200);
  assert.match(full.headers["content-disposition"], /attachment/);
  const thumb = await admin.get(`/api/admin/projector/photos/${a}/image?size=thumb`).buffer().expect(200);
  assert.ok(thumb.body.length > 0);
  await setSettings({ seconds: 2 }).expect(400);
  await setSettings({ seconds: 3601 }).expect(400);
  await setSettings({ sharpness: "ultra" }).expect(400);
  await setSettings({ bgColor: "red" }).expect(400);
  await setSettings({ evil: true }).expect(400);
  const saved = (await setSettings({ seconds: 3, sharpness: "strong", bgColor: "#112233", fillPortrait: false }).expect(200)).body;
  assert.equal(saved.seconds, 3);
  assert.equal(saved.fillPortrait, false);
  await admin.delete(`/api/admin/projector/photos/${b}`).expect(200);
  assert.equal(await ProjectorPhoto.findById(b), null);
  const s = await state();
  assert.notEqual(s.current?.id, b);
  await admin.delete(`/api/admin/projector/photos/${b}`).expect(404);
});

test("cài đặt và link màn hình chiếu được lưu bền, khởi động lại vẫn còn", async () => {
  await setSettings({ seconds: 42, keepLast: false, bgColor: "#445566" }).expect(200);
  const before = await key();
  resetProjectorCache();
  const after = (await admin.get("/api/admin/projector").expect(200)).body;
  assert.equal(after.displayKey, before);
  assert.equal(after.settings.seconds, 42);
  assert.equal(after.settings.keepLast, false);
  assert.equal(after.settings.bgColor, "#445566");
  const renewed = (await admin.post("/api/admin/projector/display-link").expect(200)).body.displayKey;
  assert.notEqual(renewed, before);
  await request(app).get(`/api/projector/display/${before}/state`).expect(404);
  await request(app).get(`/api/projector/display/${renewed}/state`).expect(200);
});

test("quá 200 ảnh thì xoá ảnh cũ nhất, giữ ảnh đang chiếu", async () => {
  const buffer = await jpeg(40, 30);
  const first = (await upload(buffer).expect(201)).body.id;
  const docs = Array.from({ length: 200 }, (_, i) => ({
    session: hex(16), uploadId: `bulk_${String(i).padStart(6, "0")}`, file: `projector-x${i}.jpg`, thumbFile: `projector-xt${i}.jpg`,
    width: 10, height: 10, bytes: 1, status: "shown",
  }));
  await ProjectorPhoto.insertMany(docs);
  await upload(buffer).expect(201);
  assert.equal(await ProjectorPhoto.countDocuments(), 200);
  assert.ok(await ProjectorPhoto.findById(first), "ảnh đang chiếu không bị xoá");
});

test("hình nền: tải lên, dùng làm nền, xoá", async () => {
  const bg = `data:image/jpeg;base64,${(await jpeg(200, 100, "#ffc0cb")).toString("base64")}`;
  const set = (await admin.put("/api/admin/projector/background").send({ image: bg }).expect(200)).body;
  assert.equal(set.hasBackground, true);
  const served = await request(app).get(`/api/projector/display/${await key()}/background`).buffer().expect(200);
  assert.equal((await sharp(served.body).metadata()).format, "jpeg");
  await admin.put("/api/admin/projector/background").send({ image: "data:text/html;base64,AAAA" }).expect(400);
  const cleared = (await admin.put("/api/admin/projector/background").send({ clear: true }).expect(200)).body;
  assert.equal(cleared.hasBackground, false);
  await request(app).get(`/api/projector/display/${await key()}/background`).expect(404);
});

test("chữ trang khách: chỉ admin sửa được, khách đọc được, mã lạ bị từ chối", async () => {
  assert.deepEqual((await request(app).get("/api/projector/texts").expect(200)).body.texts, {});
  await staff.put("/api/admin/projector/texts").send({ texts: { title: "x" } }).expect(403);
  await request(app).put("/api/admin/projector/texts").send({ texts: { title: "x" } }).expect(401);
  await admin.put("/api/admin/projector/texts").send({ texts: { title: "Gửi ảnh nhé", choose: "Chọn hình" } }).expect(200);
  await admin.put("/api/admin/projector/texts").send({ texts: { hack: "x" } }).expect(400);
  await admin.put("/api/admin/projector/texts").send({ texts: { title: "a".repeat(301) } }).expect(400);
  resetProjectorCache();
  assert.deepEqual((await request(app).get("/api/projector/texts").expect(200)).body.texts, { title: "Gửi ảnh nhé", choose: "Chọn hình" });
  await admin.put("/api/admin/projector/texts").send({ texts: {} }).expect(200);
  resetProjectorCache();
  assert.deepEqual((await request(app).get("/api/projector/texts").expect(200)).body.texts, {});
});

// Để cuối file: thử sai mã nhiều lần làm đầy hạn mức của IP này trong 15 phút.
test("TV mở lại hay mạng chập chờn nhiều lần không bị khoá; chỉ sai mã mới bị giới hạn", async () => {
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const good = await key();
    // Kết nối trực tiếp (SSE) không bao giờ "xong": trước đây mỗi lần mở lại đều bị đếm như một lần thử sai.
    const openStream = () => new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/api/projector/display/${good}/stream`, (res) => {
        if (res.statusCode !== 200) return reject(new Error(`stream ${res.statusCode}`));
        res.once("data", () => { req.destroy(); resolve(); });
      });
      req.on("error", () => {});
    });
    for (let i = 0; i < 30; i++) await openStream();
    await request(app).get(`/api/projector/display/${good}/state`).expect(200);
    let blocked = 0;
    for (let i = 0; i < 30 && !blocked; i++) {
      const res = await request(app).get(`/api/projector/display/${hex(48)}/state`);
      if (res.status === 429) blocked = i + 1;
      else assert.equal(res.status, 404);
    }
    assert.ok(blocked && blocked <= 26, "sai mã quá 25 lần phải bị chặn");
    // Người ngoài dò mã làm đầy hạn mức của IP chung cũng không làm TV của tiệm đứng hình.
    await request(app).get(`/api/projector/display/${good}/state`).expect(200);
    await openStream();
  } finally {
    server.close();
  }
});
