/** What is particular to each vendor: limits, requests and the meaning of answers. No I/O. */

import type { Account } from './config.js';
import type { Outcome } from './errors.js';
import type { Answer, Headers } from './http.js';
import { domainOf, type File, type Letter, type Mailbox } from './message.js';
import { headerMailbox, mime } from './mime.js';
import type { Limit } from './quota.js';

export interface Reply {
  outcome: Outcome;
  /** For people. May hold secrets and addresses until the core has cleaned it. */
  reason: string;
  messageId?: string;
  /** Recipients that an accepted message does not go to. */
  rejected?: { address: string; reason: string }[];
  /** Seconds. */
  retryAfter?: number;
}

export interface Draft {
  path: string;
  headers: Headers;
  body: string;
}

export interface Api {
  base: (account: Account) => string;
  signIn: (account: Account) => Headers;
  /** Or why this vendor cannot send the message. */
  draft: (letter: Letter, account: Account) => Draft | string;
  answer: (answer: Answer, recipients: string[]) => Reply;
  /** A request that proves the credentials and sends nothing. */
  probe: (account: Account) => { method: 'GET' | 'POST'; path: string; headers?: Headers; body?: string };
  probed: (answer: Answer) => { ok: boolean; reason: string };
}

export interface Provider {
  required: readonly string[];
  optional: readonly string[];
  /** Of the free plan. */
  limits: readonly Limit[];
  maxRecipients: number;
  /** Bytes of texts and files. What is larger for sure is not even tried. */
  maxSize?: number;
  /** Without one it is SMTP. */
  api?: Api;
}

const recipients = (max: number, per: Limit['per']): Limit => ({ max, per, count: 'recipients' });
const messages = (max: number, per: Limit['per']): Limit => ({ max, per, count: 'messages' });

// Shared --------------------------------------------------------------------------------

const JSON_TYPE = { 'content-type': 'application/json' };
const JSON_BOTH = { ...JSON_TYPE, accept: 'application/json' };
const DAY_IN_SECONDS = 86_400;

/** Fields that are `undefined` are left out. */
const draft = (path: string, body: object, headers: Headers = JSON_TYPE): Draft => ({
  path,
  headers,
  body: JSON.stringify(body),
});

const some = <T>(list: T[]): T[] | undefined => (list.length > 0 ? list : undefined);
const basic = (username = '', password = '') => `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
const base64 = (file: File) => file.content.toString('base64');
const headerObject = (letter: Letter) => (letter.headers.length > 0 ? Object.fromEntries(letter.headers) : undefined);

/** `"Name" <a@b.c>` */
const asText = ({ name, address }: Mailbox): string =>
  name === '' ? address : `"${name.replace(/["\\]/g, '\\$&')}" <${address}>`;
/** Names of hidden recipients are given to nobody. */
const nameless = (list: Mailbox[]): Mailbox[] => list.map(({ address }) => ({ name: '', address }));
const asObject = ({ name, address }: Mailbox) => ({ email: address, name: name || undefined });

/** The body as JSON; an empty object when it is something else, so that every lookup finds nothing. */
function parse(answer: Answer): any {
  try {
    const value: unknown = JSON.parse(answer.body ?? '');
    return typeof value === 'object' && value !== null ? value : {};
  } catch {
    return {};
  }
}

const textIn = (value: unknown): string => (typeof value === 'string' ? value : '');
const listIn = (value: unknown): any[] => (Array.isArray(value) ? value.filter((one) => one !== null) : []);

const accepted = (messageId?: string, rejected: Reply['rejected'] = []): Reply => ({
  outcome: 'accepted',
  reason: '',
  rejected,
  ...(messageId ? { messageId } : {}),
});
const refused = (outcome: Outcome, reason: string): Reply => ({ outcome, reason });
const unreadable = (answer: Answer): Reply =>
  refused('unclear', `HTTP ${answer.status} with an answer that is not as documented`);
const acceptedAs = (id: string, answer: Answer): Reply => (id ? accepted(id) : unreadable(answer));

/** For an answer without anything that the vendor documents. Nothing here ends a message. */
function byStatus(answer: Answer): Reply {
  const { status } = answer;
  if (status === 401 || status === 403) return refused('auth', `HTTP ${status}`);
  if (status === 429) return refused('throttled', `HTTP ${status}`);
  if (status === 408 || status === 503 || (status >= 300 && status < 400))
    return refused('transient', `HTTP ${status}`);
  if (status >= 400 && status < 500) return refused('unsuitable', `HTTP ${status}`);
  return unreadable(answer);
}

