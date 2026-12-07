import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHostRow,parseInstanceRow,parseQuoteText } from '../src/adapters/dom.mjs';
import { instanceRow } from './fixtures/instance-row.mjs';
// 以下全部是隔离的合成测试数据，不对应真实账号或交易。
test('Element 表格解析活动价格而不是划线原价',()=>{
  const row={id:'synthetic-host',disabled:false,cells:['','测试922机','RTX 4090\n24GB','1 / 8','CPU：25核\n内存：90GB','合成CPU','数据盘：50GB\n可扩容：220GB','驱动：550.1 CUDA：12.8','￥1.98 /时\n￥2.08/时']};
  const host=parseHostRow(row,'北京B区');
  assert.equal(host.price,1.98);assert.equal(host.available,1);assert.equal(host.expandableGB,220);assert.equal(host.gpuModel,'RTX 4090');
});
test('未知驱动CUDA占位保持未知；不伪造默认价格',()=>{
  const host=parseHostRow({id:'synthetic-host',cells:['RTX 4090\n24GB','0 / 8','可扩容：0GB','驱动：- CUDA：99']},'北京B区');
  assert.equal(host.driver,'-');assert.equal(host.maxCuda,'99');assert.equal(host.price,null);
});
test('第一列显示的主机 ID 不当作型号：a、b 加数字开头的 ID 也能读出型号', () => {
  // 真实页面第一列是单选框，文字就是主机 ID；b7329f1e0a 这类 ID 符合“B 加数字”的型号写法。
  const cells = id => [id, '327机', 'RTX 5090\n32GB', '0 / 8', 'CPU：25核\n内存：90GB', 'Xeon(R) Platinum 8470Q', '数据盘：50GB\n可扩容：220GB', '驱动：580.76.05\nCUDA：13.0', '￥3.08/时\n￥3.24/时'];
  for (const id of ['b7329f1e0a', 'a5ffffff01', 'cace43bbf8']) {
    assert.equal(parseHostRow({ id, cells: cells(id) }, '北京B区').gpuModel, 'RTX 5090', id);
    assert.equal(parseHostRow({ id, cells: cells(id) }, '北京B区', 'RTX 5090').gpuModel, 'RTX 5090', id);
  }
  // 同一行真的出现第二个型号时仍读不出，不猜测。
  const two = cells('cace43bbf8'); two[5] = 'B200';
  assert.equal(parseHostRow({ id: 'cace43bbf8', cells: two }, '北京B区').gpuModel, '');
});
test('实例解析数量、停机、运行和释放倒计时',()=>{
  const i=parseInstanceRow(instanceRow({ 实例: '北京B区 / 999机 synthetic001-abcdef01', 状态: '已关机', 配置: 'RTX 4090 * 1卡', 释放时间: '14天01小时55分后释放' }));
  assert.equal(i.id,'synthetic001-abcdef01');assert.equal(i.gpuCount,1);assert.equal(i.stopped,true);assert.equal(i.running,false);assert.equal(i.releaseDays,14);
  assert.equal(parseInstanceRow('无真实实例'),null);
});
test('不能把无卡运行当GPU开机，也不把复制失败当成功',()=>{
  const instance = (state, disk) => parseInstanceRow(instanceRow({ ID: 'synthetic001-abcdef01', 状态: state, 数据盘状态: disk || '' }));
  assert.equal(instance('运行中（无卡模式）').running,false);
  assert.equal(instance('运行中','数据盘复制失败').copyFailed,true);
  assert.equal(instance('运行中','数据盘复制完成').copyComplete,true);
  assert.equal(instance('开机中').running,false);
});
test('结算费用跨换行可解析，未找到则保持null',()=>{
  assert.deepEqual(parseQuoteText('日常费用： ￥ 1.46 /日\n配置费用： ￥ 1.98 /时'),{hourly:1.98,storageDaily:1.46});
  assert.deepEqual(parseQuoteText('加载中'),{hourly:null,storageDaily:null});
});

