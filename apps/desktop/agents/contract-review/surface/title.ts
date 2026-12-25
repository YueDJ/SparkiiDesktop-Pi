import {
  contractSessionTitle as sharedContractSessionTitle,
  stripLastExt as sharedStripLastExt,
} from '../../../shared/contract-review/title.js';

// 兼容既有 surface 调用点；唯一实现留在 shared（主进程与渲染层共用同一份标题规则）。
export function stripLastExt(fileName: string): string {
  return sharedStripLastExt(fileName);
}

export function contractSessionTitle(fileName: string): string {
  return sharedContractSessionTitle(fileName);
}
