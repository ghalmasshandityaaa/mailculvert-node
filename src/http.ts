import { request as startRequest } from 'node:http';

import { connect, textOf } from './net.js';

export type Headers = Record<string, string>;

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Headers;
  body?: string;
}

export interface Answer {
  status: number;
  /** With names in lower case. */
  headers: Headers;
  /** `null` when it broke off or was too large. */
  body: string | null;
}

export type Exchange = Answer | { failure: 'not_sent' | 'no_answer'; reason: string };

const MAX_BODY = 256 * 1024;
/** Resend refuses requests without one. */
const USER_AGENT = 'mailculvert-node';

/**
 * One request on a connection of its own, without redirects and retries.
 *
 * The connection is opened first, so that a failure says for certain whether the vendor can have got anything.
 */
export async function exchange(request: HttpRequest, stop: AbortSignal): Promise<Exchange> {
  const url = new URL(request.url);
  const tls = url.protocol === 'https:';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (tls ? 443 : 80);
  let socket;
  try {
    socket = await connect(host, port, { tls, alpn: 'http/1.1', stop });
  } catch (error) {
    return { failure: 'not_sent', reason: textOf(error) };
  }
  if (stop.aborted || socket.destroyed) {
    socket.destroy();
    return { failure: 'not_sent', reason: 'the connection ended before the request' };
  }
  const body = request.body === undefined ? undefined : Buffer.from(request.body);
  return new Promise((resolve) => {
    const sent = startRequest({
      createConnection: () => socket,
      method: request.method,
      path: url.pathname + url.search,
      headers: {
        host: url.host,
        'user-agent': USER_AGENT,
        ...request.headers,
        ...(body ? { 'content-length': body.length } : {}),
      },
    });
    const finish = (result: Exchange) => {
      stop.removeEventListener('abort', onStop);
      resolve(result);
      sent.destroy();
    };
    const onStop = () => sent.destroy(new Error('no answer in time'));
    stop.addEventListener('abort', onStop, { once: true });
    sent.on('error', (error) => finish({ failure: 'no_answer', reason: textOf(error) }));
    sent.on('close', () => finish({ failure: 'no_answer', reason: 'the connection was closed' }));
    sent.on('response', (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (text: string | null) => {
        const headers = Object.entries(response.headers).map(([name, value]) => [name, String(value)]);
        finish({ status: response.statusCode ?? 0, headers: Object.fromEntries(headers), body: text });
      };
      // The status counts from here on, whatever becomes of the connection.
      sent
        .removeAllListeners('error')
        .removeAllListeners('close')
        .on('error', () => done(null));
      response.on('error', () => done(null));
      response.on('close', () => done(null));
      response.on('end', () => done(response.complete ? Buffer.concat(chunks).toString() : null));
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) done(null);
        else chunks.push(chunk);
      });
    });
    sent.end(body);
  });
}
