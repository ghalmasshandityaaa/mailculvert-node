import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { type AddressInfo, createServer as createTcpServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { after } from 'node:test';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';
import { fileURLToPath } from 'node:url';

import type { AccountOptions, MailculvertEvent } from 'mailculvert';

const scratch = fileURLToPath(new URL('../.scratch/tests', import.meta.url));
mkdirSync(scratch, { recursive: true });

/** Goes away after the tests of the file. */
export function directory(): string {
  const path = mkdtempSync(join(scratch, 'd-'));
  after(() => {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      // A SQLite store has no `close`, and Windows does not delete an open file.
      if (process.platform !== 'win32') throw error;
    }
  });
  return path;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => server.close());
  return (server.address() as AddressInfo).port;
}

/** A port at which nobody listens. */
export async function closedPort(): Promise<number> {
  const server = createTcpServer();
  const port = await new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Certificates --------------------------------------------------------------------------

export interface Certificate {
  key: string;
  cert: string;
}

/** One that signs itself, for a name and for 127.0.0.1 if the name is `localhost`. */
export function certificate(name: string): Certificate {
  const path = directory();
  const names = name === 'localhost' ? 'DNS:localhost,IP:127.0.0.1' : `DNS:${name}`;
  const files = ['-keyout', join(path, 'key.pem'), '-out', join(path, 'cert.pem')];
  const kind = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2'];
  execFileSync(
    'openssl',
    ['req', '-x509', ...kind, '-subj', `/CN=${name}`, '-addext', `subjectAltName=${names}`, ...files],
    {
      stdio: 'pipe',
    },
  );
  return { key: readFileSync(join(path, 'key.pem'), 'utf8'), cert: readFileSync(join(path, 'cert.pem'), 'utf8') };
}

// HTTP ----------------------------------------------------------------------------------

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** What becomes of a request: an answer, or the end of the connection without one. */
export type Do = { status: number; body?: string; headers?: Record<string, string> } | 'lose' | 'hang';

export interface Vendor {
  url: string;
  port: number;
  requests: Seen[];
}

/** The number of the request counts from zero. */
export async function vendor(
  answer: (request: Seen, index: number) => Do | Promise<Do>,
  tls?: Certificate,
): Promise<Vendor> {
  const requests: Seen[] = [];
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const seen = {
      method: request.method!,
      url: request.url!,
      headers: request.headers,
      body: Buffer.concat(chunks).toString(),
    };
    requests.push(seen);
    const what = await answer(seen, requests.length - 1);
    if (what === 'hang') return;
    if (what === 'lose') return void request.socket.destroy();
    response.writeHead(what.status, what.headers).end(what.body ?? '');
  };
  const server = tls ? createHttpsServer(tls, handle) : createHttpServer(handle);
  after(() => server.closeAllConnections());
  const port = await listen(server);
  return { url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`, port, requests };
}

export const BREVO_OK: Do = { status: 201, body: '{"messageId":"<1@relay>"}' };

export function brevo(url: string, more: Partial<AccountOptions> = {}): AccountOptions {
  return {
    provider: 'brevo',
    apiKey: 'xkeysib-Canary123',
    from: 'Shop <shop@example.com>',
    baseUrl: url,
    ...more,
  } as AccountOptions;
}
export function resend(url: string, more: Partial<AccountOptions> = {}): AccountOptions {
  return {
    provider: 'resend',
    apiKey: 're_Canary123',
    from: 'Shop <shop@example.com>',
    baseUrl: url,
    ...more,
  } as AccountOptions;
}

export const MESSAGE = { to: 'b@example.net', subject: 'Hello', text: 'canary-body' };

/** The kinds of the events, in order. */
export function recorder(): {
  events: MailculvertEvent[];
  onEvent: (event: MailculvertEvent) => void;
  types: () => string[];
} {
  const events: MailculvertEvent[] = [];
  return { events, onEvent: (event) => void events.push(event), types: () => events.map((event) => event.type) };
}

// SMTP ----------------------------------------------------------------------------------

export interface MailServer {
  port: number;
  /** Nobody waits for the goodbye, so it can come after the result. */
  quit: Promise<void>;
  /** Commands of all connections; `DOT` for the end of a message. */
  commands: string[];
  /** Messages as they came, with stuffed dots. */
  bodies: string[];
}

/** A text is said; `close` and `hang` end or freeze the connection. After `last` it is closed. */
export type Say = string | 'close' | 'hang' | { last: string };

export interface MailServerOptions {
  /** Decides on `GREETING`, each command and `DOT`. Nothing stands for the usual reply. */
  script?: (command: string) => Say | undefined;
  extensions?: string[];
  security?: 'tls' | 'starttls' | 'none';
  certificate?: Certificate;
}

export async function mailServer(options: MailServerOptions = {}): Promise<MailServer> {
  const {
    script = () => undefined,
    extensions = ['SIZE 1000000', 'AUTH PLAIN LOGIN'],
    security = 'none',
    certificate: tls,
  } = options;
  const commands: string[] = [];
  const bodies: string[] = [];
  const { promise: quit, resolve: onQuit } = Promise.withResolvers<void>();
  const usual = (command: string, isSecure: boolean): string => {
    const verb = command.split(/[ :]/)[0]!.toUpperCase();
    switch (verb) {
      case 'GREETING':
        return '220 ready';
      case 'EHLO': {
        const offered = [...extensions, ...(security === 'starttls' && !isSecure ? ['STARTTLS'] : [])];
        return ['hello', ...offered].map((line, i) => `250${i < offered.length ? '-' : ' '}${line}`).join('\r\n');
      }
      case 'STARTTLS':
        return '220 go';
      case 'AUTH':
        return command.toUpperCase() === 'AUTH LOGIN' ? '334 VXNlcm5hbWU6' : '235 2.7.0 welcome';
      case 'DATA':
        return '354 go';
      case 'QUIT':
        return '221 bye';
      default:
        return '250 2.0.0 OK';
    }
  };
  const converse = (socket: Socket, isSecure: boolean) => {
    let input = '';
    let isInData = false;
    let loginSteps = 0;
    const act = (command: string) => {
      if (command !== 'GREETING') commands.push(command);
      let what = script(command);
      if (what === undefined && loginSteps > 0) what = --loginSteps === 1 ? '334 UGFzc3dvcmQ6' : '235 2.7.0 welcome';
      what ??= usual(command, isSecure);
      if (command.toUpperCase() === 'AUTH LOGIN') loginSteps = 2;
      if (what === 'hang') return void socket.pause();
      if (what === 'close') return void socket.destroy();
      if (typeof what === 'object') return void socket.end(`${what.last}\r\n`);
      socket.write(`${what}\r\n`);
      if (command === 'DATA' && what.startsWith('354')) isInData = true;
      if (command === 'STARTTLS' && what.startsWith('220')) {
        socket.removeAllListeners('data');
        const secured = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(tls!) });
        secured.on('error', () => {});
        converse(secured, true);
      }
      if (command === 'QUIT') {
        socket.end();
        onQuit();
      }
    };
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      input += chunk.toString('latin1');
      for (;;) {
        const end = isInData ? /(?:^|\r\n)\.\r\n/.exec(input) : /\r\n/.exec(input);
        if (!end) return;
        const text = input.slice(0, end.index);
        input = input.slice(end.index + end[0].length);
        if (isInData) bodies.push(`${text}\r\n`);
        const command = isInData ? 'DOT' : text;
        isInData = false;
        act(command);
      }
    });
    if (!isSecure || security === 'tls') act('GREETING');
  };
  const server =
    security === 'tls'
      ? createTlsServer(tls!, (socket) => converse(socket, true))
      : createTcpServer((socket) => converse(socket, false));
  server.on('tlsClientError', () => {});
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => sockets.add(socket));
  after(() => sockets.forEach((socket) => socket.destroy()));
  return { port: await listen(server), quit, commands, bodies };
}

export function smtp(port: number, more: Partial<AccountOptions> = {}): AccountOptions {
  return {
    provider: 'smtp',
    host: '127.0.0.1',
    port,
    security: 'none',
    username: 'user',
    password: 'canary-password',
    from: 'Shop <shop@example.com>',
    ...more,
  } as AccountOptions;
}
