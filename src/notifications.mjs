import { redact } from './errors.mjs';
const CHANNELS = ['webhook', 'wechat'];
// 只读取有限长度的回执正文；超过上限、不是 JSON 或读取中断时按空回执处理（状态码已表示成功）。
async function receipt(response, limit = 16384) {
  const object = value => value && typeof value === 'object' ? value : {};
  const reader = response.body?.getReader?.();
  if (!reader) return object(await response.json().catch(() => ({})));
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel().catch(() => {}); return {}; }
      chunks.push(value);
    }
  } catch { return {}; } finally { reader.releaseLock?.(); }
  try { return object(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { return {}; }
}
export class Notifier {
  constructor(store, { fetchImpl = fetch, clock = () => Date.now() } = {}) {
    this.store = store; this.fetch = fetchImpl; this.clock = clock; this.busy = false; this.stopping = false; this.receiptDirty = false;
  }
  async stop() {
    this.stopping = true;
    while (this.busy) await new Promise(resolve => setTimeout(resolve, 25));
  }
  async flush() {
    if (this.busy || this.stopping) return;
    this.busy = true;
    try {
      if (this.receiptDirty) this.saveReceipt();
      for (const n of this.store.data.notifications) {
        if (this.stopping) break;
        if(this.store.tasks().some(t=>t.id===n.taskId && t.config.provider!=='autodl')) continue;
        for (const channel of CHANNELS) {
          if (this.stopping) break;
          const settings = this.store.data.settings || {};
          const previous = n.deliveries?.[channel] || {};
          const attempts = previous.attempts ?? (previous.ok === false ? n.attempts || 0 : 0);
          const now = this.clock();
          if (!settings[`${channel}Enabled`] || previous.ok || previous.pending || attempts >= 5 || (previous.nextAttemptAt || 0) > now) continue;
          const previousLimit = this.store.data.deliveryState;
          let nextLimit = previousLimit;
          if (channel === 'wechat') {
            const recent = (previousLimit?.wechatAttempts || []).filter(at => at > now - 86400000);
            // 比官方限额更保守：请求间隔15秒，滚动24小时最多50次；跨重启保留。
            if ((previousLimit?.wechatNextAt || 0) > now || recent.length >= 50) continue;
            nextLimit = { ...previousLimit, wechatNextAt: now + 15000, wechatAttempts: [...recent, now] };
          }
          const delivery = { ok: false, attempts: attempts + 1, at: now,
            nextAttemptAt: now + Math.min(300000, 15000 * 2 ** attempts), pending: true };
          const previousNotification = { ...n };
          n.deliveries = { ...n.deliveries, [channel]: delivery };
          n.attempts = (n.attempts || 0) + 1;
          n.nextAttemptAt = delivery.nextAttemptAt;
          if (nextLimit !== previousLimit) this.store.data.deliveryState = nextLimit;
          try { this.store.save(); } // 发送前先持久化尝试与限速记录。
          catch (error) {
            for (const key of ['deliveries', 'attempts', 'nextAttemptAt']) {
              if (Object.hasOwn(previousNotification, key)) n[key] = previousNotification[key];
              else delete n[key];
            }
            if (nextLimit !== previousLimit) {
              if (previousLimit === undefined) delete this.store.data.deliveryState;
              else this.store.data.deliveryState = previousLimit;
            }
            throw error;
          }
          try {
            let response;
            if (channel === 'webhook') response = await this.fetch(settings.webhookUrl, {
              method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': n.key,
                ...(settings.webhookToken ? { Authorization: `Bearer ${settings.webhookToken}` } : {}) },
              body: JSON.stringify({ id: n.id, event: n.event, title: 'AutoDL GPU 监测', name: n.name,
                content: n.message, taskId: n.taskId, timestamp: new Date(n.at).toISOString() }),
            });
            else response = await this.fetch('https://www.autodl.com/api/v1/wechat/message/send', {
              method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
              headers: { 'Content-Type': 'application/json', Authorization: settings.wechatToken },
              body: JSON.stringify({ title: 'AutoDL GPU 监测', name: n.name.slice(0,40), content: n.message.slice(0,200) }),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await receipt(response);
            if (body.success === false || (body.code != null && ![0,200,'0','200','Success'].includes(body.code)))
              throw new Error('通知服务返回失败，请检查 Token、绑定与消息配额');
            Object.assign(delivery, { ok: true, at: this.clock(), pending: false });
          } catch (error) {
            // 报错原文可能带出 Token（例如请求头无效时），写入状态前先替换已知的秘密值。
            const secrets = [settings.webhookToken, settings.wechatToken, settings.webhookUrl].filter(value => typeof value === 'string' && value.length >= 6);
            const message = secrets.reduce((text, secret) => text.split(secret).join('[已隐藏]'), String(error.message || error));
            Object.assign(delivery, { ok: false, at: this.clock(), pending: false, error: redact(message) });
          }
          this.receiptDirty = true;
          this.saveReceipt();
        }
      }
    } finally { this.busy = false; }
  }
  saveReceipt() {
    // 重启后仍是 pending 的投递结果未知。当前进程如果拿到回执，只补存回执。
    this.store.save();
    this.receiptDirty = false;
  }
}