/** Whole seconds, at most a day. Zero says nothing: the next request would come at once. */
function seconds(text: string | undefined): number | undefined {
  const value = /^\s*\d{1,15}\s*$/.test(text ?? '') ? Number(text) : 0;
  return value > 0 ? Math.min(value, DAY_IN_SECONDS) : undefined;
}

/** What the answer to a message says. */
export function readAnswer(api: Api, answer: Answer, addresses: string[]): Reply {
  const reply = answer.body === null ? byStatus(answer) : api.answer(answer, addresses);
  if (reply.outcome === 'accepted') return reply;
  // These can come after the message was taken, whatever the body says.
  if (answer.status >= 500 && answer.status !== 503) return { outcome: 'unclear', reason: reply.reason };
  if (reply.outcome === 'unclear') return reply;
  const retryAfter = reply.retryAfter ?? seconds(answer.headers['retry-after']);
  return retryAfter === undefined ? reply : { ...reply, retryAfter };
}

const isSame = (a: unknown, b: string) => textIn(a).toLowerCase() === b.toLowerCase();

const probeFailed = (answer: Answer, text: unknown) => ({
  ok: false,
  reason: answer.status === 200 ? 'the answer is not as documented' : `HTTP ${answer.status} ${textIn(text)}`.trimEnd(),
});

// Resend --------------------------------------------------------------------------------

const resend: Api = {
  base: () => 'https://api.resend.com',
  signIn: ({ apiKey }) => ({ authorization: `Bearer ${apiKey}` }),
  draft: (letter) =>
    draft(
      '/emails',
      {
        from: asText(letter.from),
        to: letter.to.map(asText),
        cc: some(letter.cc.map(asText)),
        bcc: some(nameless(letter.bcc).map(asText)),
        reply_to: letter.replyTo && [asText(letter.replyTo)],
        subject: letter.subject,
        text: letter.text,
        html: letter.html,
        headers: headerObject(letter),
        attachments: some(
          letter.attachments.map((file) => ({
            filename: file.filename,
            content: base64(file),
            content_type: file.contentType,
            content_id: file.contentId,
          })),
        ),
      },
      { ...JSON_TYPE, 'idempotency-key': letter.id },
    ),
  /** <https://resend.com/docs/api-reference/errors> */
  answer(answer) {
    const body = parse(answer);
    if (answer.status === 200) return acceptedAs(textIn(body.id), answer);
    const [name, message] = [textIn(body.name), textIn(body.message)];
    const said = (outcome: Outcome) => refused(outcome, `HTTP ${answer.status} ${name}: ${message}`);
    switch (`${answer.status} ${name}`) {
      case '429 daily_quota_exceeded':
      case '429 monthly_quota_exceeded':
        return said('quota');
      case '429 rate_limit_exceeded':
        return said('throttled');
      case '400 validation_error':
        return said(message.includes('API key is invalid') ? 'auth' : 'rejected');
      case '401 validation_error':
      case '401 missing_api_key':
      case '401 restricted_api_key':
      case '401 suspended_api_key':
      case '401 invalid_permission':
      case '403 missing_api_key':
      case '403 restricted_api_key':
      case '403 suspended_api_key':
      case '403 invalid_permission':
        return said('auth');
      // The domain is not verified, or the account may write to its owner only.
      case '403 validation_error':
      case '422 invalid_attachment':
        return said('unsuitable');
      case '409 concurrent_idempotent_requests':
        return said('transient');
      // An earlier request had this key and may have been accepted.
      case '409 invalid_idempotent_request':
        return said('unclear');
      case '400 invalid_idempotency_key':
      case '422 validation_error':
      case '422 invalid_parameter':
      case '422 missing_required_field':
      case '422 missing_required_parameter':
        return said('rejected');
      default:
        return byStatus(answer);
    }
  },
  probe: () => ({ method: 'GET', path: '/domains?limit=1', headers: JSON_TYPE }),
  probed(answer) {
    const { name, message } = parse(answer);
    if (answer.status === 200) return { ok: true, reason: '' };
    if (answer.status === 401 && name === 'restricted_api_key') {
      return { ok: true, reason: 'the key may only send, so nothing more was confirmed' };
    }
    return probeFailed(answer, message);
  },
};

// Brevo ---------------------------------------------------------------------------------

