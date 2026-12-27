// 界面入口索引。键对应客服条目 ID；界面改名或移动时同时更新这里、使用指南和回归问法。
// path 和 note 用于指路；aliases、context 和 scope 只影响本地检索。
// context 限制常见泛称（如“发送”）；scope 用来区分不同页面的同名按钮。
const at = (parent, label, note, aliases = [], context = [], scope = []) => ({
  path: `${parent} → 「${label}」`, label, note, aliases, context, scope,
});
const surface = (...args) => ({ ...at(...args), surface: true });
const top = '顶部工具栏';
const account = `${top} → 「AutoDL 账户」`;
const connection = `${account} → 「连接 AutoDL」`;
const instances = `${account} → 「AutoDL 实例」`;
const wallet = `${account} → 「账户余额」`;
const task = '导航「资源监测」 → 「建立监测任务」';
const create = `${task} → 「新建实例」`;
const clone = `${task} → 「迁移克隆」`;
const queue = '导航「任务队列」 → 原任务';
const taskCard = `${queue}卡片`;
const details = `${queue} → 「详情与日志」`;
const price = `${task} → 「费用预估」`;
const messages = '导航「消息中心」';
const notifySettings = '导航「通知设置」';
const gpuAdvice = '导航「AI 选卡」';
const chat = '导航「AI 客服」';
const nav = '主导航';
const planForm = `${gpuAdvice} → 「AI 选卡」表单`;
const composer = `${chat} → 「客服对话」输入区`;
const chatToolbar = `${chat} → 对话上方`;
const officialImage = `${create} → 「AutoDL 官方基础镜像」`;
const budget = `${task} → 「提交前检查账户余额（可选）」旁`;
const conflict = `${task} → 「已有相同资源的任务」弹窗`;
const model = '「AI 选卡」或「AI 客服」页标题旁 → 「配置 DeepSeek」';
const unbound = '仅已点击或平台已受理、尚未绑定目标，且任务处于「需要处理」「等待绑定核对」「已暂停」或「已停止」时显示。';
const resumeCheck = '仅没有保存提交操作记录（包括操作意图），且任务为「已暂停」「需要处理」「已找到资源」或「监测已到期」时显示。解决暂停原因后，继续原任务的监测。';
const resumeVerify = '仅已绑定唯一目标，且任务为「已暂停」「需要处理」「已找到资源」「监测已到期」或「等待绑定核对」时显示。只继续核验该目标，不再次提交。';

