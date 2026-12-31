export interface PathFoldOptions {
  domain?: 'data' | 'sessions' | 'structural';
  keepFileNames?: boolean;
  dataDir?: string;
  piAgentDir?: string;
  logsDir?: string;
  homeDir?: string;
  workdirs?: string[];
  knownPaths?: Array<string | { path: string; token?: string }>;
  knownFileNames?: string[];
}
export function foldSensitiveText(input: string, options?: PathFoldOptions): string;
export function foldSensitiveObject<T>(value: T, options?: PathFoldOptions): T;
export function hasRawPathShape(text: string): boolean;