/** Brevo refuses other files as a wrong parameter, which would end the message for every account. */
const BREVO_FILES =
  /\.(?:xlsx|xls|ods|docx|docm|doc|csv|pdf|txt|gif|jpg|jpeg|png|tif|tiff|rtf|bmp|cgm|css|shtml|html|htm|zip|xml|ppt|pptx|tar|ez|ics|mobi|msg|pub|eps|odt|mp3|m4a|m4v|wma|ogg|flac|wav|aif|aifc|aiff|mp4|mov|avi|mkv|mpeg|mpg|wmv|pkpass|xlsm)$/i;
const BREVO_NAME = 70;

const brevo: Api = {
  base: () => 'https://api.brevo.com',
  signIn: ({ apiKey }) => ({ 'api-key': apiKey! }),
  draft(letter) {
    const named = [letter.from, ...letter.to, ...letter.cc, ...(letter.replyTo ? [letter.replyTo] : [])];
    if (named.some(({ name }) => Array.from(name).length > BREVO_NAME)) {
      return `Brevo takes names of at most ${BREVO_NAME} characters`;
    }
    if (letter.attachments.some((file) => file.contentId !== undefined)) return 'Brevo takes no inline files';
    if (!letter.attachments.every((file) => BREVO_FILES.test(file.filename))) {
      return 'Brevo does not take a file with this extension';
    }
    // They tell Brevo how to send.
    if (letter.headers.some(([name]) => /^(?:sender\.ip|idempotencykey)$/i.test(name))) {
      return 'Brevo reserves a header of the message';
    }
    return draft(
      '/v3/smtp/email',
      {
        sender: asObject(letter.from),
        to: letter.to.map(asObject),
        cc: some(letter.cc.map(asObject)),
        bcc: some(nameless(letter.bcc).map(asObject)),
        replyTo: letter.replyTo && asObject(letter.replyTo),
        subject: letter.subject,
        textContent: letter.text,
        htmlContent: letter.html,
        attachment: some(letter.attachments.map((file) => ({ name: file.filename, content: base64(file) }))),
        headers: headerObject(letter),
      },
      JSON_BOTH,
    );
  },
  /** <https://developers.brevo.com/docs/how-it-works>, <https://developers.brevo.com/reference/send-transac-email> */
  answer(answer) {
    const body = parse(answer);
    const [code, message] = [textIn(body.code), textIn(body.message)];
    if (answer.status === 201)
      return acceptedAs(
        textIn(body.messageId)
          .trim()
          .replace(/^<+|>+$/g, ''),
        answer,
      );
    const said = (outcome: Outcome) => refused(outcome, `HTTP ${answer.status} ${code}: ${message}`);
    if (answer.status === 429) {
      const retryAfter = seconds(answer.headers['x-sib-ratelimit-reset']);
      return { ...said('throttled'), ...(retryAfter === undefined ? {} : { retryAfter }) };
    }
    if (!code || answer.status < 400 || answer.status > 499) return byStatus(answer);
    switch (code) {
      case 'unauthorized':
      case 'api-key not found':
      case 'Authentication failed':
      case 'permission_denied':
      case 'account_under_validation':
        return said('auth');
      case 'not_enough_credits':
      case 'Insufficient credits':
        return said('quota');
      case 'duplicate_request':
        return said('throttled');
      // An earlier request may have been accepted.
      case 'Request already processed':
        return said('unclear');
      case 'invalid_parameter':
      case 'missing_parameter':
      case 'out_of_range':
      case 'bad_request':
        return said(/sender/i.test(message) ? 'unsuitable' : 'rejected');
      default:
        return said('unsuitable');
    }
  },
  probe: () => ({ method: 'GET', path: '/v3/account', headers: JSON_BOTH }),
  probed(answer) {
    const { plan, message } = parse(answer);
    return answer.status === 200 && Array.isArray(plan) ? { ok: true, reason: '' } : probeFailed(answer, message);
  },
};

// Mailjet -------------------------------------------------------------------------------

const mailjetBox = ({ name, address }: Mailbox) => ({ Email: address, Name: name || undefined });
const mailjetFile = (file: File) => ({
  ContentType: file.contentType,
  Filename: file.filename,
  Base64Content: base64(file),
  ContentID: file.contentId,
});

/** <https://dev.mailjet.com/docs/email-api/send-api-v31/send-api-errors> */
function mailjetClass(status: number, code: string): Outcome {
  if (['mj-0001', 'mj-0015'].includes(code)) return 'auth';
  if (['send-0006', 'send-0007', 'send-0008'].includes(code)) return 'unsuitable';
  if (/^(?:mj-00(?:0[23457]|1[23])|send-00(?:0[34]|1[026]))$/.test(code)) return 'rejected';
  return status === 401 || status === 403 ? 'auth' : 'unsuitable';
}

