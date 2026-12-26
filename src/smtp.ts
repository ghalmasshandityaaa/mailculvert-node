import type { Socket } from 'node:net';

import type { Outcome } from './errors.js';
import { connect, secure, textOf } from './net.js';
import type { Reply } from './providers.js';

export type Security = 'tls' | 'starttls' | 'none';

export interface Server {
  host: string;
  port: number;
  security: Security;
  username?: string;
  password?: string;
}

export interface Envelope {
  from: string;
  recipients: string[];
  /** ASCII with CRLF line ends, also the last. */
  mime: string;
}

/** For each reply before the message is handed over. After that only the time of the whole call counts. */
const REPLY_TIMEOUT = 30_000;
const QUIT_TIMEOUT = 5000;
/** Eight times what RFC 5321 allows. */
const MAX_LINE = 4096;
const MAX_REPLY = 64 * 1024;

// Classes of replies --------------------------------------------------------------------

/** `connection` is the greeting, EHLO and STARTTLS; `message` is MAIL, DATA and the final dot. */
export type Stage = 'connection' | 'auth' | 'message' | 'recipient';

export interface SmtpReply {
  code: number;
  /** Such as `5.7.1`, or empty. */
  enhanced: string;
  text: string;
}

type Refused = Exclude<Outcome, 'accepted' | 'unclear'>;

/** RFC 5321 section 4.5.3.1.10: too many recipients for one message. It is about the message and not about this one. */
const isTooMany = ({ code, enhanced }: SmtpReply) => enhanced === '5.5.3' || (code === 552 && enhanced === '');

/** What a refusal (400 and above) means. The text counts for Gmail only, which documents its texts. */
export function classify(provider: string, stage: Stage, reply: SmtpReply): Refused {
  const { code, enhanced } = reply;
  if (stage === 'recipient' && isTooMany(reply)) return 'unsuitable';
  const own = provider === 'gmail' ? classifyGmail(reply) : undefined;
  if (own) return own;
  // Servers that lost the sign-in answer with these at any stage.
  if ([525, 530, 534, 535, 538].includes(code)) return 'auth';
  if (code < 500) {
    const tooFast =
      ['4.3.2', '4.4.5', '4.7.28'].includes(enhanced) || code === 432 || (code === 454 && stage === 'message');
    if (tooFast) return 'throttled';
    return stage === 'recipient' && code !== 421 ? 'deferred' : 'transient';
  }
  if (stage === 'connection') return 'transient';
  if (stage === 'auth') return 'auth';
  if (enhanced === '5.4.5') return 'quota';
  // Some servers refuse a sender only when they see the first recipient.
  if (stage === 'recipient') return /^5\.(?:7\.\d+|1\.[78])$/.test(enhanced) ? 'unsuitable' : 'rejected';
  return 'unsuitable';
}

/** <https://knowledge.workspace.google.com/admin/support/troubleshooting/gmail-smtp-errors-and-codes> */
function classifyGmail({ code, enhanced, text }: SmtpReply): Refused | undefined {
  const says = (...words: string[]) => words.some((word) => text.includes(word));
  switch (`${code} ${enhanced}`) {
    case '450 4.2.1':
    case '454 4.7.0':
      return 'throttled';
    case '550 5.7.1':
      if (says('Daily SMTP relay', 'has been rate limited')) return 'quota';
      return says('relay', "IP you're using", 'IPv6') ? 'unsuitable' : 'rejected';
    case '550 5.7.0':
      return says('suspended') ? 'auth' : 'unsuitable';
    case '552 5.7.0':
    case '554 5.6.0':
      return 'rejected';
    case '552 5.3.4':
      return 'unsuitable';
    default:
      // The conversation went wrong, not the message.
      return [501, 502, 503, 504, 523, 555].includes(code) ? 'unsuitable' : undefined;
  }
}

