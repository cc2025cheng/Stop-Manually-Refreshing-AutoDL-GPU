// 供 test:submit-ui 使用的合成表单。实例列表、提交及库存变化均由本地测试控制。
export const stockChangedMessage = 'GPU库存发生变更，请刷新后重新选择';
export const submitSource = { id: 'syntheticsrc-abc123', region: '西北B区', gpuModel: 'RTX 3090', gpuCount: 1 };
export const submitTarget = { id: 'syntheticnew-abc123', region: '西北B区', gpuModel: 'RTX 4090D', gpuCount: 2, hostNumber: '922机' };
export const submitHostId = 'synthetic-submit-host';
export const nextSubmitHostId = 'synthetic-next-host';
export const submitImage = ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'];

export function submitListHtml({ target = false, running = true, copying = false, copyComplete = false,
  actual = submitTarget, otherModel = '' } = {}) {
  const row = instance => `<tr><td>${instance.region} / ${instance.hostNumber}<br>${instance.id}<br>合成目标实例</td>
    <td>${instance.gpuModel} × ${instance.gpuCount}</td><td>${running ? '运行中' : '开机中'}${copying ? '<br>正在拷贝数据盘' : ''}${copyComplete ? '<br>数据盘复制：已完成' : ''}</td></tr>`;
  return `<!doctype html><meta charset="utf-8"><h2>容器实例</h2><table>
    <thead><tr><th>实例ID /名称</th><th>配置</th><th>状态</th></tr></thead><tbody>
      <tr><td>${submitSource.region} / 923机<br>${submitSource.id}<br>合成源实例</td><td>${submitSource.gpuModel} × ${submitSource.gpuCount}</td><td>已关机</td></tr>
      ${target ? row(actual) : ''}
      ${otherModel ? row({ ...actual, id: 'syntheticwrong-abc123', gpuModel: otherModel }) : ''}
    </tbody></table>`;
}