const mailjet: Api = {
  base: () => 'https://api.mailjet.com',
  signIn: ({ apiKey, secretKey }) => ({ authorization: basic(apiKey, secretKey) }),
  draft: (letter) =>
    draft('/v3.1/send', {
      Messages: [
        {
          From: mailjetBox(letter.from),
          To: letter.to.map(mailjetBox),
          Cc: some(letter.cc.map(mailjetBox)),
          Bcc: some(nameless(letter.bcc).map(mailjetBox)),
          ReplyTo: letter.replyTo && mailjetBox(letter.replyTo),
          Subject: letter.subject,
          TextPart: letter.text,
          HTMLPart: letter.html,
          Headers: headerObject(letter),
          InlinedAttachments: some(letter.attachments.filter((file) => file.contentId !== undefined).map(mailjetFile)),
          Attachments: some(letter.attachments.filter((file) => file.contentId === undefined).map(mailjetFile)),
        },
      ],
    }),
  /** Every entry is read, whatever the status: an error can hold messages that were sent. */
  answer(answer, addresses) {
    // The IDs have 64 bits, more than a number holds.
    const exact = answer.body?.replace(/("MessageID"\s*:\s*)(\d+)/g, '$1"$2"') ?? null;
    const body = parse({ ...answer, body: exact });
    const all = listIn(body.Messages);
    const sent = all.filter((one) => one.Status === 'success');
    // An error of the whole request has its fields at the top.
    const errors = [...all.flatMap((one) => listIn(one.Errors)), body]
      .filter((error) => textIn(error.ErrorCode) !== '')
      .map((error) =>
        refused(
          mailjetClass(answer.status, error.ErrorCode),
          `HTTP ${answer.status} ${error.ErrorCode}: ${textIn(error.ErrorMessage)}`,
        ),
      );
    // A reason that does not end the message wins over one that does.
    const why = errors.find((error) => error.outcome !== 'rejected') ?? errors[0];
    if (sent.length > 0) {
      const listed = sent.flatMap((one) => [...listIn(one.To), ...listIn(one.Cc), ...listIn(one.Bcc)]);
      const id = textIn(listed.find((one) => one.MessageID)?.MessageID);
      if (answer.status === 200 && sent.length === all.length) return acceptedAs(id, answer);
      const left = addresses.filter((address) => !listed.some((one) => isSame(one.Email, address)));
      // It says "sent" and names nobody whom we know.
      if (left.length === addresses.length) return unreadable(answer);
      return accepted(
        id,
        left.map((address) => ({ address, reason: why?.reason ?? 'not sent' })),
      );
    }
    if (answer.status === 429) return refused('throttled', `HTTP 429 ${textIn(body.ErrorMessage)}`);
    if (why && (answer.status === 200 || (answer.status >= 400 && answer.status < 500))) return why;
    return byStatus(answer);
  },
  probe: () => ({ method: 'GET', path: '/v3/REST/sender', headers: JSON_TYPE }),
  probed(answer) {
    const body = parse(answer);
    const ok = answer.status === 200 && Array.isArray(body.Data);
    return ok ? { ok, reason: '' } : probeFailed(answer, body.ErrorMessage);
  },
};

// SMTP2GO -------------------------------------------------------------------------------

/** The documented SMTP texts, which the API may repeat: <https://support.smtp2go.com/hc/en-gb/articles/13990494697369> */
function smtp2goClass(text: string, addresses: string[]): Outcome {
  const says = (words: RegExp) => words.test(text);
  if (says(/monthly email allowance|allowance is exhausted/i)) return 'quota';
  if (says(/exceeded the allowed sending|rate limit|ratelimit|too many/i)) return 'throttled';
  if (says(/relay access denied|not allowed to send|ip allow list/i)) return 'auth';
  if (says(/not verified|allowed list|banned list|allow list/i)) return 'unsuitable';
  // Which of several it is about, nobody says.
  if (says(/unroutable domain|asked not to receive/i) && addresses.length === 1) return 'rejected';
  return 'unsuitable';
}

