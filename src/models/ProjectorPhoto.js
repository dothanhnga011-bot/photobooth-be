import mongoose from "mongoose";

// Một ảnh khách gửi lên màn hình chiếu.
//   waiting: đang xếp hàng · showing: đang được chọn chiếu (màn hình có thể đã hiện hoặc đang tải) · shown: đã chiếu xong.
const projectorPhotoSchema = new mongoose.Schema(
  {
    // Mã phiên ngẫu nhiên do trình duyệt của khách tạo: chỉ phiên này hỏi được trạng thái ảnh của mình.
    session: { type: String, required: true, index: true },
    // Mã lần gửi do trình duyệt tạo: gửi lại sau khi mất mạng không tạo ảnh trùng.
    uploadId: { type: String, required: true },
    file: { type: String, required: true },
    thumbFile: { type: String, default: "" },
    width: Number,
    height: Number,
    bytes: Number,
    status: { type: String, enum: ["waiting", "showing", "shown"], default: "waiting", index: true },
    shownAt: Date,
  },
  { timestamps: true },
);
projectorPhotoSchema.index({ session: 1, uploadId: 1 }, { unique: true });

export default mongoose.model("ProjectorPhoto", projectorPhotoSchema, "projector_photos");