export function submitFormHtml(mode, scenario, { target = submitTarget, image = submitImage,
  regions = [target.region], alternate = '', driver = '550.54.15', hostId = submitHostId, staleHost = null, initialStock = target.gpuCount,
  zoneMenu = false, idleSort = false } = {}) {
  const musa = target.region === '摩尔线程专区', inStock = !scenario.startsWith('no-stock');
  const stock = inStock ? initialStock : 0;
  const sameModelRemainder = ['before-missing', 'before-submit-missing', 'guard-table-paged', 'guard-table-partial', 'no-stock-no-count', 'no-stock-reset-count'].includes(scenario);
  const otherModel = sameModelRemainder ? target.gpuModel : 'RTX 4090';
  const regionNames = [...new Set(['北京B区', ...regions])];
  const menuPath = image.map((value, index) => (['框架名称', '框架版本', 'Python版本', musa ? 'MUSA版本' : 'CUDA版本'][index]) + ' ' + value);
  return `<!doctype html><meta charset="utf-8"><body>
    <label role="radio"><input type="radio" checked>按量计费</label>
    ${regionNames.map((region, index) => `<label role="radio"><input name="region" type="radio" value="${region}"${index ? '' : ' checked'}>${region}</label>`).join('')}
    <label role="radio"><input name="count" type="radio" value="1" checked>1</label>
    ${target.gpuCount === 1 || scenario === 'no-stock-no-count' ? '' : `<label role="radio"><input name="count" type="radio" value="${target.gpuCount}">${target.gpuCount}</label>`}
    ${zoneMenu ? `<label class="el-checkbox"><input name="model-all" type="checkbox">全部</label>` : `<label class="el-checkbox"><input name="model" type="checkbox" value="RTX 4090" checked>RTX 4090(3/8)</label>
    ${alternate ? `<label class="el-checkbox"><input name="model" type="checkbox" value="${alternate}">${alternate}(0/8)</label>` : ''}`}
    <label class="el-checkbox"><input name="model" type="checkbox" value="${target.gpuModel}">${target.gpuModel}(${stock}/8)</label>
    ${idleSort ? `<style>.sort-caret{display:inline-block;width:10px;height:10px}</style><div class="el-table__header-wrapper"><table><thead><tr>
      <th id="idle-head" class="el-table__cell is-sortable"><div class="cell">空闲GPU<span class="caret-wrapper"><i class="sort-caret ascending"></i><i class="sort-caret descending"></i></span></div></th>
    </tr></thead></table></div>` : ''}
    <table><tbody>
      <tr><td><label role="radio"><input name="host" type="radio" value="synthetic-other-host">synthetic-other-host</label></td>
        <td>923机</td><td>${otherModel}</td><td>${sameModelRemainder ? 0 : 3} / 8</td><td>可扩容：200GB</td><td>驱动：550.54.15<br>CUDA：12.8</td><td>￥1.0/时</td></tr>
      ${staleHost ? `<tr data-stale-host>
        <td><label role="radio"><input name="host" type="radio" value="${submitHostId}">${submitHostId}</label></td>
        <td>${staleHost.hostNumber}</td><td>${staleHost.gpuModel}</td><td>2 / 8</td>
        <td>可扩容：200GB</td><td>驱动：${driver}<br>CUDA：12.8</td><td>￥1.7/时</td>
      </tr>` : ''}
      <tr id="host-row">
        <td><label role="radio"><input name="host" type="radio" value="${hostId}">${hostId}</label></td>
        <td>${target.hostNumber}</td><td>${target.gpuModel}</td><td id="stock">${stock} / 8</td>
        <td>可扩容：200GB</td><td>驱动：${driver}${musa ? '' : '<br>CUDA：12.8'}</td><td>￥1.8/时</td>
      </tr>
    </tbody></table>
    <label class="el-checkbox"><input id="expand" type="checkbox">需要扩容</label>
    <input type="number" id="disk" hidden>
    ${mode === 'create' ? `<label role="radio"><input type="radio" checked>基础镜像</label>
      <div class="el-cascader"><input id="image" readonly></div><div id="menu"></div>` : ''}
    <p>配置费用：￥3.60/时</p><p>日常费用：￥0.10/日</p>
    <button type="button" id="submit">创建并开机</button>
    <script>
    const el = id => document.getElementById(id);
    const scenario = ${JSON.stringify(scenario)};
    const target = ${JSON.stringify(target)};
    function loseStock() { el('stock').textContent = '0 / 8'; }
    function syncStock() {
      const region = document.querySelector('input[name=region]:checked').value;
      if (el('stock')) el('stock').textContent = (region === target.region ? ${stock} : 0) + ' / 8';
    }
    document.querySelectorAll('input[name=region]').forEach(input => input.onchange = syncStock);
    syncStock();
    // 专区型号菜单按 AutoDL 创建页的实际规则（其公开前端组件）：“全部”在列出的型号都勾选时显示勾选，
    // 勾上即全选，取消即清空；切换地区时清空型号选择。专区只有一个型号时“全部”随它联动（Issue #2）。
    const allModels = document.querySelector('input[name=model-all]');
    if (allModels) {
      const modelBoxes = () => [...document.querySelectorAll('input[name=model]')];
      allModels.onchange = () => modelBoxes().forEach(box => { box.checked = allModels.checked; });
      modelBoxes().forEach(box => box.addEventListener('change', () => { allModels.checked = modelBoxes().every(other => other.checked); }));
      document.querySelectorAll('input[name=region]').forEach(input => input.addEventListener('change', () => {
        modelBoxes().forEach(box => { box.checked = false; }); allModels.checked = false;
      }));
    }
    if (scenario === 'no-stock-reset-count') {
      el('stock').textContent = '1 / 8';
      document.querySelector('input[name=count][value="' + target.gpuCount + '"]').onchange = () => {
        document.querySelector('input[name=count][value="1"]').checked = true;
      };
    }
    el('host-row').querySelector('input').onchange = () => {
      if (scenario === 'before') {
        loseStock();
        el('submit').disabled = true;
      }
      if (scenario === 'before-missing') el('host-row').remove();
    };
    el('expand').onchange = () => { el('disk').hidden = !el('expand').checked; };
    // 预热流程用的「空闲GPU」表头：按 Element Plus 的规则排序（点降序箭头设为降序，已是降序时再点取消），记下每次点击，提交时一并报告。
    const idleHead = el('idle-head'), idleSorts = [];
    idleHead?.querySelectorAll('.sort-caret').forEach(caret => caret.onclick = event => {
      event.stopPropagation();
      const given = caret.classList.contains('descending') ? 'descending' : 'ascending', order = idleHead.classList.contains(given) ? '' : given;
      idleHead.classList.remove('ascending', 'descending'); if (order) idleHead.classList.add(order);
      idleSorts.push(given);
    });
    const imagePath = ${JSON.stringify(menuPath)}, imageInput = el('image');
    function addImageChoice(level) {
      const menu = document.createElement('div'), option = document.createElement('button');
      menu.className = 'el-cascader-menu';
      option.className = 'el-cascader-node';
      option.textContent = imagePath[level];
      option.onclick = () => {
        if (level < imagePath.length - 1) {
          if (!option.classList.contains('in-active-path')) {
            option.classList.add('in-active-path'); addImageChoice(level + 1);
          }
        }
        else { imageInput.value = ${JSON.stringify(image.join(' / '))}; el('menu').replaceChildren(); }
      };
      menu.append(option);
      if (${musa} && level === 3) {
        const wrong = document.createElement('button');
        wrong.className = 'el-cascader-node'; wrong.textContent = 'MUSA版本 5.2.0';
        menu.append(wrong);
      }
      el('menu').append(menu);
    }
    if (imageInput) imageInput.onclick = () => addImageChoice(0);
    function showNotice(message, className = 'el-notification right el-notification-fade-leave-active') {
      const notice = document.createElement('div');
      notice.className = className;
      const content = document.createElement('p');
      content.className = 'el-notification__content';
      content.textContent = message;
      notice.append('错误', content); document.body.append(notice);
    }
    el('submit').onclick = async () => {
      el('submit').disabled = true;
      const selected = name => document.querySelector('input[name=' + name + ']:checked')?.value ?? null;
      await window.recordSyntheticSubmit({
        href: location.href, image: imageInput?.value ?? null, region: selected('region'), count: Number(selected('count')),
        models: [...document.querySelectorAll('input[name=model]:checked')].map(input => input.value),
        allModels: document.querySelector('input[name=model-all]')?.checked ?? null,
        host: selected('host'), stock: el('stock')?.textContent.trim(), disk: el('expand').checked ? Number(el('disk').value) : 0,
        sorts: idleHead ? [...idleSorts] : null,
      });
      if (scenario === 'accept' || scenario === 'accept-late') { location.href = '/console/instance/list'; return; }
      if (scenario === 'uncertain-stale-notice') { el('submit').disabled = false; return; }
      loseStock();
      showNotice(${JSON.stringify(stockChangedMessage)});
      if (['uncertain', 'uncertain-late', 'uncertain-wrong-model'].includes(scenario)) showNotice('创建失败：请求超时，结果待确认', 'el-message el-message--error');
      if (scenario === 'uncertain-loading-mask') {
        const mask = document.createElement('p');
        mask.className = 'el-loading-mask'; mask.textContent = '正在加载'; document.body.append(mask);
      }
      if (scenario === 'uncertain-other-notice') showNotice('请查看平台订单详情', 'el-message');
      el('submit').disabled = false;
    };
    </script></body>`;
}