/** The lines of one reply, without their ends. Nothing when it is not SMTP. */
export function parseReply(lines: string[]): SmtpReply | undefined {
  const parts = lines.map((line) => /^([2-5]\d\d)(?:[ -](.*))?$/s.exec(line));
  const code = parts[0]?.[1];
  if (code === undefined || !parts.every((one) => one?.[1] === code)) return undefined;
  let enhanced = '';
  const texts = parts.map((one) => {
    const text = one![2] ?? '';
    const status = /^([245]\.\d{1,3}\.\d{1,3})(?: +|$)/.exec(text);
    if (!status || status[1]![0] !== code[0]) return text;
    enhanced ||= status[1]!;
    return text.slice(status[0].length);
  });
  return { code: Number(code), enhanced, text: texts.join('\n').trim() };
}

// One session ---------------------------------------------------------------------------

class Refusal extends Error {
  readonly outcome: Refused;

  constructor(outcome: Refused, reason: string) {
    super(reason);
    this.outcome = outcome;
  }
}

const describe = (reply: SmtpReply) => [reply.code, reply.enhanced, reply.text].filter(Boolean).join(' ');

class Session {
  readonly #provider: string;
  readonly #stop: AbortSignal;
  #socket: Socket;
  /** Received and not read, one character per byte. */
  #input = '';
  #broken: Error | undefined;
  #wake: () => void = () => {};
  #stopWriting: (error: Error) => void = () => {};
  readonly #onData = (chunk: Buffer) => {
    this.#input += chunk.toString('latin1');
    if (this.#input.length > MAX_REPLY) this.#fail(new Error('the server sent too much'));
    this.#wake();
  };
  readonly #onStop = () => this.#fail(new Error('no reply in time'));
  readonly #onError = (error: Error) => this.#fail(error);
  readonly #onClose = () => this.#fail(new Error('the connection was closed'));
  /** Keywords of the last EHLO in upper case, with their parameters. */
  extensions = new Map<string, string>();

  constructor(provider: string, socket: Socket, stop: AbortSignal) {
    this.#provider = provider;
    this.#stop = stop;
    this.#socket = socket;
    this.#listen();
    stop.addEventListener('abort', this.#onStop, { once: true });
    if (stop.aborted) this.#onStop();
  }

  #listen(): void {
    this.#socket.on('data', this.#onData).on('error', this.#onError).on('close', this.#onClose);
    this.#socket.on('end', this.#onClose);
  }

