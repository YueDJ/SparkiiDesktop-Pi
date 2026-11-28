const PHONE_PATTERN = /(?<!\d)(?:\+?86[- ]?)?1[3-9](?:[- ]?\d){9}(?!\d)|(?<!\d)0\d{2,3}(?:[- ]?\d){7,8}(?!\d)/g;
const CONTACT_PATTERN = /(?:联系人|联系电话|联系|电话|手机|邮箱|微信)\s*[:：]?\s*[\p{L}\p{M}\w.+@ -]{1,60}/giu;
const EMAIL_PATTERN = /(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+(?![\w.-])/g;

export function redactContactData(text: string): string {
  return text.replace(CONTACT_PATTERN, '[已移除联系资料]').replace(PHONE_PATTERN, '[已移除联系资料]').replace(EMAIL_PATTERN, '[已移除联系资料]');
}

export function containsContactData(text: string): boolean {
  return redactContactData(text) !== text;
}