export const SUPPORT_NAVIGATION = {
  'workspace-navigation': [
    at(nav, '资源监测', '首页，建立新建或迁移克隆任务。顶部的「AutoDL 账户」和「主题背景」不是独立页面。', ['资源监控页', '回到首页']),
    at(nav, '任务队列', '看进度、打开原任务详情或在适用状态下处理任务。', ['任务页面', '任务管理']),
    at(nav, '消息中心', '看已记录的事件与外部投递结果，不处理任务。', ['消息页面']),
    at(nav, 'AI 选卡', '页面大标题是「AI 环境与选卡」，推荐后可回填新建任务，不会启动。', ['选卡页面', 'AI 环境与选卡']),
    at(nav, '通知设置', '配置并保存微信或 Webhook；桌面提醒在顶部工具栏。', ['通知设置页', '设置通知']),
    at(nav, 'AI 客服', '用文字或脱敏截图询问候机室的功能和报错。', ['客服页面', '帮助入口', '客服']),
  ],
  'session-indicator': [
    at('桌面侧栏底部（窄屏在页首导航） → 「本地服务」', '已连接', '仅表示网页连到本机服务。AutoDL 会话状态要到顶部「AutoDL 账户」→「连接 AutoDL」查看。', ['本地服务', '本地服务已连接'], ['本地', '侧栏', '登录', '会话']),
  ],
  'monitor-summary': [
    at('导航「资源监测」 → 页面上方', '目标 GPU', '显示表单当前选择的型号、卡数和模式，不是库存、预留或开机结果。', ['首页目标 GPU', '首页 GPU 卡片']),
    at('导航「资源监测」 → 页面上方', '待处理', '这里是任务数量，不是任务列表。到「任务队列」打开原任务的「详情与日志」看待处理原因。', ['待处理数字', '待处理卡片', '进行中数量', '已完成数量'], ['资源监测', '首页', '卡片', '数字', '数量']),
  ],
  login: [
    surface(top, 'AutoDL 账户', '这是候机室的账户弹窗，不是 AutoDL 官网的账号入口。', ['账户入口', '账号入口', '账户按钮']),
    at(connection, '打开登录', '首次打开专用浏览器用这个按钮。按会话状态也可能显示「重新登录」「打开专用浏览器」「处理人工验证」或「重试打开登录」。只在打开的官方页面亲自登录。',
      ['登录按钮', '登录入口', '登陆入口', '连接账号', '连接 AutoDL', '专用浏览器登录', '打开专用浏览器', '专用浏览器', '重新登录', '处理人工验证', '重试打开登录', '登录', '登陆']),
  ],
  'login-check': [
    at(connection, '检查登录状态', '先打开专用浏览器，在其中完成官网登录，再回候机室点。浏览器未打开或正在执行登录操作时按钮不可用；等到「会话可用」再启动监测。', ['登录核验', '核验登录', '检查登录', '验证登录', '确认登录', '验证已登录', '登录状态', '会话可用', '检查会话']),
  ],
  logout: [
    at(connection, '退出 AutoDL', '先核对活动任务和提交状态；需另在弹窗确认，退出不会关停云实例。', ['退出登录', '切换 AutoDL 账号', '换账号']),
    at(`${connection} → 「退出本项目的 AutoDL 登录」弹窗`, '退出并清理本机登录', '确认后暂停真实任务、清除本机专用浏览器登录资料；同一弹窗可选择是否一并清除本项目的 AI Key、余额 Token 和通知凭据。'),
  ],
  'instances-sync': [
    at(instances, '同步实例', '会话可用时手动读取当前账号的普通容器实例，结果显示在账户弹窗的实例卡片中。',
      ['同步实例列表', '同步容器实例', '查看已同步实例', '实例列表入口'], [], ['账户', '账号弹窗', '右上角']),
    at(clone, '同步实例列表', '在「选择源实例」旁；会话可用且专用浏览器空闲时才能同步。只读普通容器列表，之后可在下拉框选择关机源。',
      ['同步实例', '同步克隆源', '刷新克隆源'], [], ['迁移克隆', '克隆', '源实例', '资源监测', '表单']),
    at(`${instances} → 实例卡片`, '用作克隆源', '源实例确认关机后可使用，点后回到「资源监测」并带入该源。'),
  ],
  'task-form': [
    at('导航「资源监测」', '建立监测任务', '同一表单切换「新建实例」与「迁移克隆」，先完成登录核验再启动。', ['监测表单', '任务配置表单']),
    surface(task, '新建实例', '在表单顶部切换模式。用于按指定 GPU、地区与镜像创建新的普通容器实例。', ['新建模式']),
    surface(task, '迁移克隆', '在表单顶部切换模式。先选已关机源实例，沿用系统盘并按需复制数据盘。', ['克隆模式']),
    at(task, '任务名称', '可选，便于在任务队列分辨；不同名称不会解除配置或提交冲突。'),
    at(task, '监测时长', '填写分钟数，是等待空卡的时长，不是云实例运行时长。'),
    at(task, '检查间隔', '单位为秒，不保证每轮操作都能在这个间隔内完成。', ['扫描间隔', '轮询间隔']),
  ],
  'scan-range': [
    at(task, '每轮扫描范围', '在「扫描方式」下方。快速扫描时选「每轮完整检查」（默认）或「首页优先，定期完整检查」；只读页面时选「首页优先，定期完整翻页」（默认）或「每轮完整翻页」。', ['每轮完整检查', '每轮完整翻页', '首页优先', '扫描范围']),
    at(task, '完整检查间隔', '选「首页优先」后出现在「每轮扫描范围」右边，只读页面时叫「完整翻页间隔」。默认 60 秒，从上一次完整检查结束时算起；这是安排完整轮次的间隔，不是一轮的耗时，也不是「检查间隔」。', ['完整翻页间隔']),
  ],
  'scan-regions': [
    at(task, '添加候选型号', '在第一个 GPU 型号下方，新建和迁移克隆共用。含第一个最多 20 个；已到上限或后台还只支持单型号时不可用。',
      ['添加备选型号', '新增候选型号', '加一个型号', '多选 GPU 型号', '添加 GPU 型号']),
    at(create, '监测地区', '新建可多选，任务不去未选地区。摩尔线程专区须单独勾选；克隆地区随源实例锁定。', ['地区筛选', '选择机房', '选地区']),
  ],
  'image-specialty-regions': [
    at(create + ' → 「监测地区」', 'V100专区', '先选专区，再点「同步 AutoDL 型号」选择实际型号；镜像继续按 CUDA 核验。', ['V100'], ['专区'], ['V100']),
    at(create + ' → 「监测地区」', 'A800专区', '先选专区，再点「同步 AutoDL 型号」选择实际型号；镜像继续按 CUDA 核验。', ['A800'], ['专区'], ['A800']),
    at(create + ' → 「监测地区」', '摩尔线程专区', '只勾选这个专区，选型号和卡数后同步官方 MUSA 镜像。不支持迁移克隆、我的镜像或社区镜像。', ['摩尔线程'], [], ['摩尔线程', 'MUSA']),
    at(officialImage, 'MUSA 版本', '仅在摩尔线程专区显示；选框架、框架版本和 Python 后，最后一项选可核实的 MUSA 版本。缺这一级时点「补读MUSA 版本」。', ['MUSA 镜像版本'], [], ['摩尔线程', 'MUSA']),
  ],
  'clone-region': [
    at(clone, '源实例地区', '选中已关机的源实例后，地区固定为源实例所在地区，不能跨地区。', ['克隆地区']),
  ],
  models: [
    at(task, '同步 AutoDL 型号', '在 GPU 型号旁；需会话可用。同步目录中的空闲数是当时读数，不是实时库存。', ['同步显卡型号', '同步型号']),
    at(create, 'GPU 精确型号', '下拉显示所选地区的合集；缺少型号可选「其他型号（精确填写）」填官方完整名称。', ['GPU 型号下拉', '其他型号']),
    at(task, '其他 GPU 精确型号', '型号下拉选「其他型号（精确填写）」之后显示；填平台完整型号，例如不要将 RTX 4090D 当成 RTX 4090。', ['手动填写 GPU 型号', '自定义 GPU 型号']),
    at(clone, '目标 GPU 型号', '选中源实例后带入源型号并改显示「目标 GPU 型号（可更换）」。可换规格；需要时用「核对克隆型号」确认当地可选菜单。', ['目标显卡型号']),
  ],
  'gpu-count': [
    at(task, 'GPU 数量', '在型号配置下方。克隆选源后带入源卡数，可以改成符合目标主机条件的规格。', ['GPU 卡数', '卡数下拉', '显卡数量', '选卡数']),
  ],
  'image-sources': [
    at(create, '镜像来源', 'CUDA 地区新建可选官方基础镜像、我的镜像或社区镜像；摩尔线程只用官方 MUSA。迁移克隆沿用源系统盘，不在这里选镜像。', ['镜像选项', '镜像入口']),
  ],
  'image-official': [
    at(officialImage, '同步官方镜像', '框架菜单未读取时显示，需会话可用。读过后优先用缓存，按钮按当前路径显示「补读…」或「刷新镜像菜单」。',
      ['官方基础镜像', '官方镜像同步']),
    at(officialImage, '框架名称', '先选框架，再选「框架版本」→「Python 版本（系统）」。最后选「CUDA 版本」，摩尔线程专区则选「MUSA 版本」。', ['框架菜单']),
    at(officialImage, '框架版本', '选好框架后操作；没有该分支版本菜单时先点「补读框架版本」。', ['镜像框架版本']),
    at(officialImage, 'Python 版本（系统）', '位于「框架版本」后。尚未同步所选框架版本下的选项时先补读，不是你的本机 Python。', ['镜像 Python 版本']),
    at(officialImage, 'CUDA 版本', '仅 CUDA 地区显示。选定 Python 后选择 CUDA；「已选镜像完整路径」自动生成，不手填。', ['镜像 CUDA', '已选镜像完整路径']),
  ],
  images: [
    at(`${create} → 「我的镜像」`, '同步我的镜像', '需会话可用，成功读过后同一按钮叫「重新同步」。', ['我的镜像', '个人镜像', '私有镜像', '自己的镜像', '已保存的镜像']),
    at(`${create} → 「我的镜像」`, '重新同步', '这是读过我的镜像后显示的按钮名；会话切换后需用新账号重新读取。', [], ['我的镜像', '私有镜像', '个人镜像']),
    at(`${create} → 「我的镜像」`, '选择镜像', '同步后选择可用镜像；身份不明、未就绪或 CUDA 不能核对时不能提交。', [], ['我的镜像', '私有镜像', '个人镜像']),
  ],
  'image-cache': [
    at(officialImage, '刷新镜像菜单', '当前路径不缺菜单时显示。可手动刷新当前路径，仍有效的选择会保留。'),
    at(officialImage, '补读框架版本', '选定框架且缺少其版本菜单时显示，是同一个同步按钮。'),
    at(officialImage, '补读Python（系统）', '选定框架版本且缺少其 Python 菜单时显示。', ['补读Python']),
    at(officialImage, '补读CUDA', '选定 Python 且缺少其 CUDA 菜单时显示。'),
  ],
  'image-community': [
    at(`${create} → 「社区镜像」`, '搜索版本', '需会话可用。先填左边的「完整镜像名称」再点。', ['搜索社区镜像', '社区镜像入口', '社区镜像']),
    at(`${create} → 「社区镜像」`, '完整镜像名称', '在「搜索版本」左边。填官网搜索结果里的全名，不带 :v版本 后缀。'),
    at(`${create} → 「社区镜像」`, '镜像版本', '搜索到身份吻合的结果后可选准确版本；不能确认版本和 CUDA 时不提交。', ['选择社区版本'], ['社区镜像', '社区版本', '搜索']),
  ],
  'clone-source': [
    at(clone, '选择源实例', '先点同一区块的「同步实例列表」；只选已关机、在当前账号下的普通容器实例。选中后地区锁定为源所在地区。', ['克隆源下拉', '选源实例', '选源机', '选克隆源', '克隆源实例', '克隆源从哪选', '源实例从哪选']),
  ],
  'clone-start': [
    at(clone, '启动自动克隆并开机', '在「发现空卡后」选「自动克隆并开机」，按钮才在表单底部显示。核对目标规格、是否复制数据盘和费用后再点；点了开始监测，不会立刻开机。',
      ['启动克隆任务', '克隆启动按钮', '启动按钮', '开机按钮', '开始按钮'], ['克隆'], ['迁移克隆', '克隆任务', '克隆实例']),
  ],
  'clone-model': [
    at(clone, '核对克隆型号', '选定源实例和目标 GPU 型号后才可核对；只读官方克隆菜单，不会开机或替换型号。', ['核对克隆菜单', '查看克隆支持型号']),
  ],
  'clone-size': [
    at(clone, '同时复制数据盘', '仅克隆有此项。勾选时额外扩容至少达到源实例的扩容；取消时只克隆系统盘。', ['复制数据盘开关', '不复制数据盘']),
    at(task, '额外扩容数据盘', '填写 GB；扩容在关机后仍可能计费。', ['磁盘扩容', '数据盘大小']),
  ],
  create: [
    at(create, '启动自动创建并开机', '在「发现空卡后」选「自动创建并开机」，按钮才在表单底部显示。确认配置和费用后再点；它启动监测，只有命中且通过核验才在官网提交。',
      ['启动自动新建', '启动新建任务', '启动按钮', '开机按钮', '开始按钮'], ['新建', '创建'], ['自动新建', '新建实例', '新建任务', '创建实例']),
  ],
  'watch-only': [
    at(task, '发现空卡后', '在「任务名称」旁。可选自动模式，也可选「只通知，停在提交之前」：只监测、核验和通知。', ['只通知', '只提醒', '发现空卡后的动作']),
    at(task, '开始真实库存监测', '只通知模式的表单底部才这样显示；仍需登录核验并完成所选模式的配置。', ['无费用监测按钮', '开始只通知']),
  ],
  pricing: [
    at(price, '同步 GPU 单价', '第一次读取时显示，需会话可用。查看进度，已有缓存后选择 GPU 即可看单价。', ['同步单价', '单价入口']),
    at(price, '刷新 GPU 单价', '已缓存单价后，同一按钮会改成这个名称。调价或缓存缺项时手动更新。', ['刷新单价', '更新单价']),
  ],
  'pricing-estimate': [
    at(price, '预计运行时长', '填小时数，自动更新 GPU 费用预估；不是监测时长，也不会按此时长自动关机。', ['预计 GPU 费用', '费用估算器', '费用预估']),
  ],
  balance: [
    at(wallet, '连接并查询余额', '先填写同一 AutoDL 账号的开发者 Token 再点，不能用平台密码或 DeepSeek Key。', ['查余额', '连接余额 Token', '账户余额']),
    at(wallet, 'AutoDL 开发者 Token', '从 AutoDL 官网控制台的设置获取，填这格后点「连接并查询余额」。这是余额用的 Token，不是网页登录或 AI Key。', ['余额 Token', '配置余额 Token'], ['余额', '账户', '钱包', 'autodl']),
    at(wallet, '在本机加密记住余额 Token', '在余额 Token 输入框下方。仅系统提供本机加密时可用；否则余额 Token 仅在本次运行中使用。', ['记住余额 Token']),
    at(wallet, '清除 Token', '只清除余额 Token，不等于退出 AutoDL 或清除 DeepSeek Key。', ['清除余额 Token']),
  ],
  'balance-freshness': [
    at(wallet, '刷新余额', '已配置余额 Token 且没有账户操作在进行时可用，手动刷新账户余额和代金券。', ['账户刷新余额', '弹窗刷新余额'], [], ['账户', '账号', '钱包', '弹窗']),
    at(budget, '刷新余额', '表单选自动模式时显示；已配置余额 Token 且没有账户操作在进行时可用，不必勾选余额预检。刷新与账户弹窗相同的数据。', ['首页刷新余额', '表单刷新余额'], [], ['首页', '资源监测', '表单', '余额检查', '预检']),
  ],
  'balance-voucher': [
    at(budget, '将代金券计入可用余额（请确认本次可抵扣）', '只影响预检估算，不能选择某张券，不保证平台结算时抵扣。', ['代金券开关', '计入代金券', '代金券抵扣选项']),
  ],
  'balance-missing': [
    at(task, '提交前检查账户余额（可选）', '用于自动模式。未连接 Token 时，先在「AutoDL 账户」的「账户余额」点「连接并查询余额」。', ['余额检查', '余额预检']),
    at(budget, '保留余额', '可填写希望预留的金额，仅自动模式开启预检时影响计算；不是消费封顶。'),
  ],
  queue: [
    at(queue, '详情与日志', '展开任务列表后，在原任务卡里打开标题为「任务详情」的弹窗，查看「提交状态」、目标和「运行日志」。', ['任务详情', '提交状态', '任务详情入口']),
    at(task, '查看任务队列', '表单底部的快捷入口和主导航「任务队列」打开同一页。'),
    at('导航「任务队列」 → 页标题旁', '收起', '只折叠列表；折叠后同一按钮显示「展开」，不暂停任务。', ['收起任务队列'], ['任务队列', '队列']),
    at('导航「任务队列」 → 页标题旁', '展开', '列表折叠后出现，点开才能看到各任务卡。', ['展开任务队列'], ['任务队列', '队列']),
  ],
  'queue-logs': [
    at(details, '运行日志', '从原任务卡点击「详情与日志」。弹窗里往下看「运行日志」，最新记录在上；折叠了任务列表时先点页标题旁的「展开」。',
      ['任务日志', '查看日志', '看日志']),
  ],
  'detail-controls': [
    at(details, '关闭详情', '任务详情弹窗右上角的 ×；只关弹窗，不暂停任务。', ['关闭任务详情']),
  ],
  'account-controls': [
    at(account, '关闭 AutoDL 账户', '账户弹窗右上角的 ×；只关弹窗，不会退出 AutoDL。', ['关闭账户弹窗']),
  ],
  'queue-actions': [
    at(taskCard, '暂停', '活动任务才显示。只暂停候机室的检查，不是云端关机；任务详情内对应「暂停检查」。', ['暂停按钮', '暂停任务'], ['任务', '队列', '卡片', '检查', '监测', '暂停按钮'], ['任务卡', '卡片', '列表']),
    at(details, '暂停检查', '活动任务才显示。只暂停后续检查，不是云端关机。', ['暂停', '暂停按钮', '暂停任务', '停止扫描'], [], ['详情', '日志']),
    at(details, '恢复检查', resumeCheck, ['继续检查', '恢复任务', '恢复按钮'], [], ['详情', '日志']),
    at(taskCard, '恢复检查', resumeCheck, ['继续检查', '恢复任务', '恢复按钮'], [], ['任务卡', '卡片', '列表']),
    at(details, '继续核验', resumeVerify, ['恢复核验'], [], ['详情', '日志']),
    at(taskCard, '继续核验', resumeVerify, ['恢复核验'], [], ['任务卡', '卡片', '列表']),
    at(details, '停止本地任务', '非已完成、非已停止的任务可用，点后需要确认。已点击的提交不会撤销，云实例不会关机或释放。', ['停止监测任务', '取消任务', '停止任务', '停任务']),
  ],
  'queue-recheck': [
    at(details, '重新核对实例列表', unbound + '从点击起至少等两分钟再核对；只读列表，不再次提交。', ['重查实例列表', '核对实例列表按钮', '重查列表', '再查列表', '重新检查实例列表']),
  ],
  'instance-binding': [
    at(details, '校验并绑定', unbound + '先在官网认准本次提交产生的新目标，再填其完整 ID；不填源实例或其他任务的实例。', ['绑定按钮', '手动绑定', '填写目标实例 ID']),
  ],
  'clone-disk': [
    at(details, '提交人工数据核验', '仅选择了复制数据盘、已绑定目标且归属不冲突，并处于「需要处理」「验证实例与数据」或「已暂停」时显示。先查目标文件，再勾选「我已检查目标数据盘，数据复制完整」后提交。', ['人工数据确认', '数据盘核验按钮', '我已检查目标数据盘']),
  ],
  'clone-release': [
    at(details, '确认目标已释放', '仅已停止、已有明确回执且唯一绑定了非源目标的克隆任务才可能显示。先在官网确认确实释放；不是释放按钮。', ['释放确认按钮', '克隆目标已释放']),
  ],
  'create-target-check': [
    at(details, '已核对，允许新建同型号任务', '仅已停止、已唯一绑定目标实例的新建任务才显示。先在官网核对这台实例（保留或释放都可以）；确认后同型号的新任务会另外再租一台。不是释放按钮。', ['核对确认按钮', '允许新建同型号']),
  ],
  'clone-conflict': [
    at(conflict, '查看原任务与日志', '创建本地监测任务遇到冲突时出现，打开原任务详情，不提交。', ['查看原任务']),
    at(conflict, '返回修改配置', '退出冲突弹窗，保留表单；不处理原任务。'),
    at(conflict, '停止未提交旧任务并按当前配置重建', '仅系统确认旧任务没有受保护的提交、允许替换时出现；不是绕过已点击的任务保护。', ['重建按钮', '替换旧任务']),
  ],
  notifications: [
    at(`${messages} → 页标题旁`, '全部标为已读', '只改阅读状态。消息中心展示已记录的事件及外部投递结果，不处理任务。', ['全部已读', '消息已读', '标记已读']),
  ],
  'instance-access': [
    at('AutoDL 官网', '容器实例', '先在候机室「任务队列」核对原任务的目标。再到官网同一账号找到该目标并按官网提供的方式连接；不要进入克隆源。', ['打开目标实例', '进入目标实例'], ['官网', '目标', '新实例', '开机']),
  ],
  'notice-desktop': [
    at(top, '开启桌面提醒', '不在「通知设置」。点后在浏览器提示中允许通知，保留候机室网页打开；不影响站内消息。', ['桌面通知', '桌面提醒']),
  ],
  'notice-wechat': [
    at(`${notifySettings} → 「AutoDL 官方微信」`, '启用 AutoDL 微信通知', '先在官网绑定微信并取得开发者 Token，再在这里填 Token，点「保存通知设置」。', ['微信通知', '微信提醒', '微信开关']),
    at(`${notifySettings} → 「AutoDL 官方微信」`, '开发者 Token', '在微信开关下方。用于微信投递；不要将它当成 DeepSeek Key，余额也有独立输入框。', ['微信 Token'], ['通知', '微信']),
  ],
  'notice-webhook': [
    at(`${notifySettings} → 「Webhook」`, '启用 HTTPS Webhook', '勾选后填写自己的 HTTPS 接收地址，可填 Bearer Token，最后点「保存通知设置」。', ['Webhook 通知', 'Webhook']),
    at(`${notifySettings} → 「Webhook」`, '接收地址', '在「启用 HTTPS Webhook」下面，填写自己控制的 HTTPS 接口。', ['回调地址'], ['Webhook', '通知']),
    at(`${notifySettings} → 「Webhook」`, 'Bearer Token（可选）', '只在自己的接收端要求时填写，与 AutoDL 开发者 Token 无关。', ['Webhook Token'], ['Webhook', '通知', 'Bearer']),
  ],
  'notice-settings': [
    at(notifySettings, '保存通知设置', '在 Webhook 与 AutoDL 微信表单底部。只保存配置，不是测试发送；站内消息不需单独启用。', ['外部提醒设置', '通知开关']),
    at(notifySettings, '在本机加密记住通知凭据', '在保存按钮上方。仅系统提供本机加密时可用；否则通知凭据仅在本次运行中使用。', ['记住通知凭据']),
  ],
  deepseek: [
    at('「AI 选卡」或「AI 客服」页标题旁', '配置 DeepSeek', '两个入口打开同一弹窗，共用自己的 Key 与模型；「启用 AI 选卡」不控制客服。', ['DeepSeek 设置', '模型设置', '配置模型'], ['DeepSeek', 'AI 选卡', 'AI 客服', '选卡', '客服']),
    at(model, 'API Key', '在配置弹窗里填自己的 DeepSeek Key，再点「保存设置」。不用于 AutoDL 登录、余额或通知。', ['DeepSeek API Key', 'DeepSeek Key', '配置 Key', '设置 Key', '填 Key'], ['DeepSeek', 'AI 选卡', 'AI 客服', '选卡', '客服']),
    at(model, '保存设置', '填写 Key 和模型后保存，只更新本机配置。', [], ['deepseek', '模型', 'AI 选卡', 'AI 客服']),
  ],
  'ai-settings-options': [
    at(model, '模型 ID', '在配置弹窗里填写，然后点「保存设置」。两处 AI 功能共用；截图须使用本项目允许传图的模型。', ['切换 DeepSeek 模型', '模型名称', '换模型', '改模型', '切换模型']),
    at(model, '超时（秒）', '设置单次模型请求的等待时间，不是监测超时。', ['模型超时设置', '超时秒数', '超时时间'], ['DeepSeek', '模型', '选卡', '客服']),
    at(model, '输出 Token 上限', '设置模型输出上限，不是单次费用上限；客服还有独立输出限制。', ['模型输出上限']),
    at(model, '启用 AI 选卡', '在「保存设置」上方。开启后配好 Key 才能用模型选卡；不影响客服或规则估算。', ['启用选卡开关']),
  ],
  'deepseek-storage': [
    at(model, '记住 API Key 到本机', '有安全存储才可勾选，页面不回显原文；未勾选时只在本次服务内用。', ['记住 Key']),
    at(model, '清除 Key', '在「保存设置」旁，清除会影响 AI 选卡和客服；不是 AutoDL 退出按钮。', ['删除 DeepSeek Key']),
  ],
  'ai-project-files': [
    at(planForm, '选择项目文件夹', '在「你要做什么」下方，选后先在本机整理，不会直接发送。', ['选择项目文件', '上传项目文件夹']),
    at(planForm, '查看已整理的文件与行号', '整理后在文件夹选择控件下方展开，显示原始摘录位置；用户改预览时不会修改这一清单。', ['整理的文件', '摘了哪些文件']),
    at(planForm, '清除项目资料', '整理后出现，清空本轮项目资料和文件清单，不删除磁盘文件。', ['清除文件夹资料']),
  ],
  'ai-preview': [
    at(planForm, '项目资料预览（可检查与删改）', '这里是准备发送的文字，可以删改或直接粘贴，不是整个文件夹。', ['项目资料预览', '素材预览', '删减项目资料']),
  ],
  'ai-pick': [
    at(planForm, 'AI 分析并选卡', '填写「你要做什么」或项目资料并同意发送；需要已配置 Key 且启用 AI 选卡。', ['AI 分析']),
    at(planForm, '我已检查本次文本，同意发送给 DeepSeek 分析（使用自己的 API Key，可能产生费用）', '在「计划卡数」下面。配好 Key 并启用 AI 选卡后显示；确认预览文字再勾选，不会启动监测。', ['选卡同意发送', '选卡同意选项']),
    at(planForm, '计划卡数', '在项目资料下面，保持「让 AI 建议」或选固定卡数，不会启动一台实例。'),
    at(planForm, '你要做什么', '在表单顶部，写训练、推理等目标；不想上传文件夹可以把必要信息填在这里。'),
    at(planForm, '取消等待', '分析进行中才可用；已发出的请求仍可能计费。', ['取消选卡'], ['选卡', '规划', '分析']),
  ],
  'ai-followup': [
    at(`${gpuAdvice} → 补充问题区`, '继续分析', '只有模型提出补充问题时出现。已有资料或目标变更后应重新检查、同意发送。'),
    at(`${gpuAdvice} → 补充问题区`, '跳过，直接给结论', '和「继续分析」相邻。会按现有信息请求保守结论，不会提交任务。', ['跳过补充问题']),
  ],
  'ai-rules': [
    at(planForm, '按规则估算', '和 AI 分析按钮相邻；没有 Key 也可使用，不调用模型。', ['规则估算入口', '不用 Key 的估算']),
  ],
  'ai-apply': [
    at(`${gpuAdvice} → 结果区可回填的型号旁`, '填入新建任务', '有可回填型号才会显示。点后返回「资源监测」填表，不启动任务；仍由用户核对卡数、地区、镜像和费用。', ['回填按钮', '填回任务', '应用推荐配置']),
  ],
  'support-start': [
    at(composer, '发送', '在「你的问题」下方。须配置 Key 并填文字或添加截图；等待回答或处理附件时不能同时发送。', ['发给客服'], ['客服', '聊天', '对话', '提问']),
    at(composer, '你的问题', '可输入文字，或者粘贴已经脱敏的报错截图。'),
  ],
  'support-images': [
    at(composer, '添加截图', '在「发送」旁，所选模型须支持图片。可多选或在输入框粘贴，发送前先检查是否脱敏。', ['上传截图', '加截图', '发截图', '发送截图', '贴截图', '上传报错图', '发报错图片']),
  ],
  'support-image-remove': [
    at(`${composer} → 待发送截图`, '移除', '添加图片后，每张待发送截图的预览旁都有。等待回复或处理附件时不能操作。只移除这张待发送图，不删除本机原图，不撤回已发送的图片。',
      ['移除截图', '移除附件', '删除截图', '删掉截图', '删截图', '删掉附件', '删除附件', '删附件'], ['截图', '附件', '客服']),
  ],
  'support-context': [
    at(chatToolbar, '历史记录', '在「客服对话」顶栏。可选旧对话查看或继续；打开不调用 DeepSeek。只读本浏览器同一地址和端口的记录。', ['客服历史记录', '客服聊天记录', '客服历史', '找回客服对话']),
    at(chatToolbar, '新对话', '有对话时显示，另外开一段，不删除旧对话或清除 Key。', ['清空客服对话', '重新开个聊天']),
    at(`${chatToolbar} → 「历史记录」弹窗`, '删除', '在每段旧对话旁。确认后只删除本浏览器的该段记录，不撤回已发送给 DeepSeek 的内容。', ['删除对话', '删掉客服对话', '删除客服记录'], ['客服', '聊天', '历史记录']),
    at(composer, '停止等待', '等待答复期间出现；不会撤回已经发送给 DeepSeek 的请求。', ['取消客服回复', '取消客服等待']),
  ],
  'support-report': [
    at(chatToolbar, '反馈问题', '不需要 DeepSeek Key，不必先发消息。点后先看公开反馈提示。', ['反馈入口', '反馈按钮', '报错入口', '工单入口', '报错反馈', '提交反馈']),
    at(`${chatToolbar} → 「反馈问题」弹窗`, '前往 GitHub 反馈', '在新标签页打开项目的公开 Issues 模板选择页，不自动附带本地资料，也不代提交。', ['打开issue页面']),
  ],
  appearance: [
    at(top, '主题背景', '打开弹窗后直接选择：雾山（默认）、林间晨光、蓝紫樱山、粉樱晚霞、红枫山海、晴空云端。只改外观。',
      ['雾山', '林间晨光', '蓝紫樱山', '粉樱晚霞', '红枫山海', '红枫云海', '晴空云端', '壁纸', '外观设置', '换背景']),
  ],
};