const smtp2go: Api = {
  base: () => 'https://api.smtp2go.com',
  signIn: ({ apiKey }) => ({ 'x-smtp2go-api-key': apiKey! }),
  draft(letter) {
    // A value in JSON is one line.
    const replyTo: [string, string][] = letter.replyTo
      ? [['Reply-To', headerMailbox(letter.replyTo).replaceAll('\r\n', '')]]
      : [];
    const file = (one: File) => ({ filename: one.filename, fileblob: base64(one), mimetype: one.contentType });
    return draft(
      '/v3/email/send',
      {
        sender: asText(letter.from),
        to: letter.to.map(asText),
        cc: some(letter.cc.map(asText)),
        bcc: some(nameless(letter.bcc).map(asText)),
        subject: letter.subject,
        text_body: letter.text,
        html_body: letter.html,
        custom_headers: some([...replyTo, ...letter.headers].map(([header, value]) => ({ header, value }))),
        attachments: some(letter.attachments.filter((one) => one.contentId === undefined).map(file)),
        // The HTML shows them by their file name.
        inlines: some(
          letter.attachments
            .filter((one) => one.contentId !== undefined)
            .map((one) => ({ ...file(one), filename: one.contentId })),
        ),
        // Otherwise the answer leaves out what failed.
        fastaccept: false,
      },
      JSON_BOTH,
    );
  },
  /** <https://developers.smtp2go.com/docs/response-codes>. A 200 can report failures. */
  answer(answer, addresses) {
    const body = parse(answer);
    // The documented errors come with and without `data` around them.
    const data = typeof body.data === 'object' && body.data !== null ? body.data : body;
    if (answer.status === 200) {
      const { succeeded, failed, failures } = data;
      if (!Number.isInteger(succeeded) || !Number.isInteger(failed)) return unreadable(answer);
      const hasFailed = failed > 0 || listIn(failures).length > 0;
      if (succeeded > 0 && !hasFailed) return accepted(textIn(data.email_id));
      if (succeeded !== 0 || !hasFailed) return unreadable(answer);
      const text = JSON.stringify(failures ?? []);
      return refused(smtp2goClass(text, addresses), `HTTP 200 failed: ${text}`);
    }
    const [code, error] = [textIn(data.error_code).replace('E_ApiResponseCodes.', ''), textIn(data.error)];
    if (answer.status === 401 || answer.status === 429 || !code || answer.status < 400 || answer.status > 499) {
      return byStatus(answer);
    }
    const said = (outcome: Outcome) => refused(outcome, `HTTP ${answer.status} ${code}: ${error}`);
    if (code === 'ENDPOINT_PERMISSION_DENIED') return said('auth');
    if (code === 'NON_VALIDATING_IN_PAYLOAD') return said('rejected');
    return said(smtp2goClass(error, addresses));
  },
  probe: () => ({ method: 'POST', path: '/v3/api_keys/permissions', headers: JSON_BOTH, body: '{}' }),
  probed(answer) {
    const { data } = parse(answer);
    if (answer.status !== 200 || !Array.isArray(data)) return probeFailed(answer, data?.error);
    const ok = data.some((path) => textIn(path).startsWith('/email/'));
    return { ok, reason: ok ? '' : 'the key may not send email' };
  },
};

// MailerSend ----------------------------------------------------------------------------

/** <https://developers.mailersend.com/general>. The code is at the end of a text, as `#MS42207`. */
function mailersendClass(text: string): Outcome {
  const code = /MS4\d*/.exec(text)?.[0] ?? '';
  if (code === 'MS42903') return 'throttled';
  if (['MS42901', 'MS42204', 'MS42222', 'MS42242'].includes(code)) return 'quota';
  if (/^MS4030[1-5]$/.test(code)) return 'auth';
  if (/^MS422(?:0[1289]|1[15]|2[78])$/.test(code)) return 'rejected';
  return 'unsuitable';
}

