export const SUPPORT_IMAGE_LIMIT = 2 * 1024 * 1024;
export const SUPPORT_IMAGE_URL_LIMIT = 'data:image/jpeg;base64,'.length + 4 * Math.ceil(SUPPORT_IMAGE_LIMIT / 3);
export const SUPPORT_MAX_IMAGES = 4;
export const supportImageQuestion = count => count === 1 ? '请帮我看这张截图。' : '请帮我看这几张截图。';

const INPUT_LIMIT = 8 * 1024 * 1024;
const MAX_EDGE = 2400;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export async function prepareSupportImage(file) {
  if (!IMAGE_TYPES.has(file.type)) throw new Error('请选择 PNG、JPG 或 WebP 图片。');
  if (file.size > INPUT_LIMIT) throw new Error('图片超过 8 MB，请裁剪后再添加。');

  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error('无法读取这张图片，请重新截图后再试。');
  }

  const canvas = document.createElement('canvas');
  try {
    const scale = Math.min(1, MAX_EDGE / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) throw new Error('浏览器无法处理截图，请重新打开页面。');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    // 重新编码只保留像素，去掉原文件的元数据。优先用 PNG 保持小字清晰。
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const type of ['image/png', 'image/jpeg']) {
      const dataUrl = canvas.toDataURL(type, 0.9);
      const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
      if (dataUrl.startsWith(`data:${type};base64,`) && encoded.length / 4 * 3 - padding <= SUPPORT_IMAGE_LIMIT) return dataUrl;
    }
    throw new Error('截图处理后仍超过 2 MB，请裁剪报错区域后再添加。');
  } finally {
    image.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}
