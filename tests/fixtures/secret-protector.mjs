import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

// 只用于隔离测试。便于在各系统验证保存和还原，不依赖任何用户凭据。
export function testSecretProtector() {
  const key = randomBytes(32);
  let writes = 0;
  return {
    available: true,
    method: 'isolated AES test',
    get writes() { return writes; },
    protect(plain) {
      writes++;
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return { data: data.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
    },
    unprotect(sealed) {
      const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
      cipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
      return Buffer.concat([cipher.update(Buffer.from(sealed.data, 'base64')), cipher.final()]).toString('utf8');
    },
  };
}
