import { createHash } from 'node:crypto';

import { MailculvertError } from './errors.js';

/** `a@b.c`, `Name <a@b.c>` or the two parts. */
export type Address = string | { name?: string | undefined; address: string };

export interface Attachment {
  filename: string;
  /** Text is sent as UTF-8. */
  content: string | Uint8Array;
  /** `application/octet-stream` without one. */
  contentType?: string | undefined;
  /** Makes it an inline file that the HTML shows with `cid:<contentId>`. */
  contentId?: string | undefined;
}

export interface Message {
  to: Address | Address[];
  cc?: Address | Address[] | undefined;
  bcc?: Address | Address[] | undefined;
  replyTo?: Address | undefined;
  /** Only accounts that may send as this address are used. */
  from?: Address | undefined;
  subject: string;
  /** One of `text` and `html` at least. */
  text?: string | undefined;
  html?: string | undefined;
  headers?: Record<string, string> | undefined;
  attachments?: Attachment[] | undefined;
  /** 1 to 256 visible ASCII characters. The same key is sent once within 24 hours. */
  idempotencyKey?: string | undefined;
  /** Use only the accounts with these names. */
  accounts?: string[] | undefined;
}

export interface Mailbox {
  /** Empty without a name. */
  name: string;
  address: string;
}

export interface File {
  filename: string;
  content: Buffer;
  contentType: string;
  contentId?: string;
}

/** A checked message. */
export interface Mail {
  from?: Mailbox;
  to: Mailbox[];
  cc: Mailbox[];
  bcc: Mailbox[];
  replyTo?: Mailbox;
  subject: string;
  text?: string;
  html?: string;
  headers: [name: string, value: string][];
  attachments: File[];
  idempotencyKey?: string;
  accounts?: string[];
}

/** A mail on its way through one account. */
export type Letter = Mail & { from: Mailbox; id: string; date: Date };

const MAX_RECIPIENTS = 50;
const MAX_ATTACHMENTS = 25_000_000;
const MAX_FILENAME = 255;

const CONTROL = /\p{Cc}/u;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const LABEL = /^[0-9A-Za-z](?:[0-9A-Za-z-]{0,61}[0-9A-Za-z])?$/;
const CONTENT_TYPE =
  /^[!#$&^_.+0-9A-Za-z-]+\/[!#$&^_.+0-9A-Za-z-]+(?: *; *[!#$&^_.+0-9A-Za-z-]+=(?:[!#$&^_.+:/0-9A-Za-z-]+|"[ !#-[\]-~]*"))*$/;

const REFUSED_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'reply-to',
  'sender',
  'subject',
  'date',
  'message-id',
  'return-path',
  'received',
  'mime-version',
  'dkim-signature',
  'authentication-results',
]);
/** The last ones would change how a vendor treats the message. */
const REFUSED_PREFIXES = [
  'content-',
  'arc-',
  'x-smtpapi',
  'x-ses-',
  'x-mailgun-',
  'x-pm-',
  'x-mj-',
  'x-mailjet-',
  'x-mailin-',
  'x-sib-',
  'x-mailersend-',
  'x-smtp2go-',
  'x-msys-',
  'x-mc-',
  'resend-',
  'x-mailculvert-',
];

const MESSAGE_FIELDS = new Set([
  'to',
  'cc',
  'bcc',
  'replyTo',
  'from',
  'subject',
  'text',
  'html',
  'headers',
  'attachments',
  'idempotencyKey',
  'accounts',
]);
const ATTACHMENT_FIELDS = new Set(['filename', 'content', 'contentType', 'contentId']);

/** A sentence that says what is wrong, without the value. */
export class Invalid extends Error {}

// Addresses -----------------------------------------------------------------------------

export function readAddress(input: unknown): Mailbox {
  if (typeof input === 'string') return readText(input);
  if (typeof input !== 'object' || input === null) throw new Invalid('is not an address');
  const { name = '', address } = input as { name?: unknown; address?: unknown };
  if (typeof name !== 'string') throw new Invalid('has a name that is not text');
  if (typeof address !== 'string') throw new Invalid('has no address');
  return { name: checkName(name), address: checkAddress(address) };
}

