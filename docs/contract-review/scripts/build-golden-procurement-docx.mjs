// Generate the synthetic golden procurement fixture DOCX (with a 5x6 table).
// No external dependencies: builds a minimal OOXML package and writes a ZIP
// archive with Node's built-in zlib. All data is fictional.
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const outPath = resolve(
  repoRoot,
  'apps/desktop/test/fixtures/contract-review/golden/golden-procurement-01/contract.docx',
);

const paragraphsBeforeTable = [
  '设备采购合同',
  '',
  '合同编号：RD-CG-2027-009',
  '签订日期：2027年3月15日',
  '签订地点：广东省深圳市宝安区',
  '',
  '甲方（采购方）：深圳市锐达供应链管理有限公司',
  '统一社会信用代码：91440300MA5C2D4E6F',
  '注册地址：深圳市宝安区新安街道海秀路66号',
  '法定代表人：顾清和',
  '联系人：沈一诺',
  '电话：0755-2999XXXX',
  '邮箱：shenyinuo@ruida.example',
  '',
  '乙方（供应方）：东莞精工电子有限公司',
  '统一社会信用代码：91441900MA5E7F9G1H',
  '注册地址：东莞市松山湖园区工业北路12号',
  '法定代表人：程望舒',
  '联系人：罗嘉树',
  '电话：0769-2288XXXX',
  '邮箱：luojiashu@jinggong.example',
  '',
  '鉴于甲方向乙方采购工作站、显示器及服务器等设备，双方根据《中华人民共和国民法典》及相关法律法规，经平等协商，订立本合同。',
  '',
  '第1条 合同标的与范围',
  '1.1 采购标的名称、规格型号、数量及单价详见本合同第3条采购清单表。',
  '1.2 本合同标的包括设备供货、包装、运输、安装调试、培训及质保期内售后服务。',
  '1.3 质量标准按国家及行业现行标准执行，乙方保证所供设备为全新原厂正品。',
  '',
  '第2条 合同价款与发票',
  '2.1 合同总价为人民币伍拾陆万捌仟元整（¥568,000）。',
  '2.2 上述价款为含税价，乙方适用增值税税率为13%，乙方应在收到每笔付款前向甲方开具增值税专用发票。',
  '2.3 付款期限为甲方收到合规发票及付款申请后15个工作日内。',
  '2.4 付款节点：预付款30%，设备到货并检验合格后支付40%，安装调试及终验合格后支付20%，质保期满后支付尾款10%。',
  '',
  '第3条 采购清单、规格型号与数量',
  '3.1 采购设备清单如下表：',
];

const tableRows = [
  ['序号', '设备名称', '规格型号', '数量', '单价（元）', '合价（元）'],
  ['1', '图形工作站', 'WS-7500 / 32核 / 128GB', '10', '28,000', '280,000'],
  ['2', '专业显示器', '27英寸 4K', '20', '3,500', '70,000'],
  ['3', '机架服务器', 'SR-4200 / 2U', '2', '115,000', '230,000'],
  ['合计', '—', '—', '—', '—', '580,000'],
];

