import type { PrivacyFlags } from './model.js';

export interface SessionRotation { isolated: boolean; next: PrivacyFlags; clearPromptContext: boolean }
/** Closing either privacy gate invalidates the whole old model context, not just one field. */
export function privacyTransition(current: PrivacyFlags, next: PrivacyFlags, hasSession: boolean): SessionRotation {
  const isolated = hasSession && ((current.privateModelAllowed && !next.privateModelAllowed) || (current.personalContextAllowed && !next.personalContextAllowed));
  return { isolated, next, clearPromptContext: isolated };
}
