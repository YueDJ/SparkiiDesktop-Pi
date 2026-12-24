// T2 docx spike fixtures generator (W0).
// Run from repo root: node apps/desktop/test/fixtures/contract-review/spike/docx/generate-fixtures.mjs
// Uses docx@9.7.1 from apps/desktop/node_modules (resolved relative to this file).
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AlignmentType,
  CommentRangeEnd,
  CommentRangeStart,
  CommentReference,
  DeletedTextRun,
  Document,
  Footer,
  FootnoteReferenceRun,
  Header,
  HeadingLevel,
  InsertedTextRun,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';

const here = dirname(fileURLToPath(import.meta.url));
const FIXED_DATE = '2026-12-24T10:00:00Z';

function p(text, opts = {}) {
  return new Paragraph({
    ...opts,
    children: [new TextRun({ text, ...(opts.run ?? {}) })],
  });
}

function cell(text, opts = {}) {
  return new TableCell({
    ...opts,
    children: [p(text)],
  });
}

async function save(name, doc) {
  const buf = await Packer.toBuffer(doc);
  const file = join(here, name);
  writeFileSync(file, buf);
  console.log(`${name}: ${buf.length} bytes`);
}

// 1) merged cells / multi-row multi-column table
await save('01-table-merged.docx', new Document({
  creator: 'Sparkii W0 T2 spike',
  title: '01 table merged',
  sections: [{
    children: [
      p('01 表格与合并单元格夹具', { heading: HeadingLevel.HEADING_1 }),
      p('第一条 合同标的与价款'),
      new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        rows: [
          new TableRow({
            tableHeader: true,
            children: [
              cell('序号'),
              cell('设备名称'),
              cell('金额（元）'),
            ],
          }),
          new TableRow({
            children: [
              cell('1', { rowSpan: 2 }),
              cell('服务器主机'),
              cell('12,000'),
            ],
          }),
          new TableRow({
            children: [
              cell('配套机柜'),
              cell('3,000'),
            ],
          }),
          new TableRow({
            children: [
              cell('合计', { columnSpan: 2 }),
              cell('15,000'),
            ],
          }),
        ],
      }),
      p('第二条 交付与验收'),
      p('交货日期为 2027 年 5 月 20 日，验收日期为 2027 年 5 月 10 日。'),
    ],
  }],
}));

// 2) header / footer / footnote
await save('02-header-footer-footnote.docx', new Document({
  creator: 'Sparkii W0 T2 spike',
  title: '02 header footer footnote',
  footnotes: {
    '1': {
      children: [p('脚注：技术资料定义以附件一为准。')],
    },
  },
  sections: [{
    headers: {
      default: new Header({
        children: [p('合同编号：HT-2027-001（页眉）')],
      }),
    },
    footers: {
      default: new Footer({
        children: [p('第 1 页（页脚）')],
      }),
    },
    children: [
      p('02 页眉页脚脚注夹具', { heading: HeadingLevel.HEADING_1 }),
      p('第一条 定义'),
      new Paragraph({
        children: [
          new TextRun('本合同项下的技术资料包括设计图纸、接口文档及测试报告'),
          new FootnoteReferenceRun(1),
          new TextRun('。'),
        ],
      }),
      p('第二条 交付'),
      p('乙方应于 2027 年 5 月 20 日前完成交付。'),
    ],
  }],
}));

// 3) tracked changes + comment
await save('03-tracked-changes-comments.docx', new Document({
  creator: 'Sparkii W0 T2 spike',
  title: '03 tracked changes comments',
  features: { trackRevisions: true },
  comments: {
    children: [{
      id: 0,
      author: '法务',
      initials: 'FW',
      date: new Date(FIXED_DATE),
      children: [p('建议将验收期限明确为 30 日。')],
    }],
  },
  sections: [{
    children: [
      p('03 修订与批注夹具', { heading: HeadingLevel.HEADING_1 }),
      p('第一条 定义'),
      p('本合同自双方签署之日起生效。'),
      new Paragraph({
        children: [
          new TextRun('第三条 付款：乙方应在验收后 '),
          new DeletedTextRun({
            id: 1,
            author: '业务',
            date: FIXED_DATE,
            text: '15 日',
          }),
          new InsertedTextRun({
            id: 2,
            author: '法务',
            date: FIXED_DATE,
            text: '30 日',
          }),
          new TextRun(' 内开具发票。'),
        ],
      }),
      new Paragraph({
        children: [
          new CommentRangeStart(0),
          new TextRun('验收标准以甲方书面确认为准'),
          new CommentRangeEnd(0),
          new CommentReference(0),
          new TextRun('。'),
        ],
      }),
    ],
  }],
}));

// 4) plain paragraphs, no table
await save('04-plain-paragraphs.docx', new Document({
  creator: 'Sparkii W0 T2 spike',
  title: '04 plain paragraphs',
  sections: [{
    children: [
      p('04 纯段落夹具', { heading: HeadingLevel.HEADING_1, alignment: AlignmentType.LEFT }),
      p('第1条 定义'),
      p('本合同项下服务指乙方按约定完成的软件开发与交付工作。'),
      p('第2条 付款'),
      p('付款节点为预付款 30%、验收款 60%、质保金 10%。'),
      p('第3条 争议解决'),
      p('双方因本合同发生争议，应提交乙方所在地有管辖权的人民法院解决。'),
    ],
  }],
}));