function readText(text: string): Mailbox {
  if (!text.endsWith('>')) return { name: '', address: checkAddress(text) };
  const at = text.lastIndexOf('<');
  if (at < 0) throw new Invalid('has a > without a <');
  const address = checkAddress(text.slice(at + 1, -1));
  // `trim` would take more than other languages do.
  const name = checkName(text.slice(0, at).replace(/^[ \t]+|[ \t]+$/g, ''));
  if (name.startsWith('"')) {
    const quoted = /^"((?:[^"\\]|\\.)*)"$/u.exec(name);
    if (!quoted) throw new Invalid('has a name whose quotes do not match');
    return { name: quoted[1]!.replace(/\\(.)/gu, '$1'), address };
  }
  // A comma may be the end of another address, which would get no mail.
  if (/[",;<>]/.test(name)) {
    throw new Invalid('has a name with , ; " < or >, which must be in quotes or given as {name, address}');
  }
  return { name, address };
}

function checkName(name: string): string {
  if (CONTROL.test(name)) throw new Invalid('has a name with a control character');
  return name;
}

function checkAddress(address: string): string {
  if (CONTROL.test(address)) throw new Invalid('contains a control character');
  const [local, domain, ...more] = address.split('@');
  if (!local || !domain || more.length > 0) throw new Invalid('is not of the form name@domain');
  if (/[^\x00-\x7f]/.test(domain)) throw new Invalid('has a domain that is not ASCII: give it in punycode (xn--)');
  if (/[^\x00-\x7f]/.test(local)) throw new Invalid('has a part before the @ that is not ASCII');
  if (/[\s<>(),;:\\"[\]]/.test(address)) throw new Invalid('contains a character that is not allowed');
  if (local.length > 64 || address.length > 254) throw new Invalid('is too long');
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label)) || /^\d+$/.test(labels.at(-1)!)) {
    throw new Invalid('has no valid domain');
  }
  return address;
}

export function domainOf(address: string): string {
  return address.slice(address.indexOf('@') + 1);
}

/** Two spellings of one mailbox give the same text. */
export function sameMailbox(address: string): string {
  const at = address.indexOf('@');
  return address.slice(0, at) + address.slice(at).toLowerCase();
}

export function recipientsOf(mail: Mail): string[] {
  return [...mail.to, ...mail.cc, ...mail.bcc].map((mailbox) => mailbox.address);
}

// Messages ------------------------------------------------------------------------------

export function readMessage(input: Message): Mail {
  try {
    return read(input);
  } catch (error) {
    if (error instanceof Invalid) throw new MailculvertError('invalid_message', error.message);
    throw error;
  }
}

function read(input: Message): Mail {
  if (typeof input !== 'object' || input === null) throw new Invalid('the message is not an object');
  refuseUnknown(input, MESSAGE_FIELDS, 'the message');
  const seen = new Set<string>();
  const list = (field: 'to' | 'cc' | 'bcc'): Mailbox[] => {
    const value = input[field];
    if (value === undefined) return [];
    const all = (Array.isArray(value) ? value : [value]).map((one) => address(field, one));
    return all.filter((one) => {
      const key = sameMailbox(one.address);
      return !seen.has(key) && seen.add(key);
    });
  };
  const mail: Mail = {
    to: list('to'),
    cc: list('cc'),
    bcc: list('bcc'),
    subject: text('subject', input.subject),
    headers: headers(input.headers),
    attachments: attachments(input.attachments),
  };
  if (mail.to.length === 0) throw new Invalid('"to" needs at least one address');
  if (seen.size > MAX_RECIPIENTS) throw new Invalid(`a message has at most ${MAX_RECIPIENTS} recipients`);
  if (CONTROL.test(mail.subject)) throw new Invalid('"subject" contains a control character');
  if (input.text === undefined && input.html === undefined) throw new Invalid('"text" or "html" is missing');
  if (input.text !== undefined) mail.text = text('text', input.text);
  if (input.html !== undefined) mail.html = text('html', input.html);
  if (input.from !== undefined) mail.from = address('from', input.from);
  if (input.replyTo !== undefined) mail.replyTo = address('replyTo', input.replyTo);
  if (input.idempotencyKey !== undefined) {
    mail.idempotencyKey = text('idempotencyKey', input.idempotencyKey);
    if (!/^[!-~]{1,256}$/.test(mail.idempotencyKey)) {
      throw new Invalid('"idempotencyKey" is not 1 to 256 visible ASCII characters');
    }
  }
  if (input.accounts !== undefined) {
    if (!Array.isArray(input.accounts) || input.accounts.length === 0) {
      throw new Invalid('"accounts" is not a list of account names');
    }
    mail.accounts = [...input.accounts];
  }
  return mail;
}

