import { Picker } from "nsh";
import { Camera } from "nsh-extra";

export async function isCameraAvailable(): Promise<boolean> {
  try {
    return await Camera.available();
  } catch {
    return false;
  }
}

/**
 * 调用移动端系统相机拍摄二维码图片，返回编码后的 PNG/JPEG 字节。
 * 用户取消返回 null；桌面/测试环境不可用时抛出明确错误。
 */
export async function captureQrImageBytes(): Promise<Uint8Array | null> {
  const available = await isCameraAvailable();
  if (!available) {
    throw new Error("当前平台不支持原生相机拍照，请从相册选择二维码截图或直接粘贴配对链接");
  }
  const photo = await Camera.takePhoto({ maxDimension: 1600, quality: 0.9 });
  if (!photo) {
    return null;
  }
  const buf = await photo.file.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * 打开系统图片选择器选取包含配对二维码的截图，返回图片字节。
 */
export async function pickQrImageBytes(): Promise<Uint8Array | null> {
  const picked = await Picker.pickImages({
    multiple: false,
    limit: 1,
    maxDimension: 1600,
    format: "compatible",
  });
  if (!picked || picked.length === 0) {
    return null;
  }
  const buf = await picked[0].file.arrayBuffer();
  return new Uint8Array(buf);
}
