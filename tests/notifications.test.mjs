import test from 'node:test';
import assert from 'node:assert/strict';
import { Notifier } from '../src/notifications.mjs';
import { Store } from '../src/store.mjs';
import { fixture } from './helpers.mjs';
const success=()=>({ok:true,json:async()=>({code:0})});
const queue=f=>f.store.enqueueNotification(f.task,'completed','【隔离演练】合成完成消息');

test('外部渠道未开启时只保留站内通知，不发送请求',async t=>{
  const f=fixture(t);queue(f);const notifier=new Notifier(f.store,{fetchImpl:async()=>{throw Error('不应联网');},clock:f.clock});await notifier.flush();assert.equal(f.store.data.notifications[0].attempts,0);
});
test('Webhook携带稳定去重标识与合成Bearer凭证，成功后不重复发送',async t=>{
  const f=fixture(t);f.store.data.settings={webhookEnabled:true,webhookUrl:'https://isolated.example.test/notify',webhookToken:'synthetic-only'};queue(f);const sent=[];
  const notifier=new Notifier(f.store,{clock:f.clock,fetchImpl:async(url,options)=>{sent.push({url,options});return success();}});
  await notifier.flush();await notifier.flush();assert.equal(sent.length,1);assert.equal(sent[0].options.headers.Authorization,'Bearer synthetic-only');assert.equal(sent[0].options.headers['Idempotency-Key'],f.store.data.notifications[0].key);assert.match(JSON.parse(sent[0].options.body).content,/隔离演练/);
});
test('失败渠道按各自退避重试5次，成功的另一渠道不会被重发',async t=>{
  const f=fixture(t);f.store.data.settings={webhookEnabled:true,webhookUrl:'https://isolated.example.test/notify',wechatEnabled:true,wechatToken:'synthetic-only'};queue(f);let hooks=0,wechat=0;
  const notifier=new Notifier(f.store,{clock:f.clock,fetchImpl:async(url)=>{if(url.includes('example.test')){hooks++;return {ok:false,status:503};}wechat++;return success();}});
  await notifier.flush();await notifier.flush();assert.equal(hooks,1);assert.equal(wechat,1);
  for(let i=0;i<6;i++){f.advance(301000);await notifier.flush();}
  assert.equal(hooks,5);assert.equal(wechat,1);assert.equal(f.store.data.notifications[0].deliveries.webhook.attempts,5);
});
test('微信使用原始Authorization，15秒节流并在重启后保留限速',async t=>{
  const f=fixture(t);f.store.data.settings={wechatEnabled:true,wechatToken:'synthetic-wechat-only'};queue(f);f.store.enqueueNotification(f.task,'attention','第二条隔离合成消息');let count=0;
  const fetchImpl=async(url,options)=>{count++;assert.equal(options.headers.Authorization,'synthetic-wechat-only');assert.equal(new URL(url).hostname,'www.autodl.com');return success();};
  const notifier=new Notifier(f.store,{clock:f.clock,fetchImpl});await notifier.flush();assert.equal(count,1);
  const afterRestart=new Notifier(new Store(f.dir,{clock:f.clock}),{clock:f.clock,fetchImpl});f.advance(14999);await afterRestart.flush();assert.equal(count,1);f.advance(1);await afterRestart.flush();assert.equal(count,2);
});
test('微信滚动24小时请求上限保留待发，不误报投递成功',async t=>{
  const f=fixture(t);f.store.data.settings={wechatEnabled:true,wechatToken:'synthetic-only'};queue(f);f.store.data.deliveryState={wechatAttempts:Array(50).fill(f.clock()-1000)};let calls=0;
  const notifier=new Notifier(f.store,{clock:f.clock,fetchImpl:async()=>{calls++;return success();}});await notifier.flush();assert.equal(calls,0);assert.equal(f.store.data.notifications[0].deliveries.wechat,undefined);
  f.advance(86400001);await notifier.flush();assert.equal(calls,1);
});
test('业务返回失败不能当发送成功，错误不回显URL或token',async t=>{
  const f=fixture(t);f.store.data.settings={webhookEnabled:true,webhookUrl:'https://isolated.example.test/notify'};queue(f);const notifier=new Notifier(f.store,{clock:f.clock,fetchImpl:async()=>({ok:true,json:async()=>({success:false})})});await notifier.flush();assert.equal(f.store.data.notifications[0].deliveries.webhook.ok,false);
  f.advance(15001);notifier.fetch=async()=>{throw Error('https://isolated.example.test/?token=synthetic token=synthetic-private');};await notifier.flush();assert.equal(f.store.data.notifications[0].deliveries.webhook.error.includes('synthetic'),false);
});
test('Webhook 回执只读取有限长度：超长回执不读进内存，按状态码记为已送达', async t => {
  const f = fixture(t); f.store.data.settings = { webhookEnabled: true, webhookUrl: 'https://isolated.example.test/notify' }; queue(f);
  const notifier = new Notifier(f.store, { clock: f.clock, fetchImpl: async () => new Response('x'.repeat(100000), { status: 200 }) });
  await notifier.flush(); assert.equal(f.store.data.notifications[0].deliveries.webhook.ok, true);
});