const mailersend: Api = {
  base: () => 'https://api.mailersend.com',
  signIn: ({ apiKey }) => ({ authorization: `Bearer ${apiKey}` }),
  draft(letter) {
    if (letter.subject === '') return 'MailerSend needs a subject';
    return draft('/v1/email', {
      from: asObject(letter.from),
      to: letter.to.map(asObject),
      cc: some(letter.cc.map(asObject)),
      bcc: some(nameless(letter.bcc).map(asObject)),
      reply_to: letter.replyTo && asObject(letter.replyTo),
      subject: letter.subject,
      text: letter.text,
      html: letter.html,
      attachments: some(
        letter.attachments.map((file) => ({
          filename: file.filename,
          content: base64(file),
          disposition: file.contentId === undefined ? 'attachment' : 'inline',
          id: file.contentId,
        })),
      ),
      headers: some(letter.headers.map(([name, value]) => ({ name, value }))),
    });
  },
  /** <https://developers.mailersend.com/api/v1/email>. A 202 can mean that nobody gets the message. */
  answer(answer, addresses) {
    const body = parse(answer);
    if (answer.status === 202) {
      const warnings = listIn(body.warnings);
      if (warnings.some((one) => one.type === 'ALL_SUPPRESSED')) {
        return refused('rejected', 'HTTP 202 ALL_SUPPRESSED: every recipient is on the suppression list');
      }
      const suppressed = warnings
        .filter((one) => one.type === 'SOME_SUPPRESSED')
        .flatMap((one) => listIn(one.recipients));
      const left = addresses.filter((address) => suppressed.some((one) => isSame(one.email, address)));
      const id = answer.headers['x-message-id'] ?? '';
      return id
        ? accepted(
            id,
            left.map((address) => ({ address, reason: 'SOME_SUPPRESSED' })),
          )
        : unreadable(answer);
    }
    const errors = Object.values(body.errors ?? {})
      .flatMap(listIn)
      .filter((text) => typeof text === 'string');
    if (errors.length === 0 && /MS4/.test(textIn(body.message))) errors.push(body.message);
    const all = errors.map((text) => refused(mailersendClass(text), `HTTP ${answer.status} ${text}`));
    const said = all.find((one) => one.outcome !== 'rejected') ?? all[0];
    if (said) return said;
    // Maintenance.
    return answer.status === 421 ? refused('transient', 'HTTP 421') : byStatus(answer);
  },
  probe: () => ({ method: 'GET', path: '/v1/api-quota', headers: JSON_TYPE }),
  probed(answer) {
    const { remaining, quota, message } = parse(answer);
    if (answer.status === 200 && Number.isInteger(remaining) && Number.isInteger(quota))
      return { ok: true, reason: '' };
    if (answer.status === 403 && textIn(message).includes('MS40301')) {
      return { ok: true, reason: 'the token may not read the quota, so it was not confirmed that it may send' };
    }
    return probeFailed(answer, message);
  },
};

// Postmark ------------------------------------------------------------------------------

const POSTMARK_PART = 5_000_000;
const POSTMARK_SUBJECT = 2000;