  #fail(error: Error): void {
    this.#broken ??= error;
    this.#socket.destroy();
    this.#stopWriting(this.#broken);
    this.#wake();
  }

  /** Whether the server has said something, or is gone, while nothing was asked. */
  get isDisturbed(): boolean {
    return this.#input !== '' || this.#broken !== undefined;
  }

  async write(bytes: string): Promise<void> {
    if (this.#broken) throw this.#broken;
    await new Promise<void>((resolve, reject) => {
      this.#stopWriting = reject;
      this.#socket.write(bytes, 'latin1', (error) => (error ? this.#fail(error) : resolve()));
    });
  }

  /** The next complete reply. */
  async reply(timeout?: number): Promise<SmtpReply> {
    const timer =
      timeout === undefined ? undefined : setTimeout(() => this.#fail(new Error('no reply in time')), timeout);
    try {
      const lines: string[] = [];
      let size = 0;
      do {
        lines.push(Buffer.from(await this.#line(), 'latin1').toString());
        size += lines.at(-1)!.length;
      } while (/^\d{3}-/.test(lines.at(-1)!) && size <= MAX_REPLY);
      const reply = size > MAX_REPLY ? undefined : parseReply(lines);
      if (reply) return reply;
      this.#fail(new Error('the server does not speak SMTP'));
      throw this.#broken;
    } finally {
      clearTimeout(timer);
    }
  }

  async #line(): Promise<string> {
    for (;;) {
      const end = this.#input.indexOf('\n');
      if (end > MAX_LINE || (end < 0 && this.#input.length > MAX_LINE)) {
        this.#fail(new Error('the server sent too long a line'));
      } else if (end >= 0) {
        const line = this.#input.slice(0, end).replace(/\r$/, '');
        this.#input = this.#input.slice(end + 1);
        return line;
      }
      if (this.#broken) throw this.#broken;
      await new Promise<void>((resolve) => (this.#wake = resolve));
    }
  }

  async ask(command: string, timeout = REPLY_TIMEOUT): Promise<SmtpReply> {
    if (this.#input !== '') this.#fail(new Error('the server sent a reply that nobody asked for'));
    await this.write(`${command}\r\n`);
    return this.reply(timeout);
  }

  /** A command that goes on only with this code. */
  async expect(stage: Stage, command: string, code: number): Promise<SmtpReply> {
    return this.check(stage, await this.ask(command), code);
  }

  check(stage: Stage, reply: SmtpReply, code: number): SmtpReply {
    if (reply.code === code) return reply;
    if (reply.code < 400) throw new Error(`unexpected reply: ${describe(reply)}`);
    throw new Refusal(classify(this.#provider, stage, reply), describe(reply));
  }

  async hello(): Promise<void> {
    // The address literal gives the name of this machine to nobody.
    const reply = await this.expect('connection', 'EHLO [127.0.0.1]', 250);
    // With the greeting, which is gone from the text when it was empty and does no harm in the map.
    const lines = reply.text.split('\n');
    this.extensions = new Map(
      lines.map((line) => {
        const [keyword = '', ...parameters] = line.trim().split(/[ =]/);
        return [keyword.toUpperCase(), parameters.join(' ').toUpperCase()];
      }),
    );
  }

  async startTls(host: string): Promise<void> {
    if (!this.extensions.has('STARTTLS')) throw new Error('the server does not offer STARTTLS');
    await this.expect('connection', 'STARTTLS', 220);
    // What follows in plain text would be read as if it came from inside TLS.
    if (this.isDisturbed) throw new Error('the server sent text after STARTTLS');
    this.#socket.off('data', this.#onData).off('error', this.#onError);
    this.#socket.off('close', this.#onClose).off('end', this.#onClose);
    this.#socket = await secure(this.#socket, host, this.#stop);
    this.#listen();
    await this.hello();
  }

  async signIn(username: string, password: string): Promise<void> {
    const base64 = (text: string) => Buffer.from(text).toString('base64');
    const offered = (this.extensions.get('AUTH') ?? '').split(' ');
    if (offered.includes('PLAIN')) {
      await this.expect('auth', `AUTH PLAIN ${base64(`\0${username}\0${password}`)}`, 235);
    } else if (offered.includes('LOGIN')) {
      await this.expect('auth', 'AUTH LOGIN', 334);
      await this.expect('auth', base64(username), 334);
      await this.expect('auth', base64(password), 235);
    } else {
      throw new Refusal('auth', 'the server offers neither AUTH PLAIN nor AUTH LOGIN');
    }
  }

  /** Says goodbye and does not wait for the answer, which changes nothing. Inside of a message there is no goodbye. */
  end(isInData = false): void {
    this.#stop.removeEventListener('abort', this.#onStop);
    if (isInData) this.#socket.destroy();
    if (this.#broken || isInData) return;
    this.#socket.setTimeout(QUIT_TIMEOUT, () => this.#socket.destroy());
    this.#socket.end('QUIT\r\n');
  }
}

async function open(provider: string, server: Server, stop: AbortSignal): Promise<Session> {
  const socket = await connect(server.host, server.port, { tls: server.security === 'tls', stop });
  const session = new Session(provider, socket, stop);
  try {
    session.check('connection', await session.reply(REPLY_TIMEOUT), 220);
    await session.hello();
    if (server.security === 'starttls') await session.startTls(server.host);
    if (server.username !== undefined) await session.signIn(server.username, server.password ?? '');
    return session;
  } catch (error) {
    session.end();
    throw error;
  }
}

export async function sendSmtp(
  provider: string,
  server: Server,
  envelope: Envelope,
  stop: AbortSignal,
): Promise<Reply> {
  let session: Session | undefined;
  let isInData = false;
  let isHandedOver = false;
  try {
    session = await open(provider, server, stop);
    const { mime } = envelope;
    const largest = Number(session.extensions.get('SIZE') || 0);
    if (largest > 0 && mime.length > largest) {
      return { outcome: 'unsuitable', reason: `the message is larger than the ${largest} bytes that the server takes` };
    }
    const size = session.extensions.has('SIZE') ? ` SIZE=${mime.length}` : '';
    await session.expect('message', `MAIL FROM:<${envelope.from}>${size}`, 250);
    const refused = await recipients(provider, session, envelope.recipients);
    if (!Array.isArray(refused)) return refused;
    await session.expect('message', 'DATA', 354);
    isInData = true;
    // When this fails, the server may have said why. Without a reply the next step fails in the same way.
    await session.write(mime.replace(/^\./, '..').replaceAll('\r\n.', '\r\n..')).catch(() => {});
    // A server that gave up is found out here, while it is still certain that it has not taken the message.
    if (session.isDisturbed) {
      session.check('message', await session.reply(REPLY_TIMEOUT), 0);
    }
    isHandedOver = true;
    await session.write('.\r\n');
    const reply = await session.reply();
    isInData = false;
    if (reply.code < 300) return { outcome: 'accepted', reason: '', rejected: refused };
    if (reply.code < 400) return { outcome: 'unclear', reason: `unexpected reply: ${describe(reply)}` };
    return { outcome: classify(provider, 'message', reply), reason: describe(reply) };
  } catch (error) {
    if (error instanceof Refusal) return { outcome: error.outcome, reason: error.message };
    return { outcome: isHandedOver ? 'unclear' : 'transient', reason: textOf(error) };
  } finally {
    session?.end(isInData);
  }
}

/** Which refusal of a recipient decides when there are several. All others end the conversation at once. */
const WEIGHT: Partial<Record<Refused, number>> = { rejected: 1, deferred: 2, unsuitable: 3 };

/** Those that the server refused while it took others, or why nobody gets the message. */
async function recipients(
  provider: string,
  session: Session,
  all: string[],
): Promise<Reply | NonNullable<Reply['rejected']>> {
  const refused: { address: string; reason: string; outcome: Refused; weight: number }[] = [];
  const nobody = async ({ outcome, reason }: Reply): Promise<Reply> => {
    await session.ask('RSET', QUIT_TIMEOUT).catch(() => {});
    return { outcome, reason };
  };
  for (const address of all) {
    const reply = await session.ask(`RCPT TO:<${address}>`);
    if (reply.code < 300) continue;
    if (reply.code < 400) throw new Error(`unexpected reply: ${describe(reply)}`);
    const outcome = classify(provider, 'recipient', reply);
    const weight = WEIGHT[outcome];
    if (weight === undefined || isTooMany(reply)) return nobody({ outcome, reason: describe(reply) });
    refused.push({ address, reason: describe(reply), outcome, weight });
  }
  if (refused.length < all.length) {
    // This one may get the message later or from elsewhere, and then all get it.
    const deferred = refused.find((one) => one.outcome === 'deferred');
    return deferred ? nobody(deferred) : refused.map(({ address, reason }) => ({ address, reason }));
  }
  return nobody(refused.reduce((first, one) => (one.weight > first.weight ? one : first)));
}

/** Signs in and sends nothing. */
export async function verifySmtp(
  provider: string,
  server: Server,
  stop: AbortSignal,
): Promise<{ ok: boolean; reason: string }> {
  try {
    (await open(provider, server, stop)).end();
    return { ok: true, reason: '' };
  } catch (error) {
    return { ok: false, reason: textOf(error) };
  }
}