function refuseUnknown(input: object, known: Set<string>, what: string): void {
  for (const [field, value] of Object.entries(input)) {
    if (value !== undefined && !known.has(field)) throw new Invalid(`${what} has an unknown field "${field}"`);
  }
}

function text(field: string, value: unknown): string {
  if (typeof value !== 'string') throw new Invalid(`"${field}" is not text`);
  return value;
}

function address(field: string, value: unknown): Mailbox {
  try {
    return readAddress(value);
  } catch (error) {
    if (error instanceof Invalid) throw new Invalid(`an address in "${field}" ${error.message}`);
    throw error;
  }
}

function headers(input: Message['headers']): [string, string][] {
  if (input === undefined) return [];
  if (typeof input !== 'object' || input === null) throw new Invalid('"headers" is not an object');
  const seen = new Set<string>();
  return Object.entries(input).map(([name, value]) => {
    if (!TOKEN.test(name)) throw new Invalid('a header has a name that is not a token');
    const lower = name.toLowerCase();
    if (REFUSED_HEADERS.has(lower) || REFUSED_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      throw new Invalid(`the header "${name}" cannot be set`);
    }
    if (seen.has(lower)) throw new Invalid(`the header "${name}" is given twice`);
    seen.add(lower);
    if (!/^[ -~]*$/.test(text(name, value))) {
      throw new Invalid(`the header "${name}" has a character that is neither visible ASCII nor a space`);
    }
    return [name, value];
  });
}

function attachments(input: Message['attachments']): File[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Invalid('"attachments" is not a list');
  const files = input.map((one): File => {
    if (typeof one !== 'object' || one === null) throw new Invalid('an attachment is not an object');
    refuseUnknown(one, ATTACHMENT_FIELDS, 'an attachment');
    const { content, contentId, contentType = 'application/octet-stream' } = one;
    const filename = text('filename', one.filename);
    if (filename === '' || CONTROL.test(filename) || Buffer.byteLength(filename) > MAX_FILENAME) {
      throw new Invalid(`"filename" is empty, longer than ${MAX_FILENAME} bytes or has a control character`);
    }
    // Neither may be sent as base64 (RFC 2046 section 5).
    if (
      typeof contentType !== 'string' ||
      contentType.length > 255 ||
      !CONTENT_TYPE.test(contentType) ||
      /^(?:multipart|message)\//i.test(contentType)
    ) {
      throw new Invalid('"contentType" is not a media type that an attachment can have');
    }
    if (contentId !== undefined && (typeof contentId !== 'string' || !/^[!#-;=?-~]{1,255}$/.test(contentId))) {
      throw new Invalid('"contentId" is not visible ASCII without quotes and angle brackets');
    }
    if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
      throw new Invalid('"content" of an attachment is neither text nor bytes');
    }
    const bytes =
      typeof content === 'string'
        ? Buffer.from(content)
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    return { filename, content: bytes, contentType, ...(contentId === undefined ? {} : { contentId }) };
  });
  if (files.reduce((sum, file) => sum + file.content.length, 0) > MAX_ATTACHMENTS) {
    throw new Invalid(`the attachments have more than ${MAX_ATTACHMENTS} bytes`);
  }
  return files;
}

/** Of everything but the key. The length in front of each part keeps two messages from giving one text. */
export function fingerprint(mail: Mail): string {
  const hash = createHash('sha256');
  const add = (part: string | Buffer) => {
    hash.update(`${Buffer.byteLength(part)}:`).update(part);
  };
  const addList = (list: (string | Buffer)[]) => {
    add(String(list.length));
    list.forEach(add);
  };
  const mailboxes = (list: Mailbox[]) => list.flatMap((one) => [one.name, one.address]);
  addList(mailboxes(mail.from ? [mail.from] : []));
  addList(mailboxes(mail.to));
  addList(mailboxes(mail.cc));
  addList(mailboxes(mail.bcc));
  addList(mailboxes(mail.replyTo ? [mail.replyTo] : []));
  add(mail.subject);
  addList(mail.text === undefined ? [] : [mail.text]);
  addList(mail.html === undefined ? [] : [mail.html]);
  addList(mail.headers.flat());
  addList(mail.attachments.flatMap((file) => [file.filename, file.contentType, file.contentId ?? '', file.content]));
  addList(mail.accounts ?? []);
  return hash.digest('hex');
}
