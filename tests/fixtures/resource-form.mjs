// 内存替身提供与 readSessionSnapshot 一致的可见表单原始值。
// 保留真正的表单、型号、主机、预算和配置守卫；这里不返回已经核验过的候选。
export const syntheticFormIdentity = url => ({ url, documentAt: 1 });

export function rawResourceRow(host) {
  return { id: host.id, disabled: host.disabled === true, cells: [host.id, host.number, host.gpuModel,
    host.available == null ? '' : `${host.available} / ${host.total ?? 8}`,
    host.expandableGB == null ? '' : `可扩容：${host.expandableGB}GB`,
    `驱动：${host.driver}\nCUDA：${host.maxCuda}`, `￥${host.price}/时`] };
}

export function fakeResourceForm(page, read) {
  const evaluate = page.evaluate?.bind(page);
  page.evaluate = async (callback, args) => {
    if (!args?.resourceForm) return evaluate ? evaluate(callback, args) : syntheticFormIdentity(page.url());
    const {
      config, region = config.regions[0], model = config.gpuModel, rows,
      host = rows[0]?.id, image = config.imagePath?.join(' / '), checked = () => true,
      countOption = 'selected', otherCounts = [], loading = false, listUnavailable = false,
      extraDiskGB = 0, expand = extraDiskGB > 0, expandStyled = expand, hourly = 2.18, storageDaily = 0,
      enabled = true, buttonCount = 1, readable = !!rows.length, whole = readable,
    } = read();
    const radios = ['按量计费', region, ...(host ? [host] : []), ...(config.mode === 'create' ? ['基础镜像'] : [])]
      .map(name => ({ name, selected: checked(name), disabled: false }));
    if (countOption !== 'missing') {
      const name = String(config.gpuCount);
      radios.push({ name, selected: countOption === 'selected' && checked(name), disabled: countOption === 'disabled', invalid: countOption === 'invalid' });
    }
    radios.push(...otherCounts);
    return { loading, listUnavailable, resource: { ...syntheticFormIdentity(page.url()), radios,
      checkboxes: [{ name: model, checked: true }, { name: '需要扩容', checked: expand === expandStyled ? expand : null }],
      hostRows: rows, readable, whole, buttons: Array.from({ length: buttonCount }, () => ({ name: '创建并开机', enabled })),
      body: `配置费用：￥${hourly}/时\n日常费用：￥${storageDaily}/日`, image: image == null ? [] : [image], disk: expand ? [String(extraDiskGB)] : [],
    } };
  };
}
