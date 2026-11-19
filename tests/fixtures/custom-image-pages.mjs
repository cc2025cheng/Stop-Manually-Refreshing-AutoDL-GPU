// 仅供隔离页面回归：按 2026-11-19 读取的 AutoDL 公开前端（Element Plus 2.0.10）仿写的最小合成页面，
// 只保留适配器依赖的结构（单选按钮的值、我的镜像下拉、社区镜像搜索框与版本弹层、带分页的“我的镜像”表格）。
// 不是 AutoDL 页面副本，所有名称、UUID 与版本都是合成数据。
const CREATE_CSS = '.hidden{display:none!important}.el-radio-button{display:inline-block;position:relative;margin:2px;padding:6px 12px;border:1px solid #ccc;cursor:pointer}'
  + '.el-radio-button.is-active{background:#3760f4;color:#fff}.el-radio-button__original-radio{opacity:0;outline:none;position:absolute;z-index:-1}'
  + '.image-tag{display:inline-block;margin-left:4px;font-size:10px}.el-select-dropdown__item{padding:4px 8px;cursor:pointer;list-style:none}.is-disabled{color:#aaa}'
  + '.my-image-select,.cg-image-version-popper{position:absolute;z-index:3000;width:420px;background:#fff;border:1px solid #999}'
  + '.el-overlay{position:fixed;inset:0;z-index:2000;background:rgba(0,0,0,.3)}.el-dialog{margin:30px auto;width:640px;padding:12px;background:#fff}'
  + '.cg-image-item{margin:4px;padding:6px;border:1px solid #ddd;cursor:pointer}.image-version-item{padding:6px;border-bottom:1px solid #eee;cursor:pointer}'
  + '.el-message{position:fixed;top:8px;left:30%;z-index:4000;padding:8px;background:#fdf6ec}';
const radio = (name, value, label, checked, tag = '') => '<label class="el-radio-button' + (checked ? ' is-active' : '') + '" role="radio" aria-checked="' + checked + '">'
  + '<input class="el-radio-button__original-radio" type="radio" name="' + name + '" value="' + value + '"' + (checked ? ' checked' : '') + '>'
  + '<span class="el-radio-button__inner">' + label + ' ' + (tag ? '<div class="image-tag">' + tag + '</div>' : '') + '</span></label>';
const CREATE_BODY = '<form class="el-form card image" onsubmit="return false"><div class="el-radio-group" role="radiogroup">'
  + radio('src', 'basicImage', '基础镜像', true) + radio('src', 'CodeWithGPU', '社区镜像', false, 'hot') + radio('src', 'customImage', '我的镜像', false) + '</div>'
  + '<div id="basic"><div class="el-cascader"><input readonly placeholder="请选择框架名称/框架版本/Python版本/CUDA版本"></div></div>'
  + '<div id="custom" class="hidden"><div class="el-select custom-image"><div class="select-trigger"><div class="el-input"><input class="el-input__inner" readonly placeholder="请选择镜像名称" disabled></div></div></div></div>'
  + '<div id="community" class="hidden"><div class="cg-image"><div class="cg-image-operate"><button type="button" class="el-button el-button--text"><span>搜索镜像</span></button></div>'
  + '<div class="error hidden">该镜像不可用，请重新选择</div></div></div><div class="el-form-item__error hidden">请选择镜像</div></form>'
  + '<div class="el-select__popper el-popper my-image-select custom-image-select" style="display:none"><div class="el-select-dropdown"><ul class="el-select-dropdown__list"></ul></div></div>'
  + '<div class="el-overlay" style="display:none"><div class="el-dialog cg-image-dialog" role="dialog"><div class="cg-image-dialog-content"><div class="cg-image-search">'
  + radio('mode', 'image', '镜像名称', true) + radio('mode', 'app', '应用名称/ID', false) + '<div class="el-input"><input class="el-input__inner" placeholder="试试搜索Github项目名称"></div></div>'
  + '<div class="cg-more-image cg-image-block"><span class="title">热门镜像</span><div class="box"><div class="cg-image-list"></div></div></div></div></div></div>'
  + '<div class="el-popper cg-image-version-popper" style="display:none"><div class="image-version-title">选择镜像版本</div><div class="image-version-list"></div></div>';
