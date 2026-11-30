import { REGIONS } from '../../src/config.mjs';

// 合成页面保留 Element UI 拆分的表头和表体。地区与当前页先更新，表格延迟更新。
export function unitPricePageHtml({ delayedRegion = '' } = {}) {
  const host = (id, model, price, other = '') => `<tr>
    <td><input type="radio" disabled value="synthetic-price-${id}"></td><td>${model}</td>
    <td>0 / 8</td><td>${other}</td><td class="el-table_1_column_5">${price}</td></tr>`;
  const pages = {
    '北京B区': [
      host('b1', 'RTX 4090', '<s>¥9.99/时</s> <span>¥1.80 / 时</span>', '磁盘 ¥5.80/时') +
        host('b2', 'RTX 4090', '<span>¥99/时</span><span>¥3.99/时</span>'),
      host('b3', 'RTX 4090', '<span class="old-price">￥8.99/时</span> ￥1.60/小时') +
        host('b4', 'RTX 4090D', '￥3.30/时'),
      host('b5', 'RTX 4090', '原价：￥9.99/时 现价：￥2.00/时') +
        host('b6', 'L20', '按天结算', '磁盘 ￥20/时'),
    ],
    '西北B区': [host('n1', 'RTX 4090', '￥2.50/时'), host('n2', 'RTX 4090', '￥2.90/时')],
    '重庆A区': [host('c1', 'RTX 4090', '￥3.20/时')],
    '内蒙B区': [host('m1', 'A100 80GB', '￥4.20/时')],
    '北京A区': [host('a1', 'RTX 3090', '￥1.20/时')],
    '佛山区': [host('f1', 'RTX 4090', '￥3.70/时')],
    'V100专区': [host('v1', 'V100', '￥1.50/时')],
    'A800专区': [host('a8', 'A800 80GB', '￥4.80/时')],
    '摩尔线程专区': [host('mt1', 'MTT S4000', '￥1.35/时')],
  };
  return `<!doctype html><meta charset="utf-8">
    <style>.old-price { text-decoration: line-through; }</style>
    <label role="radio"><input type="radio" checked>按量计费</label>
    ${REGIONS.map((region, i) => `<label role="radio"><input type="radio" name="region" value="${region}"${i === 0 ? ' checked' : ''}>${region}</label>`).join('')}
    <label class="el-checkbox"><input type="checkbox" id="all">全部</label>
    ${['RTX 4090', 'RTX 4090D', 'L20', 'A100 80GB', 'RTX 3090', 'V100', 'A800 80GB', 'MTT S4000'].map(model => `<label class="el-checkbox"><input type="checkbox">${model}(0/8)</label>`).join('')}
    <div class="el-table">
      <div class="el-table__header-wrapper"><table><thead><tr><th>选择</th><th>GPU</th><th>空闲</th><th>额外费用</th><th class="el-table_1_column_5"><div>价格（单卡）</div></th></tr></thead></table></div>
      <div class="el-table__body-wrapper"><table><tbody></tbody></table></div>
    </div>
    <div class="el-pagination"><button class="btn-prev">上一页</button><span class="el-pager"></span><button class="btn-next">下一页</button></div>
    <button onclick="fetch('/fixture/danger?act=unit-price-submit')">创建并开机</button>
    <script>
      const pages = ${JSON.stringify(pages)};
      const delayedRegion = ${JSON.stringify(delayedRegion)};
      const tbody = document.querySelector('tbody');
      const pager = document.querySelector('.el-pager');
      const prev = document.querySelector('.btn-prev');
      const next = document.querySelector('.btn-next');
      let region = '北京B区', current = 2, pending, lateRows;
      function renderPager() {
        pager.replaceChildren(...pages[region].map((_, i) => {
          const button = document.createElement('button');
          button.textContent = i + 1;
          button.className = i + 1 === current ? 'number active' : 'number';
          button.onclick = () => navigate(i + 1, 'number');
          return button;
        }));
        prev.disabled = current === 1;
        next.disabled = current === pages[region].length;
      }
      function navigate(page, action) {
        current = page;
        console.log('unit-price-fixture:' + action + ':' + region + ':' + page);
        renderPager();
        clearTimeout(pending);
        const rows = pages[region][current - 1];
        if (region === delayedRegion) {
          lateRows = rows;
          return;
        }
        // 已超时的上一个地区先返回，目标地区的表格稍后刷新。
        if (lateRows) {
          tbody.innerHTML = lateRows;
          lateRows = null;
        }
        pending = setTimeout(() => { tbody.innerHTML = rows; }, 350);
      }
      document.querySelectorAll('input[name="region"]').forEach(radio => radio.onchange = () => {
        region = radio.value;
        navigate(region === '西北B区' ? 2 : 1, 'region');
      });
      document.querySelector('#all').onchange = () => console.log('unit-price-fixture:all');
      prev.onclick = () => navigate(current - 1, 'prev');
      next.onclick = () => navigate(current + 1, 'next');
      renderPager();
      tbody.innerHTML = pages[region][current - 1];
    </script>`;
}