/** Whether the text about inactive recipients names this address. */
const names = (text: string, address: string) =>
  text.split(/[\s,:;<>()'"]+/).some((word) => isSame(word.replace(/\.+$/, ''), address));

const postmark: Api = {
  base: () => 'https://api.postmarkapp.com',
  signIn: ({ apiKey }) => ({ 'x-postmark-server-token': apiKey! }),
  draft(letter) {
    const isLong = (text = '') => Buffer.byteLength(text) > POSTMARK_PART;
    if (Array.from(letter.subject).length > POSTMARK_SUBJECT || isLong(letter.text) || isLong(letter.html)) {
      return 'the subject or the text is too long for Postmark';
    }
    const joined = (list: Mailbox[]) => some(list)?.map(asText).join(', ');
    return draft(
      '/email',
      {
        From: asText(letter.from),
        To: joined(letter.to),
        Cc: joined(letter.cc),
        Bcc: joined(nameless(letter.bcc)),
        ReplyTo: letter.replyTo && asText(letter.replyTo),
        Subject: letter.subject,
        TextBody: letter.text,
        HtmlBody: letter.html,
        Headers: some(letter.headers.map(([Name, Value]) => ({ Name, Value }))),
        Attachments: some(
          letter.attachments.map((file) => ({
            Name: file.filename,
            Content: base64(file),
            ContentType: file.contentType,
            ContentID: file.contentId && `cid:${file.contentId}`,
          })),
        ),
        MessageStream: 'outbound',
      },
      JSON_BOTH,
    );
  },
  /** <https://postmarkapp.com/developer/api/overview> */
  answer(answer, addresses) {
    const body = parse(answer);
    const code: unknown = body.ErrorCode;
    const message = textIn(body.Message);
    if (answer.status === 200 && code === 0) {
      const id = textIn(body.MessageID);
      if (!id || !message.includes('inactive addresses')) return acceptedAs(id, answer);
      const left = addresses.filter((address) => names(message, address));
      // Somebody is left out, and nobody can tell who.
      return left.length > 0
        ? accepted(
            id,
            left.map((address) => ({ address, reason: 'inactive' })),
          )
        : unreadable(answer);
    }
    if ([413, 415, 429].includes(answer.status)) return byStatus(answer);
    const said = (outcome: Outcome) => refused(outcome, `HTTP ${answer.status} ${code}: ${message}`);
    switch (code) {
      case 10:
      case 422:
      case 1480:
        return said('auth');
      case 100:
        return said('transient');
      // Nothing was sent to anybody. Without the inactive ones another account may send it.
      case 406:
        return said(
          addresses.length === 1 || addresses.every((one) => names(message, one)) ? 'rejected' : 'unsuitable',
        );
      case 300:
      case 402:
      case 403:
      case 410:
        return said('rejected');
      // A file type, an account that is not approved, a stream.
      case 411:
      case 412:
      case 413:
      case 1235:
      case 1236:
        return said('unsuitable');
      default:
        return byStatus(answer);
    }
  },
  probe: () => ({ method: 'GET', path: '/server', headers: JSON_BOTH }),
  probed(answer) {
    const body = parse(answer);
    if (answer.status !== 200 || typeof body.SmtpApiActivated !== 'boolean') return probeFailed(answer, body.Message);
    return { ok: true, reason: body.DeliveryType === 'Sandbox' ? 'this is a sandbox server, it delivers nothing' : '' };
  },
};

// Mailgun -------------------------------------------------------------------------------

const mailgun: Api = {
  base: ({ region }) => (region === 'eu' ? 'https://api.eu.mailgun.net' : 'https://api.mailgun.net'),
  signIn: ({ apiKey }) => ({ authorization: basic('api', apiKey) }),
  /** MIME, whose recipients are fields of their own: hidden ones are only there. */
  draft(letter, { domain }) {
    const boundary = `mailculvert-${letter.id}`;
    const fields = [...letter.to, ...letter.cc, ...letter.bcc].map(
      ({ address }) => `--${boundary}\r\nContent-Disposition: form-data; name="to"\r\n\r\n${address}\r\n`,
    );
    const file =
      `--${boundary}\r\nContent-Disposition: form-data; name="message"; filename="message.mime"\r\n` +
      `Content-Type: message/rfc822\r\n\r\n${mime(letter)}\r\n--${boundary}--\r\n`;
    return {
      path: `/v3/${domain}/messages.mime`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: fields.join('') + file,
    };
  },
  /** <https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun> */
  answer(answer, addresses) {
    const body = parse(answer);
    const { status } = answer;
    if (status === 200)
      return acceptedAs(
        textIn(body.id)
          .trim()
          .replace(/^<+|>+$/g, ''),
        answer,
      );
    const isJson = typeof body.message === 'string';
    // A 401 is text and not JSON.
    const text = isJson ? textIn(body.message) : (answer.body ?? '');
    const said = (outcome: Outcome) => refused(outcome, `HTTP ${status} ${text}`);
    if (status === 420 || status === 429) return said('throttled');
    if ((status === 400 || status === 403) && /authorized recipients|not allowed to send/.test(text))
      return said('unsuitable');
    if (status === 401 || status === 403) return said('auth');
    if (status === 400 && isJson) {
      // The answer does not say which of several it is.
      const isOneOfMany = text.includes("'to' parameter is not a valid address") && addresses.length > 1;
      return said(isOneOfMany ? 'unsuitable' : 'rejected');
    }
    return isJson && status === 404 ? said('unsuitable') : byStatus(answer);
  },
  probe: ({ domain }) => ({ method: 'GET', path: `/v4/domains/${domain}` }),
  probed(answer) {
    const body = parse(answer);
    const state = answer.status === 200 ? textIn(body.domain?.state) : '';
    if (state === 'active') return { ok: true, reason: '' };
    if (state === 'unverified') return { ok: true, reason: 'the domain is not verified' };
    if (state === 'disabled') return { ok: false, reason: 'Mailgun has disabled the domain' };
    if (answer.status === 403) {
      return { ok: true, reason: 'the key may not read the domain, so nothing more was confirmed' };
    }
    return probeFailed(answer, body.message ?? answer.body);
  },
};

// SendGrid ------------------------------------------------------------------------------

const sendgridText = (body: { errors?: unknown }) =>
  listIn(body.errors)
    .map((error) => textIn(error.message))
    .filter(Boolean)
    .join('; ');

const sendgrid: Api = {
  base: ({ region }) => (region === 'eu' ? 'https://api.eu.sendgrid.com' : 'https://api.sendgrid.com'),
  signIn: ({ apiKey }) => ({ authorization: `Bearer ${apiKey}` }),
  draft(letter) {
    if (letter.subject === '') return 'SendGrid needs a subject';
    // The plain text comes first.
    const texts = [
      { type: 'text/plain', value: letter.text },
      { type: 'text/html', value: letter.html },
    ].filter(({ value }) => value);
    if (texts.length === 0) return 'SendGrid needs a text';
    if (letter.headers.some(([name]) => /^x-sg-e?id$/i.test(name))) return 'SendGrid reserves a header of the message';
    if (letter.attachments.some((file) => file.content.length === 0 || /[;,]/.test(file.filename))) {
      return 'SendGrid takes no empty files and no ; or , in their names';
    }
    return draft(
      '/v3/mail/send',
      {
        personalizations: [
          {
            to: letter.to.map(asObject),
            cc: some(letter.cc.map(asObject)),
            bcc: some(nameless(letter.bcc).map(asObject)),
          },
        ],
        from: asObject(letter.from),
        reply_to: letter.replyTo && asObject(letter.replyTo),
        subject: letter.subject,
        content: texts,
        headers: { ...headerObject(letter), 'Message-ID': `<${letter.id}@${domainOf(letter.from.address)}>` },
        attachments: some(
          letter.attachments.map((file) => ({
            content: base64(file),
            type: file.contentType,
            filename: file.filename,
            disposition: file.contentId === undefined ? 'attachment' : 'inline',
            content_id: file.contentId,
          })),
        ),
      },
      JSON_BOTH,
    );
  },
  /** <https://support.sendgrid.com/hc/en-us/articles/18322114821403> */
  answer(answer) {
    if (answer.status === 202) return acceptedAs(answer.headers['x-message-id'] ?? '', answer);
    const text = sendgridText(parse(answer));
    if (!text) return byStatus(answer);
    const said = (outcome: Outcome) => refused(outcome, `HTTP ${answer.status} ${text}`);
    switch (answer.status) {
      case 400:
      case 406:
        return said('rejected');
      case 401:
        return said(/maximum credits exceeded/i.test(text) ? 'quota' : 'auth');
      case 403:
        if (/verified sender identity/i.test(text)) return said('unsuitable');
        return said(/temporar|too many bad requests/i.test(text) ? 'throttled' : 'auth');
      case 413:
      case 451:
        return said('unsuitable');
      case 429:
        return said('throttled');
      default:
        return byStatus(answer);
    }
  },
  probe: () => ({ method: 'GET', path: '/v3/scopes', headers: JSON_BOTH }),
  probed(answer) {
    const body = parse(answer);
    if (answer.status !== 200 || !Array.isArray(body.scopes)) return probeFailed(answer, sendgridText(body));
    const ok = body.scopes.includes('mail.send');
    return { ok, reason: ok ? '' : 'the key lacks the scope mail.send' };
  },
};

// Table ---------------------------------------------------------------------------------

const API_KEY = { required: ['apiKey'], optional: ['baseUrl'], maxRecipients: 50 } as const;

/** Windows roll where the vendor does not say when it counts anew: a rolling day is never more than a calendar day. */
export const PROVIDERS = {
  gmail: {
    required: ['username', 'password'],
    optional: [],
    maxRecipients: 50,
    maxSize: 35_882_577,
    limits: [recipients(500, '24h')],
  },
  resend: { ...API_KEY, maxSize: 40_000_000, limits: [recipients(100, 'day'), recipients(3000, 'month')], api: resend },
  brevo: { ...API_KEY, maxSize: 20_000_000, limits: [recipients(300, '24h')], api: brevo },
  mailjet: {
    ...API_KEY,
    required: ['apiKey', 'secretKey'],
    maxSize: 15_000_000,
    limits: [recipients(200, '24h'), recipients(6000, '31d')],
    api: mailjet,
  },
  smtp2go: { ...API_KEY, maxSize: 50_000_000, limits: [recipients(200, '24h'), recipients(1000, '31d')], api: smtp2go },
  mailersend: {
    ...API_KEY,
    maxRecipients: 10,
    maxSize: 25_000_000,
    limits: [messages(100, 'day'), messages(500, 'month')],
    api: mailersend,
  },
  postmark: { ...API_KEY, maxSize: 10_000_000, limits: [recipients(100, '31d')], api: postmark },
  mailgun: {
    ...API_KEY,
    required: ['apiKey', 'domain'],
    optional: ['region', 'baseUrl'],
    maxSize: 25_000_000,
    limits: [recipients(100, '24h')],
    api: mailgun,
  },
  sendgrid: {
    ...API_KEY,
    optional: ['region', 'baseUrl'],
    maxSize: 30_000_000,
    limits: [recipients(100, '24h')],
    api: sendgrid,
  },
  smtp: {
    required: ['host', 'port'],
    optional: ['username', 'password', 'security'],
    maxRecipients: 50,
    limits: [],
  },
} as const satisfies Record<string, Provider>;

export type ProviderName = keyof typeof PROVIDERS;
export const REGIONS: Partial<Record<ProviderName, readonly string[]>> = {
  mailgun: ['us', 'eu'],
  sendgrid: ['global', 'eu'],
};
