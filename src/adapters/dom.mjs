import { REGIONS } from '../config.mjs';
import { gpuKey } from '../matching.mjs';
const number = value => value == null ? null : Number(value);
// 保留完整型号及显存/接口后缀，不把 A100 80GB、4090D 等降级为基础型号。
const knownGpuLine = /^(?:(?:NVIDIA|Tesla|GeForce|Quadro)\s+)*(?:(?:RTX|GTX)\s*(?:PRO\s*)?[A-Z]?\d{3,5}|TITAN(?:\s+[XVZ])?|vGPU(?:\s*[-_]?\s*\d+)?|[ABHVLTP]\d{1,4}|(?:摩尔线程\s*)?MTT\s*[A-Z]\d{2,4})[A-Z0-9 .+()（）/_-]*$/i;
const modelKeys = expected => new Set((Array.isArray(expected) ? expected : expected ? [expected] : []).map(gpuKey));
function uniqueModel(models) {
  const unique = new Map(models.map(model => [gpuKey(model), model]));
  return unique.size === 1 ? [...unique.values()][0] : '';
}
export const isGpuModelLabel = text => knownGpuLine.test(text);
export function parseGpuStockLabel(text) {
  // 只剥离末尾完整库存 (空闲/总数)，型号本身的 (48GB) 等括号必须保留。
  const match = String(text || '').trim().match(/^(.+?)\s*[(（]\s*(\d+)\s*\/\s*(\d+)\s*[)）]\s*$/);
  return match ? { gpuModel: match[1].trim(), available: Number(match[2]), total: Number(match[3]) } : null;
}
export function parseHostRow(raw, region, expectedModel = '') {
  const cells = raw.cells || [], text = cells.join('\n');
  // 第一列单选框的文字就是主机 ID（如 b7329f1e0a）。以 a、b 加数字开头的 ID 会被误认作“B7329…”这类型号，
  // 使整行出现两个型号而读不出型号；约 8% 的主机因此从未被选中。主机 ID 不能当作型号证据。
  const lines = cells.filter(cell => !/(?:^|\n)\s*CPU[：:]/i.test(cell))
    .flatMap(cell => cell.split(/\r?\n/).map(line => line.trim()).filter(Boolean)).filter(line => !raw.id || gpuKey(line) !== gpuKey(raw.id));
  // 自定义型号也必须在页面上有整行精确证据；绝不回填用户要求的型号。
  const expected = modelKeys(expectedModel);
  const gpuModel = uniqueModel(lines.filter(line => knownGpuLine.test(line) || expected.has(gpuKey(line))));
  const available = text.match(/(?:^|\n)\s*(\d+)\s*\/\s*(\d+)\s*(?:\n|$)/);
  // 可扩容容量：支持“1,024GB”“1.5TB”等写法；读不出时为 null（只在需要扩容时才因此排除主机）。
  const disk = text.match(/可扩容[：:]\s*(\d[\d,]*(?:\.\d+)?)\s*(GB|TB)/i);
  const driver = text.match(/驱动[：:]\s*([^\s]+)/);
  const cuda = text.match(/CUDA[：:]\s*(\d+(?:\.\d+)?)/i);
  const priceCell = cells.find(c => /[￥¥]\s*\d+(?:\.\d+)?\s*\/?\s*时/.test(c));
  const price = priceCell?.match(/[￥¥]\s*(\d+(?:\.\d+)?)/);
  // 主机号：优先取整格就是“…机”的单元格；地区与主机号写在同一格时取格内的“…机”。
  const numberCell = cells.find(c => /^\S+机$/.test(c.trim()))?.trim() || cells.map(c => c.match(/(?:^|\s)([\dA-Z]+机)(?=\s|$)/)?.[1]).find(Boolean) || '';
  return { id: raw.id, number: numberCell, region,
    gpuModel, available: available ? Number(available[1]) : null,
    total: available ? Number(available[2]) : null, expandableGB: disk ? Number(disk[1].replace(/,/g, '')) * (/^TB$/i.test(disk[2]) ? 1024 : 1) : null,
    driver: driver?.[1] || '', maxCuda: cuda?.[1] || '', price: price ? number(price[1]) : null,
    disabled: raw.disabled === true };
}
// 只接收明确写了按小时计价的金额，以及地区菜单里确切存在的型号。
export function parseListedUnitPrice({ cells = [], priceText = '' }, models) {
  const lines = cells.filter(cell => !/(?:^|\n)\s*CPU[：:]/i.test(cell))
    .flatMap(cell => cell.split(/\r?\n/).map(line => line.trim()).filter(Boolean));
  const gpuModel = uniqueModel(lines.filter(line => models.has(gpuKey(line))));
  // priceText comes from the 单卡 column with struck-out prices removed. An explicitly labelled 原价 is ignored too.
  const prices = new Set([...priceText.matchAll(/(原价\s*[：:]?\s*)?[￥¥]\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:[/／]\s*卡\s*)?(?:[/／]\s*)?(?:小时|时)(?![间长段])/g)]
    .filter(match => !match[1]).map(match => Number(match[2].replace(/,/g, ''))));
  return { gpuModel, price: prices.size === 1 ? prices.values().next().value : null };
}
const INSTANCE_ID = '[a-z0-9]{8,24}-[a-z0-9]{6,24}';
const EXACT_ID = new RegExp('^' + INSTANCE_ID + '$', 'i');
const LABELLED_ID = new RegExp('^实例\\s*ID\\s*[:：]?\\s*(' + INSTANCE_ID + ')$', 'i');
const INSTANCE_INFO = /^(?:实例|容器|实例信息|容器实例|实例\s*ID|ID)$/i;
const CUSTOM_COLUMN = /备注|名称|操作|标签|别名|描述/;
// AutoDL 实例列表（2026-11-19 公开前端）把“实例ID /名称”放在同一列，依次是：“地区 / 主机”、可能的下架提示、实例 ID、用户填写的名称（或“设置名称”按钮）。
// 名称排在 ID 之后，所以只取这一格里第一条形如实例 ID 的行；名称和提示不当作 ID、地区、状态或型号。
const COMBINED_IDENTITY = /^实例ID[/／]名称$/i;
// 合并列首行是“地区 / 主机”（地区不限于本项目支持的选项）；ID 之前可能还有下架提示（“租期截止 即将释放”“3日后下架”）。
const LOCATION_LINE = /^[\p{L}\p{N}]{1,16}区(?:\s*[/／·]\s*[\p{L}\p{N}_-]{1,24})?$/u;
const DEADLINE_LINE = /^(?:租期截止\s*即将释放|.{1,20}后下架)$/;
// 克隆后复制数据盘时，“状态”列显示“正在拷贝数据盘”。
const COPYING_LINE = /^(?:正在(?:拷贝|复制)数据盘|数据盘(?:拷贝|复制)中)$/;
const REGION_DETAILS = new RegExp('^(' + REGIONS.join('|') + ')(?:\\s*[/／·]?\\s*([\\dA-Z]+机))?(?:\\s+(' + INSTANCE_ID + '))?$', 'i');
const HOST_NUMBER = /^[\dA-Z]+机$/i;
const GPU_DETAILS = /^(?:GPU\s*[:：]\s*)?(.+?)\s*[×xX*]\s*(\d+)\s*卡?$/;
const STATUS_LINE = /^(?:状态\s*[:：]\s*)?(已关机|关机中|运行中|已开机|开机中|无卡模式|无卡开机|数据盘|克隆中|创建中|创建失败|开机失败|克隆失败)(?=$|[\s（(，、]|复制|拷贝)/;
const DISK_COLUMN = /^数据盘(?:状态|复制状态|复制进度|拷贝状态|拷贝进度)?$/;
const INLINE_DISK_STATUS = /^数据盘\s*(?:复制|拷贝)\s*[:：]?\s*(.*)$/;
function field(cells, header, read) {
  return cells.filter(cell => header.test(cell.header)).flatMap(cell => cell.text.split(/\r?\n/).map(line => read(line.trim())).filter(Boolean));
}
const only = list => new Set(list).size === 1 ? list[0] : null;
const cellLines = cell => String(cell.text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
export function parseInstanceRow({ cells = [] } = {}, expectedModel = '') {
  // 列标题由表格结构取得。用户可编辑列的文字不能充当状态、地区、配置或实例 ID。
  const safe = cells.filter(cell => !CUSTOM_COLUMN.test(cell.header));
  const identities = field(safe, /^(?:实例\s*ID|ID)$/i, line => LABELLED_ID.exec(line)?.[1] || (EXACT_ID.test(line) ? line : null));
  const structured = field(safe, INSTANCE_INFO, line => LABELLED_ID.exec(line)?.[1] || REGION_DETAILS.exec(line)?.[3]);
  const plain = field(safe, INSTANCE_INFO, line => EXACT_ID.test(line) ? line : null);
  const combined = cells.filter(cell => COMBINED_IDENTITY.test(String(cell.header ?? '').replace(/\s+/g, '')));
  // 合并列：跳过首行“地区 / 主机”和下架提示后，下一行必须正好是实例 ID；否则不认（名称在 ID 之后，不能顶替 ID）。
  const combinedIds = combined.map(cell => cellLines(cell).filter((line, index) => !(index === 0 && LOCATION_LINE.test(line)) && !DEADLINE_LINE.test(line))[0])
    .filter(line => EXACT_ID.test(line || ''));
  const formal = [...identities, ...structured, ...combinedIds];
  const id = only(formal.length ? formal : plain);
  if (!id) return null;
  const locations = field(safe, /^(?:实例|容器|实例信息|容器实例|地区|地域|机房|区域|主机|主机信息)$/,
    line => REGION_DETAILS.exec(line) || (HOST_NUMBER.test(line) ? [line, null, line] : null))
    // 合并列只看第一行的“地区 / 主机”。
    .concat(combined.flatMap(cell => { const match = REGION_DETAILS.exec(cellLines(cell)[0] || ''); return match ? [match] : []; }));
  const gpuEvidence = new Map(), expected = modelKeys(expectedModel);
  for (const line of field(safe, /^(?:实例|实例信息|配置|实例配置|GPU(?:\s*配置|\s*型号)?|规格|规格详情|资源配置|硬件配置)$/i, value => value)) {
    const gpu = GPU_DETAILS.exec(line);
    if (gpu && (expected.has(gpuKey(gpu[1])) || knownGpuLine.test(gpu[1])))
      gpuEvidence.set(gpuKey(gpu[1]) + ':' + gpu[2], { model: gpu[1].trim(), count: Number(gpu[2]) });
  }
  const gpu = gpuEvidence.size === 1 ? gpuEvidence.values().next().value : null;
  const stateLines = field(safe, /^(?:状态|实例状态|运行状态|进度|数据盘(?:状态|复制状态|复制进度)?|实例状态\/进度)$/,
    line => STATUS_LINE.test(line) ? line.replace(/^状态\s*[:：]\s*/, '') : null);
  const state = stateLines.join('\n');
  const runStates = stateLines.map(line => STATUS_LINE.exec(line)?.[1]).filter(value => /^(?:已关机|关机中|运行中|已开机|开机中|无卡模式|无卡开机)$/.test(value));
  const diskStatuses = [
    ...stateLines.map(line => INLINE_DISK_STATUS.exec(line)?.[1]).filter(Boolean),
    ...field(safe, DISK_COLUMN, line => INLINE_DISK_STATUS.exec(line)?.[1] ?? line),
  ];
  const copyingNow = field(safe, /^(?:状态|实例状态|运行状态|进度|实例状态\/进度)$/, line => COPYING_LINE.test(line) ? line : null).length > 0;
  const copying = copyingNow || diskStatuses.some(line => /^(?:复制中|拷贝中|中|进行中|进度|完成度|未完成)/.test(line)
    || [...line.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)].some(match => Number(match[1]) !== 100));
  const failed = /(?:创建失败|开机失败|克隆失败)/.test(state);
  const copyFailed = diskStatuses.some(line => /^(?:已)?失败(?:$|[\s（(：:，。])/.test(line));
  const copyComplete = !copying && !copyFailed && diskStatuses.some(line => /^(?:已)?(?:成功|完成)[。！!]?$/.test(line));
  const release = field(safe, /^(?:状态|实例状态|到期时间|释放时间|释放时间\/停机时间|剩余时间|自动释放)$/, line => line.match(/(\d+)\s*天.*后释放/)?.[1]);
  return { id, region: only(locations.map(m => m[1]).filter(Boolean)) || '', gpuModel: gpu?.model || '',
    gpuCount: gpu?.count ?? null, hostNumber: only(locations.map(m => m[2]).filter(Boolean)) || '',
    stopped: runStates.length > 0 && runStates.every(value => value === '已关机') && !failed && !/创建中|克隆中/.test(state),
    running: runStates.length > 0 && runStates.every(value => /^(?:运行中|已开机)$/.test(value)) && !/(?:无卡模式|无卡开机|关机中|开机中)/.test(state),
    copyFailed, copyComplete, failed,
    progress: copying ? '数据盘复制中' : /克隆中|创建中/.test(state) ? '系统盘克隆/创建中' : '',
    releaseDays: release.length ? Number(release[0]) : null };
}
export function parseQuoteText(text) {
  const hour = text.match(/配置费用\s*[：:]\s*[￥¥]\s*([\d.]+)\s*\/\s*时/);
  const daily = text.match(/日常费用\s*[：:]\s*[￥¥]\s*([\d.]+)\s*\/\s*日/);
  return { hourly: hour ? Number(hour[1]) : null, storageDaily: daily ? Number(daily[1]) : null };
}