// 每条问答相关的操作入口，不参与排序。第三个字段可限定同名控件的上级路径。
export const SUPPORT_RELATED_NAVIGATION = {
  'workspace-navigation': [['login', 'AutoDL 账户'], ['notice-desktop', '开启桌面提醒'], ['appearance', '主题背景']],
  'monitor-controls': [['task-form', '建立监测任务'], ['watch-only', '发现空卡后'], ['models', '同步 AutoDL 型号'],
    ['image-sources', '镜像来源'], ['clone-source', '选择源实例'], ['pricing', '同步 GPU 单价'],
    ['create', '启动自动创建并开机'], ['clone-start', '启动自动克隆并开机'], ['watch-only', '开始真实库存监测'], ['queue', '查看任务队列']],
  'queue-controls': [['queue', '详情与日志'], ['queue', '展开'], ['queue', '收起'], ['queue-actions', '暂停'],
    ['queue-actions', '恢复检查', taskCard], ['queue-actions', '继续核验', taskCard]],
  'detail-controls': [['queue', '详情与日志'], ['queue-actions', '暂停检查'], ['queue-actions', '恢复检查', details],
    ['queue-actions', '继续核验', details], ['queue-actions', '停止本地任务'], ['queue-recheck', '重新核对实例列表'],
    ['instance-binding', '校验并绑定'], ['clone-disk', '提交人工数据核验'], ['clone-release', '确认目标已释放'],
    ['create-target-check', '已核对，允许新建同型号任务']],
  'topbar-controls': [['login', 'AutoDL 账户'], ['notice-desktop', '开启桌面提醒'], ['appearance', '主题背景']],
  'deepseek-controls': [['deepseek', '配置 DeepSeek'], ['deepseek', 'API Key'], ['ai-settings-options', '模型 ID'],
    ['ai-settings-options', '超时（秒）'], ['ai-settings-options', '输出 Token 上限'], ['ai-settings-options', '启用 AI 选卡'],
    ['deepseek-storage', '记住 API Key 到本机'], ['deepseek-storage', '清除 Key'], ['deepseek', '保存设置']],
  'messages-controls': [['notifications', '全部标为已读']],
  'account-controls': [['login', '打开登录'], ['login-check', '检查登录状态'], ['instances-sync', '同步实例'],
    ['instances-sync', '用作克隆源'], ['balance', '连接并查询余额'], ['balance-freshness', '刷新余额', wallet],
    ['balance', '清除 Token'], ['logout', '退出 AutoDL']],
  'notice-controls': [['notice-webhook', '启用 HTTPS Webhook'], ['notice-wechat', '启用 AutoDL 微信通知'],
    ['notice-settings', '保存通知设置'], ['notice-desktop', '开启桌面提醒']],
  'plan-controls': [['deepseek', '配置 DeepSeek'], ['ai-project-files', '选择项目文件夹'], ['ai-preview', '项目资料预览（可检查与删改）'],
    ['ai-pick', 'AI 分析并选卡'], ['ai-rules', '按规则估算'], ['ai-apply', '填入新建任务']],
  'support-controls': [['deepseek', '配置 DeepSeek'], ['support-images', '添加截图'], ['support-start', '发送'],
    ['support-context', '停止等待'], ['support-context', '历史记录'], ['support-context', '新对话'], ['support-report', '反馈问题']],
  'support-context': [['support-context', '历史记录'], ['support-context', '新对话'], ['support-context', '删除']],
  modes: [['login-check', '检查登录状态'], ['watch-only', '发现空卡后'], ['create', '启动自动创建并开机'],
    ['clone-start', '启动自动克隆并开机'], ['watch-only', '开始真实库存监测'], ['queue', '详情与日志']],
  'monitor-start': [['watch-only', '发现空卡后'], ['create', '启动自动创建并开机'], ['clone-start', '启动自动克隆并开机'],
    ['watch-only', '开始真实库存监测'], ['login-check', '检查登录状态'], ['queue', '查看任务队列']],
  'flow-create': [['models', '同步 AutoDL 型号'], ['image-sources', '镜像来源'], ['create', '启动自动创建并开机'], ['queue', '详情与日志']],
  'flow-clone': [['instances-sync', '同步实例列表'], ['clone-source', '选择源实例'], ['clone-model', '核对克隆型号'],
    ['clone-start', '启动自动克隆并开机'], ['queue', '详情与日志'], ['clone-disk', '提交人工数据核验']],
  login: [['login', '打开登录'], ['login-check', '检查登录状态']],
  'login-check': [['login', '打开登录']],
  'login-human': [['login', '打开登录'], ['login-check', '检查登录状态']],
  'clone-source': [['clone-source', '选择源实例'], ['instances-sync', '同步实例列表'], ['instances-sync', '用作克隆源']],
  'clone-start': [['clone-start', '启动自动克隆并开机'], ['watch-only', '发现空卡后']],
  create: [['create', '启动自动创建并开机'], ['watch-only', '发现空卡后']],
  'login-network': [['login', '打开登录']],
  subaccount: [['login-check', '检查登录状态'], ['instances-sync', '同步实例']],
  'browser-busy': [['login-check', '检查登录状态'], ['queue', '详情与日志']],
  'scan-miss': [['queue', '详情与日志'], ['scan-range', '每轮扫描范围']],
  'scan-timing': [['task-form', '检查间隔'], ['scan-range', '每轮扫描范围']],
  'image-specialty-regions': [['models', '同步 AutoDL 型号'], ['image-official', '同步官方镜像']],
  'image-personal-loading': [['images', '同步我的镜像']],
  'image-official': [['image-cache', '刷新镜像菜单']],
  'image-verify': [['image-sources', '镜像来源']],
  'pricing-coverage': [['pricing', '同步 GPU 单价']],
  'balance-failure': [['balance', '连接并查询余额']],
  'balance-low': [['balance-freshness', '刷新余额']],
  'submission-baseline': [['instances-sync', '同步实例']],
  stock: [['queue', '详情与日志']],
  'submit-disabled': [['queue', '详情与日志']],
  submission: [['queue', '详情与日志'], ['queue-recheck', '重新核对实例列表'], ['instance-binding', '校验并绑定']],
  'submit-accepted': [['queue-recheck', '重新核对实例列表']],
  'submit-verify': [['queue', '详情与日志'], ['queue-actions', '继续核验']],
  'submit-late': [['queue-recheck', '重新核对实例列表'], ['instance-binding', '校验并绑定']],
  'queue-recheck': [['queue', '详情与日志']],
  'queue-actions': [['queue-actions', '暂停', taskCard], ['queue-actions', '暂停检查', details], ['queue-actions', '停止本地任务', details]],
  'submission-restart': [['queue', '详情与日志'], ['queue-recheck', '重新核对实例列表']],
  queue: [['queue', '详情与日志'], ['queue-actions', '恢复检查'], ['queue-actions', '继续核验']],
  'task-state': [['queue-actions', '恢复检查'], ['queue-actions', '继续核验'], ['queue-recheck', '重新核对实例列表']],
  'task-stages': [['queue', '详情与日志']],
  'task-expiry': [['queue-actions', '恢复检查']],
  'queue-logs': [['queue-logs', '运行日志']],
  'monitor-progress': [['queue', '查看任务队列'], ['queue', '展开'], ['queue', '详情与日志']],
  'instance-access': [['queue', '详情与日志']],
  'notice-settings': [['notice-desktop', '开启桌面提醒'], ['notice-wechat', '启用 AutoDL 微信通知'],
    ['notice-webhook', '启用 HTTPS Webhook'], ['notifications', '全部标为已读']],
  'notice-delivery': [['notice-settings', '保存通知设置']],
  deepseek: [['deepseek', 'API Key'], ['deepseek', '保存设置']],
  'deepseek-auth': [['deepseek', '配置 DeepSeek']],
  'deepseek-request': [['ai-settings-options', '超时（秒）']],
  'support-input': [['support-start', '发送'], ['support-context', '新对话']],
  'support-start': [['deepseek', '配置 DeepSeek'], ['support-images', '添加截图']],
  'ai-pick': [['deepseek', '配置 DeepSeek'], ['ai-project-files', '选择项目文件夹'], ['ai-preview', '项目资料预览（可检查与删改）'],
    ['ai-pick', 'AI 分析并选卡'], ['ai-rules', '按规则估算'], ['ai-apply', '填入新建任务']],
  'support-images': [['support-image-remove', '移除']],
  'support-image-error': [['deepseek', '配置 DeepSeek'], ['ai-settings-options', '模型 ID'], ['deepseek', '保存设置'], ['support-images', '添加截图']],
};