const paragraphsAfterTable = [
  '3.2 上述数量为暂定数量，实际供货数量以甲方书面确认的订单为准；规格型号变更按第8条变更约定处理。',
  '3.3 包装应符合防潮、防震及长途运输要求，包装物不回收；运输方式为公路运输，运费及装卸费由乙方承担。',
  '',
  '第4条 交货与验收',
  '4.1 交货地点：甲方指定仓库（深圳市宝安区新安街道海秀路66号）。',
  '4.2 交货时间为2027年5月20日前，验收时间为2027年5月10日前。',
  '4.3 交货方式为乙方送货上门并负责卸货、安装调试；甲方应在到货后7个工作日内组织到货检验，验收标准按第1.3条质量标准及第3条规格型号执行。',
  '4.4 货物风险自甲方签收之日起转移至甲方；到货检验仅对外观、数量及随机资料进行核对，不视为质量验收合格。',
  '',
  '第5条 合同生效与期限',
  '5.1 本合同自2027年3月1日起生效。',
  '5.2 本合同有效期至2028年5月10日止；期满终止，如需续签应另行签订书面协议。',
  '',
  '第6条 工期与里程碑',
  '6.1 开始时间：合同生效之日；交付时间：2027年5月20日前；完成时间：安装调试及培训完成之日。',
  '6.2 里程碑节点为设备到货、安装调试完成及终验合格三个节点。',
  '6.3 因不可抗力或甲方原因导致交货延期的，工期相应顺延，顺延经双方书面确认后生效。',
  '',
  '第7条 验收流程与整改',
  '7.1 验收标准为第1.3条质量标准及第3条采购清单；验收方式包括到货检验、通电测试及试运行；验收流程为乙方提交验收申请、甲方组织检验并出具验收报告。',
  '7.2 验收期限为到货后15个工作日，整改次数不超过2次，每次整改期限为5个工作日，整改完成后进行复验。',
  '7.3 终验合格后双方签署验收确认书。',
  '',
  '第8条 变更与签证',
  '8.1 采购数量、规格或交付范围变更应由提出方书面申请，经双方书面确认后实施；变更单、会议纪要及确认邮件应留存。',
  '8.2 变更审批权限为双方授权代表，确认时限为收到申请后3个工作日。',
  '8.3 合同履行中如需变更采购数量或规格的，价款及交期调整由双方另行协商确定。',
  '',
  '第9条 质保与售后',
  '9.1 质保期为设备到货验收合格之日起12个月，质保期内出现质量问题由乙方免费维修或更换。',
  '9.2 乙方售后响应时限为接到通知后4小时内响应、24小时内到场；备件供应按原厂标准执行。',
  '9.3 质保期届满后，乙方提供有偿维护服务。',
  '',
  '第10条 知识产权与保密',
  '10.1 乙方保证所供设备及配套软件不侵犯第三方知识产权，第三方软件及开源组件许可情况应如实披露。',
  '10.2 双方对履行本合同知悉的保密信息承担保密义务，保密期限为3年；数据使用仅限于本合同目的，涉及个人信息的应依法处理。',
  '',
  '第11条 违约责任与赔偿',
  '11.1 乙方逾期交货的，每逾期一日按合同总价的1%支付违约金；甲方逾期付款的，不承担违约责任。',
  '11.2 任何一方累计赔偿责任以合同总价的100%为赔偿上限，且不承担间接损失、利润损失及可得利益损失。',
  '11.3 一方严重违约经书面通知后15日内未纠正的，守约方有权解除合同；解除后按已交付货物及已完成工作量结算并办理资料交接。',
  '',
  '第12条 分包与转包',
  '未经甲方书面同意，乙方不得将本合同项下供货义务分包或转包给第三方。',
  '',
  '第13条 争议解决与通知',
  '13.1 本合同适用中华人民共和国法律，争议提交甲方所在地有管辖权的人民法院诉讼解决。',
  '13.2 双方通知送达地址、联系人及邮箱以本合同首部为准；通知以专人送达或电子邮件方式送达，电子邮件发送成功即视为送达；地址变更应提前书面通知。',
  '',
  '第14条 附件与签署',
  '14.1 附件清单：附件一《设备技术参数表》、附件二《售后服务承诺书》、附件三《廉洁协议》。',
  '14.2 本合同正文与附件不一致的，以正文为准；正文与附件的金额、范围、工期以本协议签署版本为准。',
  '14.3 本合同自双方签字盖章后成立，生效日期以第5.1条为准。',
  '',
  '甲方（盖章）：深圳市锐达供应链管理有限公司',
  '授权代表（签字）：顾清和',
  '签署日期：2027年3月15日',
  '',
  '乙方（盖章）：东莞精工电子有限公司',
  '授权代表（签字）：程望舒',
  '签署日期：2027年3月15日',
];

const esc = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const para = (text) =>
  `<w:p><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;

const cell = (text) =>
  `<w:tc><w:tcPr><w:tcW w:w="1800" w:type="dxa"/></w:tcPr>${para(text)}</w:tc>`;

const tbl = `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tblBorders></w:tblPr>${tableRows
  .map((r) => `<w:tr>${r.map(cell).join('')}</w:tr>`)
  .join('')}</w:tbl>`;

const bodyXml =
  paragraphsBeforeTable.map(para).join('') +
  tbl +
  paragraphsAfterTable.map(para).join('');

const documentXml =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
  `<w:body>${bodyXml}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`;

const contentTypes =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '</Types>';

const rels =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '</Relationships>';

const files = [
  ['[Content_Types].xml', contentTypes],
  ['_rels/.rels', rels],
  ['word/document.xml', documentXml],
];

// Minimal ZIP writer (deflate).
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const localParts = [];
const centralParts = [];
let offset = 0;
for (const [name, content] of files) {
  const nameBuf = Buffer.from(name, 'utf8');
  const data = Buffer.from(content, 'utf8');
  const compressed = deflateRawSync(data);
  const crc = crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6); // UTF-8 names
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  localParts.push(local, nameBuf, compressed);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt32LE(offset, 42);
  centralParts.push(central, nameBuf);
  offset += local.length + nameBuf.length + compressed.length;
}
const centralSize = centralParts.reduce((n, b) => n + b.length, 0);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralSize, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...localParts, ...centralParts, end]);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, zip);
console.log(`wrote ${outPath} (${zip.length} bytes)`);