test('关闭正在投递的通知渠道后，队列中的下一条保持待发', async t => {
  const f = fixture(t);
  f.store.data.settings = { webhookEnabled: true, webhookUrl: 'https://isolated.example.test/notify' };
  queue(f);
  f.store.enqueueNotification(f.task, 'attention', '第二条合成通知');
  const sent = [];
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  const notifier = new Notifier(f.store, { clock: f.clock, fetchImpl: async (url, { headers }) => {
    sent.push(headers['Idempotency-Key']);
    return response;
  } });
  const flushing = notifier.flush();
  assert.equal(sent.length, 1);
  f.store.data.settings = { ...f.store.data.settings, webhookEnabled: false };
  finish(success());
  await flushing;
  assert.equal(sent.length, 1);
  assert.equal(f.store.data.notifications.find(n => n.key === sent[0]).deliveries.webhook.ok, true);
  assert.equal(f.store.data.notifications.find(n => n.key !== sent[0]).deliveries.webhook, undefined);
});

test('发送前落盘失败不发送，也不占用通知的次数、退避或微信限额', async t => {
  const f = fixture(t); f.store.data.settings = { wechatEnabled: true, wechatToken: 'synthetic-wechat-only', rememberCredentials: false }; queue(f);
  const n = f.store.data.notifications[0], before = structuredClone(n);
  const limit = f.store.data.deliveryState = { wechatAttempts: [f.clock()-60000], wechatNextAt: f.clock()-45000 };
  const save = t.mock.method(f.store,'save',()=>{throw Error('synthetic pre-send storage failure');});
  let sent = 0;
  const notifier = new Notifier(f.store,{clock:f.clock,fetchImpl:async()=>{sent++;return success();}});
  await assert.rejects(notifier.flush(),/pre-send storage failure/);
  assert.deepEqual(n,before); assert.equal(f.store.data.deliveryState,limit); assert.equal(sent,0);
  save.mock.restore();
  await notifier.flush();
  assert.equal(sent,1); assert.equal(n.deliveries.wechat.attempts,1);
  assert.deepEqual(f.store.data.deliveryState.wechatAttempts,[f.clock()-60000,f.clock()]);
});

test('发送成功但保存回执失败时，当前后台只重存回执，重启读到未完成记录也不重发', async t => {
  const f = fixture(t); f.store.data.settings = { wechatEnabled: true, wechatToken: 'synthetic-wechat-only', rememberCredentials: false }; queue(f);
  const n = f.store.data.notifications[0], original = f.store.save.bind(f.store);
  let sent = 0, fail = true;
  const save = t.mock.method(f.store,'save',()=>{
    if (fail && n.deliveries.wechat?.ok) throw Error('synthetic receipt storage failure');
    original();
  });
  const fetchImpl=async()=>{sent++;return success();};
  const notifier = new Notifier(f.store,{clock:f.clock,fetchImpl});
  await assert.rejects(notifier.flush(),/receipt storage failure/);
  assert.equal(sent,1); assert.equal(n.deliveries.wechat.ok,true);
  const restarted = new Store(f.dir,{clock:f.clock});
  assert.equal(restarted.data.notifications[0].deliveries.wechat.pending,true);
  // 模拟重新连接通知凭据；即使退避已过，不确定的旧投递也不自动再发。
  restarted.data.settings = f.store.data.settings;
  f.advance(30001);
  await new Notifier(restarted,{clock:f.clock,fetchImpl}).flush(); assert.equal(sent,1);
  await assert.rejects(notifier.flush(),/receipt storage failure/); assert.equal(sent,1);
  fail = false; await notifier.flush(); save.mock.restore();
  assert.equal(new Store(f.dir,{clock:f.clock}).data.notifications[0].deliveries.wechat.ok,true);
  assert.equal(sent,1);
});
