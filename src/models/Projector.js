import mongoose from "mongoose";

// "Khách gửi ảnh lên màn hình chiếu": MỘT bản ghi duy nhất (key "main") giữ cài đặt và trạng thái đang chiếu.
// Lưu trong MongoDB nên khởi động lại máy chủ không mất: link màn hình chiếu, cài đặt và ảnh đang chiếu vẫn còn.
const projectorSchema = new mongoose.Schema(
  {
    key: { type: String, unique: true, default: "main" },
    // Mã bí mật trong link màn hình chiếu (/chieu/<mã>): xem được ảnh đang chiếu, không vào được trang quản lý.
    displayKey: { type: String, required: true },
    // Cài đặt (Quản lý → Màn hình chiếu).
    keepLast: { type: Boolean, default: true },
    seconds: { type: Number, default: 10, min: 3, max: 3600 },
    loopOld: { type: Boolean, default: false },
    fillPortrait: { type: Boolean, default: true },
    sharpness: { type: String, enum: ["off", "medium", "strong"], default: "medium" },
    bgColor: { type: String, default: "#000000" },
    // Ảnh nền khi không có ảnh (tệp lưu trong kho ảnh); bgVersion đổi mỗi lần thay để trình duyệt tải lại.
    bgFile: { type: String, default: "" },
    bgVersion: { type: Number, default: 0 },
    // Chữ quản trị viên đã sửa trên trang khách ({ mã: chữ }); mã không có ở đây thì trang dùng chữ mặc định.
    texts: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Trạng thái chiếu: ảnh đang trên màn hình, lần chọn thứ mấy (seq), lúc chọn và lúc màn hình xác nhận đã hiện.
    currentId: { type: mongoose.Schema.Types.ObjectId, default: null },
    seq: { type: Number, default: 0 },
    selectedAt: { type: Date, default: null },
    ackedAt: { type: Date, default: null },
    version: { type: Number, default: 1 },
  },
  { timestamps: true },
);

export default mongoose.model("Projector", projectorSchema, "projector");
