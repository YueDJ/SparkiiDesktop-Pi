/**
 * Acceptance samples for the HTML figure templates.
 * Shapes match what the bid agent actually emits: nodes/edges/group/type, no pixels.
 */
export const SPECS = [
  {
    id: 'arch-tb',
    note: 'architecture × TB（4 层分组 + 层间箭头标签）',
    spec: {
      type: 'architecture',
      title: '系统总体架构',
      layout: 'TB',
      nodes: [
        { id: 'win', label: '主窗口 / 工作台', group: '表现层', items: ['会话 · 任务 · 产物预览'] },
        { id: 'bid', label: '标书编写界面', group: '表现层', items: ['章节树 · 图表面板'] },
        { id: 'export', label: '导出与打印', group: '表现层', items: ['Word / PDF 交付'] },
        { id: 'agent', label: 'bid-writing 智能体', group: '业务层', items: ['大纲生成 · 正文撰写 · 图表编排'] },
        { id: 'conv', label: '图表转换器', group: '业务层', items: ['结构化图 JSON → HTML 模板'] },
        { id: 'docx', label: 'docx 编译服务', group: '业务层', items: ['Markdown → DOCX'] },
        { id: 'render', label: '常驻离屏渲染窗口', group: '渲染层', items: ['本地 HTML · 高清离屏捕获'] },
        { id: 'png', label: 'PNG 300dpi', group: '渲染层', items: ['1803px 版心宽'] },
        { id: 'db', label: '本地数据库', group: '数据层', items: ['会话 · 审批 · 审计'] },
        { id: 'lib', label: '素材库', group: '数据层', items: ['资质 · 业绩 · 图片'] },
        { id: 'out', label: '产物目录', group: '数据层', items: ['docx · pdf · png'] },
      ],
      edges: [
        { from: 'win', to: 'agent', label: 'IPC（invoke / event）' },
        { from: 'bid', to: 'conv', label: '图结构 JSON' },
        { from: 'agent', to: 'render', label: '调用（本地进程内）' },
        { from: 'conv', to: 'render', label: 'HTML 文档' },
        { from: 'render', to: 'db', label: 'SQLite / 文件' },
        { from: 'export', to: 'out', label: '写入产物' },
        { from: 'docx', to: 'out', label: '编译结果' },
      ],
    },
  },
  {
    id: 'arch-lr',
    note: 'architecture × LR（层变成列，箭头横排）',
    spec: {
      type: 'architecture',
      title: '系统总体架构',
      layout: 'LR',
      nodes: [
        { id: 'win', label: '主窗口 / 工作台', group: '表现层', items: ['会话 · 产物预览'] },
        { id: 'bid', label: '标书编写界面', group: '表现层', items: ['章节树 · 图表面板'] },
        { id: 'agent', label: 'bid-writing 智能体', group: '业务层', items: ['大纲 · 正文 · 图表'] },
        { id: 'conv', label: '图表转换器', group: '业务层', items: ['JSON → HTML'] },
        { id: 'render', label: '离屏渲染窗口', group: '渲染层', items: ['Chromium 高清捕获'] },
        { id: 'db', label: '本地数据库', group: '数据层', items: ['会话 · 审计'] },
      ],
      edges: [
        { from: 'win', to: 'agent', label: 'IPC' },
        { from: 'bid', to: 'conv', label: '图结构' },
        { from: 'agent', to: 'render', label: '调用' },
        { from: 'render', to: 'db', label: '落盘' },
      ],
    },
  },
  {
    id: 'topology',
    note: 'topology（安全区/核心层/接入层/外网 四段分组）',
    spec: {
      type: 'topology',
      title: '园区网络拓扑（双核心 + 双出口）',
      layout: 'TB',
      nodes: [
        { id: 'isp1', label: '电信 500M 链路', group: '外网出口' },
        { id: 'isp2', label: '联通 300M 链路', group: '外网出口' },
        { id: 'fw', label: '下一代防火墙（主备）', group: '安全区', items: ['IPS · 应用识别'] },
        { id: 'core1', label: '核心交换机 A', group: '核心层', items: ['万兆上行'] },
        { id: 'core2', label: '核心交换机 B', group: '核心层', items: ['万兆上行'] },
        { id: 'acc1', label: '接入交换机（办公区）', group: '接入层' },
        { id: 'acc2', label: '接入交换机（生产区）', group: '接入层' },
        { id: 'wifi', label: '无线控制器 AC', group: '接入层', items: ['48 个 AP'] },
        { id: 'srv', label: '业务服务器集群', group: '接入层', items: ['虚机 12 台'] },
      ],
      edges: [
        { from: 'isp1', to: 'fw', label: '主链路' },
        { from: 'isp2', to: 'fw', label: '备份链路' },
        { from: 'fw', to: 'core1', label: '10G' },
        { from: 'fw', to: 'core2', label: '10G' },
        { from: 'core1', to: 'acc1', label: '聚合' },
        { from: 'core2', to: 'acc2', label: '聚合' },
        { from: 'acc1', to: 'wifi' },
        { from: 'acc2', to: 'srv' },
      ],
    },
  },
  {
    id: 'flowchart',
    note: 'flowchart（5 个步骤，标签 25-30 个汉字）',
    spec: {
      type: 'flowchart',
      title: '数据处理流程',
      layout: 'TB',
      nodes: [
        { id: 'a', label: '业务系统发起数据上报请求并完成附件与结构化字段校验' },
        { id: 'b', label: '统一身份认证与权限管理中心（含单点登录与操作审计）' },
        { id: 'c', label: '数据汇聚交换平台（实时同步与离线批量并存，含断点续传）' },
        { id: 'd', label: '数据质量校验与异常回流（失败自动重试三次并告警通知）' },
        { id: 'e', label: '归档入库并触发下游指标计算与报表刷新任务调度流程' },
      ],
      edges: [
        { from: 'a', to: 'b', label: '鉴权通过' },
        { from: 'b', to: 'c', label: '落库成功' },
        { from: 'c', to: 'd', label: '质量告警' },
        { from: 'd', to: 'e', label: '校验通过' },
      ],
    },
  },
  {
    id: 'sequence',
    note: 'sequence（4 参与者 / 6 条消息）',
    spec: {
      type: 'sequence',
      title: '一次图表导出时序',
      layout: 'TB',
      nodes: [
        { id: 'user', label: '用户' },
        { id: 'panel', label: '标书面板' },
        { id: 'main', label: '主进程渲染服务' },
        { id: 'disk', label: '工作区文件' },
      ],
      edges: [
        { from: 'user', to: 'panel', label: '点击「生成图表」' },
        { from: 'panel', to: 'main', label: 'renderDiagram(html)' },
        { from: 'main', to: 'disk', label: 'writeBytes(.png)' },
        { from: 'disk', to: 'main', label: '写入完成' },
        { from: 'main', to: 'panel', label: 'PNG 1803 × N' },
        { from: 'panel', to: 'user', label: '提示「已插入正文」' },
      ],
    },
  },
  {
    id: 'extreme',
    note: '极端样本（单节点 60 字长标签）',
    spec: {
      type: 'architecture',
      title: '极端长标签',
      layout: 'TB',
      nodes: [
        {
          id: 'one',
          label: '省级一体化政务服务平台的统一身份认证与电子证照共享交换中枢节点（全域覆盖省市县三级并支撑跨域互认与统一运维监控告警体系）',
        },
      ],
      edges: [],
    },
  },
];
