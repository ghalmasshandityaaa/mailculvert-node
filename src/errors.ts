export type ErrorCode =
  | 'invalid_config'
  | 'invalid_message'
  | 'rejected'
  | 'quota_exhausted'
  | 'unavailable'
  | 'unknown'
  | 'in_progress'
  | 'idempotency_conflict'
  | 'store';

export type Outcome =
  | 'accepted'
  | 'quota'
  | 'throttled'
  | 'auth'
  | 'transient'
  /** A recipient is refused for now. The account is fine. */
  | 'deferred'
  | 'unsuitable'
  | 'rejected'
  | 'unclear';

export interface Attempt {
  account: string;
  provider: string;
  outcome: Outcome;
  reason: string;
  at: Date;
}

export class MailculvertError extends Error {
  override readonly name = 'MailculvertError';
  readonly code: ErrorCode;
  /** The earliest moment at which the same message could be sent. */
  readonly retryAt?: Date;
  readonly attempts: Attempt[];

  constructor(code: ErrorCode, message: string, details: { retryAt?: Date; attempts?: Attempt[] } = {}) {
    super(message);
    this.code = code;
    if (details.retryAt) this.retryAt = details.retryAt;
    this.attempts = details.attempts ?? [];
  }
}

/** The text of a vendor or a server without credentials and addresses, on one line and short. */
export function clean(text: string, secrets: readonly string[]): string {
  const words = withoutSecrets(text, secrets).split(/([\s<>()[\]{}"',;:|]+)/);
  const masked = words.map((word) => (/@|%40/i.test(word) ? '<address>' : word)).join('');
  return short(masked.replaceAll('<<address>>', '<address>'));
}

function withoutSecrets(text: string, secrets: readonly string[]): string {
  let hidden = text;
  for (const secret of secrets) {
    hidden = hidden.replace(new RegExp(secret.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'), 'gi'), '***');
  }
  return hidden;
}

function short(text: string): string {
  const line = text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  return Array.from(line).slice(0, 300).join('');
}
