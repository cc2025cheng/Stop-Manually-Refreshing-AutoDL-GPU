// 供 test:submit-ui 使用的合成表单。实例列表、提交及库存变化均由本地测试控制。
export const stockChangedMessage = 'GPU库存发生变更，请刷新后重新选择';
export const submitSource = { id: 'syntheticsrc-abc123', region: '西北B区', gpuModel: 'RTX 3090', gpuCount: 1 };
export const submitTarget = { id: 'syntheticnew-abc123', region: '西北B区', gpuModel: 'RTX 4090D', gpuCount: 2, hostNumber: '922机' };
export const submitHostId = 'synthetic-submit-host';
export const submitImage = ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'];

export function submitListHtml({ target = false, copying = false, copyComplete = false } = {}) {
  return `<!doctype html><meta charset="utf-8"><h2>容器实例</h2><table>
    <thead><tr><th>实例ID /名称</th><th>配置</th><th>状态</th></tr></thead><tbody>
      <tr><td>${submitSource.region} / 923机<br>${submitSource.id}<br>合成源实例</td><td>${submitSource.gpuModel} × ${submitSource.gpuCount}</td><td>已关机</td></tr>
      ${target ? `<tr><td>${submitTarget.region} / ${submitTarget.hostNumber}<br>${submitTarget.id}<br>合成目标实例</td><td>${submitTarget.gpuModel} × ${submitTarget.gpuCount}</td>
        <td>运行中${copying ? '<br>正在拷贝数据盘' : ''}${copyComplete ? '<br>数据盘复制：已完成' : ''}</td></tr>` : ''}
    </tbody></table>`;
}

export function submitFormHtml(mode, scenario) {
  return `<!doctype html><meta charset="utf-8"><body>
    <label role="radio"><input type="radio" checked>按量计费</label>
    <label role="radio"><input name="region" type="radio" value="北京B区" checked>北京B区</label>
    <label role="radio"><input name="region" type="radio" value="${submitTarget.region}">${submitTarget.region}</label>
    <label role="radio"><input name="count" type="radio" value="1" checked>1</label>
    <label role="radio"><input name="count" type="radio" value="${submitTarget.gpuCount}">${submitTarget.gpuCount}</label>
    <label class="el-checkbox"><input name="model" type="checkbox" value="RTX 4090" checked>RTX 4090(3/8)</label>
    <label class="el-checkbox"><input name="model" type="checkbox" value="${submitTarget.gpuModel}">${submitTarget.gpuModel}(${scenario === 'no-stock' ? '0' : '2'}/8)</label>
    <table><tbody>
      <tr><td><label role="radio"><input name="host" type="radio" value="synthetic-other-host">synthetic-other-host</label></td>
        <td>923机</td><td>RTX 4090</td><td>3 / 8</td><td>可扩容：200GB</td><td>驱动：550.54.15<br>CUDA：12.8</td><td>￥1.0/时</td></tr>
      <tr id="host-row">
        <td><label role="radio"><input name="host" type="radio" value="${submitHostId}">${submitHostId}</label></td>
        <td>${submitTarget.hostNumber}</td><td>${submitTarget.gpuModel}</td><td id="stock">${scenario === 'no-stock' ? '0' : '2'} / 8</td>
        <td>可扩容：200GB</td><td>驱动：550.54.15<br>CUDA：12.8</td><td>￥1.8/时</td>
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
    function loseStock() { el('stock').textContent = '0 / 8'; }
    el('host-row').querySelector('input').onchange = () => {
      if (scenario === 'before') {
        loseStock();
        el('submit').disabled = true;
      }
      if (scenario === 'before-missing') el('host-row').remove();
    };
    el('expand').onchange = () => { el('disk').hidden = !el('expand').checked; };
    const imagePath = ${JSON.stringify(submitImage)}, imageInput = el('image');
    function addImageChoice(level) {
      const menu = document.createElement('div'), option = document.createElement('button');
      menu.className = 'el-cascader-menu';
      option.className = 'el-cascader-node';
      option.textContent = imagePath[level];
      option.onclick = () => {
        if (level < imagePath.length - 1) addImageChoice(level + 1);
        else { imageInput.value = imagePath.join(' / '); el('menu').replaceChildren(); }
      };
      menu.append(option); el('menu').append(menu);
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
        host: selected('host'), disk: el('expand').checked ? Number(el('disk').value) : 0,
      });
      if (scenario === 'accept' || scenario === 'accept-late') { location.href = '/console/instance/list'; return; }
      loseStock();
      showNotice(${JSON.stringify(stockChangedMessage)});
      if (scenario.startsWith('uncertain')) showNotice('创建失败：请求超时，结果待确认', 'el-message el-message--error');
      el('submit').disabled = false;
    };
    </script></body>`;
}