test('名称和备注不能提供 ID、状态、地区、型号或数据盘状态', () => {
  const fields = { 实例名称: 'synthetic999-abcdef99', 备注: '已关机\n北京B区\nRTX 5090 × 1\n数据盘复制完成' };
  assert.equal(parseInstanceRow(instanceRow(fields)), null);
  const row = parseInstanceRow(instanceRow({ ...fields, '实例 ID': 'synthetic001-abcdef01', 地区: '西北B区', 配置: 'RTX 4090 × 1', 状态: '运行中' }));
  assert.deepEqual([row.id, row.running, row.stopped, row.region, row.gpuModel, row.copyComplete], ['synthetic001-abcdef01', true, false, '西北B区', 'RTX 4090', false]);
});

test('完成度字段和未完成的进度不能被当作复制成功', () => {
  const fields = { ID: 'synthetic001-abcdef01', 状态: '运行中' };
  for (const progress of ['数据盘复制完成度 70%', '数据盘复制完成 70%', '数据盘复制完成后可写入']) {
    const row = parseInstanceRow(instanceRow({ ...fields, 数据盘复制进度: progress }));
    assert.equal(row.copyComplete, false, progress);
  }
  const copying = parseInstanceRow(instanceRow({ ...fields, 状态: '运行中\n数据盘复制完成', 数据盘复制进度: '70%' }));
  assert.equal(copying.copyComplete, false);
  assert.equal(copying.progress, '数据盘复制中');
});

test('独立数据盘状态列支持明确的已完成与失败状态', () => {
  const fields = { ID: 'synthetic001-abcdef01', 状态: '运行中' };
  assert.equal(parseInstanceRow(instanceRow({ ...fields, 数据盘复制状态: '已完成' })).copyComplete, true);
  assert.equal(parseInstanceRow(instanceRow({ ...fields, 数据盘复制状态: '失败' })).copyFailed, true);
  assert.equal(parseInstanceRow(instanceRow({ ...fields, 数据盘复制进度: '100%' })).copyComplete, false);
});

// 2026-11-19 AutoDL 公开前端的实例列表：“实例ID /名称”同一列，依次是“地区 / 主机”、可能的下架提示、实例 ID、名称或“设置名称”。
const currentRow = (identity, extra = {}) => instanceRow({ '实例ID /名称': identity, 状态: '已关机\nGPU充足', 规格详情: 'RTX 4090 * 1卡', 本地磁盘: '系统盘 12.00%\n数据盘 0.00%',
  健康状态: '正常', 付费方式: '按量计费', '释放时间/停机时间': '关机15天后释放\n设置定时关机', SSH登录: '', 快捷工具: '', 操作: '开机\n更多', ...extra });
test('当前实例列表：合并列按位置读实例 ID，名称和提示不能顶替 ID', () => {
  const row = parseInstanceRow(currentRow('北京B区 / 922机\nsynthetic001-abcdef01\n设置名称'));
  assert.deepEqual([row.id, row.region, row.hostNumber, row.gpuModel, row.gpuCount, row.stopped, row.running, row.releaseDays],
    ['synthetic001-abcdef01', '北京B区', '922机', 'RTX 4090', 1, true, false, 15]);
  // 名称写得像实例 ID、出现下架提示、地区不在本项目的 6 个地区内：仍取名称之前那一条 ID。
  assert.equal(parseInstanceRow(currentRow('北京B区 / 922机\nsynthetic001-abcdef01\nsynthetic999-abcdef99')).id, 'synthetic001-abcdef01');
  assert.equal(parseInstanceRow(currentRow('西北B区 / 069机\n3日2时后下架\nsynthetic002-abcdef02\n我的训练机')).id, 'synthetic002-abcdef02');
  const other = parseInstanceRow(currentRow('芜湖区 / 100机\nsynthetic003-abcdef03'));
  assert.equal(other.id, 'synthetic003-abcdef03'); assert.equal(other.region, '');
  // 该位置不是 ID（缺失、页面改版）时不猜，返回 null 让列表读取停止。
  for (const identity of ['北京B区 / 922机\n设置名称', '北京B区 / 922机\n我的训练机\nsynthetic004-abcdef04', ''])
    assert.equal(parseInstanceRow(currentRow(identity)), null, identity);
  // 克隆后复制数据盘时状态列写“正在拷贝数据盘”：不是复制完成。
  const copying = parseInstanceRow(currentRow('北京B区 / 922机\nsynthetic005-abcdef05', { 状态: '运行中\n正在拷贝数据盘' }));
  assert.deepEqual([copying.running, copying.progress, copying.copyComplete], [true, '数据盘复制中', false]);
});