// 页面内脚本：以字符串方式注入合成页面，独立运行，不引用外部变量。
function createPageScript(config) {
  const $ = selector => document.querySelector(selector), state = { selected: '', query: '', results: null, openItem: null };
  const popper = $('.my-image-select'), overlay = $('.el-overlay'), versions = $('.cg-image-version-popper'), privateInput = $('#custom input'), search = $('.cg-image-search input.el-input__inner');
  const mark = (group, value) => document.querySelectorAll(group + ' input[type="radio"]').forEach(input => {
    const on = input.value === value, label = input.closest('label'); input.checked = on; label.classList.toggle('is-active', on); label.setAttribute('aria-checked', String(on)); });
  function renderSelected() {
    const operate = $('.cg-image-operate'); operate.querySelector('.selected-image, .no-image-select')?.remove();
    const span = document.createElement('span'); span.className = state.selected ? 'selected-image' : 'no-image-select'; span.textContent = state.selected || '暂未选择任何镜像';
    operate.prepend(span); operate.querySelector('button span').textContent = state.selected ? '重新选择' : '搜索镜像';
  }
  function setSource(value) {
    mark('form .el-radio-group', value);
    for (const [id, source] of [['basic', 'basicImage'], ['custom', 'customImage'], ['community', 'CodeWithGPU']]) $('#' + id).classList.toggle('hidden', value !== source);
    // AutoDL 切换来源时清空已选镜像（handleChangeActive）。
    privateInput.value = ''; state.selected = ''; popper.style.display = 'none'; renderSelected();
    if (value === 'customImage') { privateInput.disabled = true; setTimeout(() => { privateInput.disabled = !config.privateImages.length;
      if (config.history?.private) privateInput.value = config.history.private; }, config.listDelay); }
    if (value === 'CodeWithGPU') { if (config.history?.community) { state.selected = config.history.community; renderSelected(); } else openDialog(); }
  }
  document.querySelectorAll('form .el-radio-group input').forEach(input => input.addEventListener('change', () => setSource(input.value)));
  privateInput.addEventListener('click', () => {
    if (privateInput.disabled) return;
    if (popper.style.display !== 'none') { popper.style.display = 'none'; return; }
    popper.querySelector('ul').replaceChildren(...config.privateImages.map(image => {
      const li = document.createElement('li'); li.className = 'el-select-dropdown__item' + (image.disabled ? ' is-disabled' : '');
      if (image.plain) li.textContent = image.name;
      else { li.innerHTML = '<div class="my-image-item"><span></span><span class="region">北京区使用该镜像创建实例更快</span></div>'; li.querySelector('span').textContent = image.name; }
      li.addEventListener('click', () => { if (image.disabled) return; privateInput.value = image.name; popper.style.display = 'none'; });
      return li;
    }));
    const box = privateInput.getBoundingClientRect(); popper.style.left = Math.round(box.left + scrollX) + 'px'; popper.style.top = Math.round(box.bottom + scrollY + 4) + 'px'; popper.style.display = 'block';
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') popper.style.display = 'none'; });
  function openDialog() { overlay.style.display = 'block'; search.value = ''; $('.cg-more-image .title').textContent = '热门镜像'; renderItems(config.hot || []); versions.style.display = 'none'; }
  function closeDialog() { overlay.style.display = 'none'; versions.style.display = 'none'; search.value = ''; $('.cg-image-list').replaceChildren(); }
  $('.cg-image-operate button').addEventListener('click', openDialog);
  document.querySelectorAll('.cg-image-search input[type="radio"]').forEach(input => input.addEventListener('change', () => mark('.cg-image-search', input.value)));
  let timer = null;
  search.addEventListener('input', () => {
    clearTimeout(timer); const query = search.value;
    $('.cg-more-image .title').textContent = query ? '搜索结果' : '热门镜像';
    // 结果在防抖和模拟请求之后才返回；返回前仍显示上一次的列表。
    timer = setTimeout(() => renderItems(query ? config.community.filter(image => image.name.toLowerCase().includes(query.toLowerCase())) : (config.hot || [])), config.searchDelay);
  });
  function renderItems(list) {
    $('.cg-image-list').replaceChildren(...list.map(image => {
      const item = document.createElement('div'); item.className = 'cg-image-item';
      item.innerHTML = '<div class="imagename"><span class="image-name"></span><span class="image-desc">合成描述</span></div>';
      item.querySelector('.image-name').textContent = image.name;
      item.addEventListener('click', () => openVersions(image, item));
      return item;
    }));
  }
  function openVersions(image, item) {
    if (versions.style.display !== 'none' && state.openItem === image.name) { versions.style.display = 'none'; return; }
    state.openItem = image.name;
    versions.querySelector('.image-version-list').replaceChildren(...image.versions.map(version => {
      const node = document.createElement('div'); node.className = 'image-version-item';
      node.innerHTML = '<div class="info"><div class="version"><span class="ver"></span><span class="describe">合成版本</span></div></div>'
        + '<div class="version-config"><div><div></div><div></div><div>镜像大小：8.00GB</div></div><div class="create-at">2026-10-01</div></div>';
      node.querySelector('.ver').textContent = 'v' + version.version;
      const rows = node.querySelectorAll('.version-config > div > div');
      rows[0].textContent = '框架：' + (version.framework || 'PyTorch:2.1.0'); rows[1].textContent = (version.chip || 'CUDA') + '版本：' + (version.cuda || '-');
      node.addEventListener('click', () => {
        versions.style.display = 'none'; state.versionClicks = (state.versionClicks || 0) + 1;
        // 平台核对版本可用后关闭搜索框并显示“名称:v版本”；不可用时提示并保持搜索框打开。
        setTimeout(() => {
          if (version.unavailable) { const message = document.createElement('div'); message.className = 'el-message el-message--warning';
            message.innerHTML = '<p class="el-message__content">该镜像版本暂不可用，请重新选择</p>'; document.body.append(message); return; }
          state.selected = image.name + ':v' + version.version; renderSelected(); closeDialog();
        }, config.confirmDelay);
      });
      return node;
    }));
    const box = item.getBoundingClientRect(); versions.style.left = Math.round(box.left + scrollX) + 'px'; versions.style.top = Math.round(box.bottom + scrollY + 4) + 'px'; versions.style.display = 'block';
  }
  renderSelected();
  window.__fixture = { setSource, state, openDialog };
}
export const DEFAULT_CREATE_CONFIG = Object.freeze({ listDelay: 120, searchDelay: 200, confirmDelay: 150, history: null, communityTag: 'hot',
  privateImages: [{ name: '合成训练环境' }, { name: '合成推理环境' }, { name: '保存中镜像', disabled: true }],
  hot: [{ name: 'synthetic/hot-demo', versions: [{ version: '1.0', cuda: '12.1' }] }],
  community: [{ name: 'synthetic/yolo-demo', versions: [{ version: '1.2', cuda: '12.1' }, { version: '1.3' }, { version: '2.0', cuda: '12.4', unavailable: true }] },
    { name: 'synthetic/yolo-demo-extra', versions: [{ version: '1.2', cuda: '11.8' }] }, { name: 'synthetic/ascend-demo', versions: [{ version: '1.0', cuda: '8.0', chip: 'CANN' }] }] });
export function createImagePage(config = DEFAULT_CREATE_CONFIG) {
  const body = config.communityTag === 'hot' ? CREATE_BODY : CREATE_BODY.replace('<div class="image-tag">hot</div>', '<div class="image-tag">' + config.communityTag + '</div>');
  return '<!doctype html><meta charset="utf-8"><title>合成新建页</title><style>' + CREATE_CSS + '</style><body>' + body
    + '<script>(' + createPageScript.toString() + ')(' + JSON.stringify(config) + ');</script></body>';
}
const CONSOLE_HEADERS = ['镜像UUID', '镜像名称', '大小', '状态', '共享信息', '来源', '缓存地区', '原基础镜像信息', '创建时间', '操作'];
function consolePageScript(config) {
  const tbody = document.querySelector('tbody'), pager = document.querySelector('.el-pager'), next = document.querySelector('.btn-next'), empty = document.querySelector('.el-table__empty-text');
  let page = 1;
  const pages = Math.max(1, Math.ceil(config.rows.length / config.pageSize));
  function cell(text, lines) { const td = document.createElement('td'); if (lines) for (const line of text.split('\n')) { const div = document.createElement('div'); div.textContent = line; td.append(div); } else td.textContent = text; return td; }
  function render() {
    const rows = config.rows.slice((page - 1) * config.pageSize, page * config.pageSize);
    tbody.replaceChildren(...rows.map(row => { const tr = document.createElement('tr');
      tr.append(cell(row.id), cell(row.name), cell('12.30GB'), cell(row.status || '就绪'), cell(row.share || '私有镜像'), cell('AutoDL'), cell('北京区'),
        cell(row.base || 'PyTorch 2.1.0\nPython 3.10\nCUDA 12.1', true), cell('2026-11-01 10:00:00'), cell('编辑 共享')); return tr; }));
    empty.style.display = rows.length ? 'none' : 'block';
    pager.replaceChildren(...Array.from({ length: pages }, (_, i) => { const li = document.createElement('li'); li.className = 'number' + (i + 1 === page ? ' active' : ''); li.textContent = String(i + 1); return li; }));
    next.disabled = page >= pages;
  }
  // 翻页先改页码、稍后再换列表内容，与平台“地址参数变化后异步取数”的顺序一致。
  next.addEventListener('click', () => { if (page >= pages) return; page++; pager.querySelectorAll('li').forEach((li, i) => li.classList.toggle('active', i + 1 === page)); setTimeout(render, config.pageDelay); });
  render();
}
export const DEFAULT_CONSOLE_CONFIG = Object.freeze({ pageSize: 2, pageDelay: 150, total: null, pager: true, rows: [
  { id: 'image-synthetic01', name: '合成训练环境' },
  { id: 'image-synthetic02', name: '合成推理环境', base: 'TensorFlow 2.9.0\nPython 3.8\nCUDA 11.2' },
  { id: 'image-synthetic03', name: '保存中镜像', status: '保存中 40%' },
] });
export function consoleImagePage(config = DEFAULT_CONSOLE_CONFIG) {
  const total = config.total ?? config.rows.length;
  return '<!doctype html><meta charset="utf-8"><title>合成我的镜像</title><body><h2>我的镜像</h2><div class="el-table"><table><thead><tr>'
    + CONSOLE_HEADERS.map(label => '<th>' + label + '</th>').join('') + '</tr></thead><tbody></tbody></table><div class="el-table__empty-text">暂无数据</div></div>'
    + (config.pager ? '<div class="pagination"><div class="el-pagination"><span class="el-pagination__total">共 ' + total + ' 条</span><button type="button" class="btn-prev">‹</button><ul class="el-pager"></ul><button type="button" class="btn-next">›</button></div></div>'
      : '<ul class="el-pager" hidden></ul><button class="btn-next" hidden></button>')
    + '<script>(' + consolePageScript.toString() + ')(' + JSON.stringify(config) + ');</script></body>';
}
