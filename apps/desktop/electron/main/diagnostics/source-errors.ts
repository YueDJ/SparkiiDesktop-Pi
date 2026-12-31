export type DiagnosticsErrorCode =
  | 'DIAG_ERROR_STORE_UNAVAILABLE'
  | 'DIAG_PRIVACY_VERIFY_FAILED'
  | 'DIAG_SOURCE_UNAVAILABLE'
  | 'DIAG_INVALID_REQUEST'
  | 'DIAG_SESSION_NOT_FOUND'
  | 'DIAG_UNKNOWN_PROBLEM'
  | 'DIAG_BUSY'
  | 'DIAG_CANCELED'
  | 'DIAG_WORKER_FAILED'
  | 'DIAG_DISK_FULL'
  | 'DIAG_PERMISSION_DENIED'
  | 'DIAG_WRITE_FAILED';

export class DiagnosticsSourceError extends Error {
  readonly code: DiagnosticsErrorCode;
  constructor(code: DiagnosticsErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'DiagnosticsSourceError';
    this.code = code;
  }
}
