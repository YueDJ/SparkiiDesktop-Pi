export interface CredentialShape {
  readonly id: string;
  readonly regex: RegExp;
  readonly replace: (match: string, key: string | undefined, marker: string) => string;
}
export const CREDENTIAL_SHAPES: readonly CredentialShape[];
export function scrubCredentialShapes(text: string, marker?: string): string;
export function findCredentialMatches(text: string): Array<{ shape: string; match: string }>;
export interface PrivacyViolation { rule: 'credential' | 'path' | 'filename'; id?: string }
export function findPrivacyViolations(
  text: string,
  options?: { domain?: 'data' | 'sessions' | 'structural'; keepFileNames?: boolean; expectedTokens?: readonly string[] },
): PrivacyViolation[];
export function containsSensitiveData(
  text: string,
  options?: { domain?: 'data' | 'sessions' | 'structural'; keepFileNames?: boolean },
): boolean;
