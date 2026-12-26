import { connect as connectTcp, isIP, type Socket } from 'node:net';
import { connect as connectTls, type ConnectionOptions } from 'node:tls';

/** For TCP and TLS together. A port that a host blocks must leave time for the next account. */
const CONNECT_TIMEOUT = 10_000;

export function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
}

/** Opens a new connection. It is ready to be written to, and with TLS the certificate has been checked. */
export function connect(
  host: string,
  port: number,
  options: { tls: boolean; alpn?: string; stop: AbortSignal },
): Promise<Socket> {
  if (!options.tls) return ready(connectTcp({ host, port }), 'connect', options.stop);
  const socket = connectTls({ ...tlsOptions(host), port, ...(options.alpn ? { ALPNProtocols: [options.alpn] } : {}) });
  return ready(socket, 'secureConnect', options.stop);
}

/** Goes on with TLS on an open connection. */
export function secure(socket: Socket, host: string, stop: AbortSignal): Promise<Socket> {
  socket.on('error', () => {});
  return ready(connectTls({ ...tlsOptions(host), socket }), 'secureConnect', stop);
}

/** `rejectUnauthorized` is written out because an environment variable changes its default. */
function tlsOptions(host: string): ConnectionOptions {
  return { host, minVersion: 'TLSv1.2', rejectUnauthorized: true, ...(isIP(host) ? {} : { servername: host }) };
}

function ready(socket: Socket, event: 'connect' | 'secureConnect', stop: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const settle = (error?: Error) => {
      clearTimeout(timer);
      stop.removeEventListener('abort', onStop);
      socket.off(event, onReady).off('error', settle).off('close', onClose);
      // The final dot follows the message by itself and must not wait for the other side to confirm that.
      if (!error) return resolve(socket.setNoDelay());
      socket.on('error', () => {}).destroy();
      reject(error);
    };
    const onReady = () => settle();
    const onStop = () => settle(new Error('stopped while connecting'));
    const onClose = () => settle(new Error('the connection was closed'));
    const timer = setTimeout(() => settle(new Error('no connection in time')), CONNECT_TIMEOUT);
    socket.once(event, onReady).once('error', settle).once('close', onClose);
    stop.addEventListener('abort', onStop, { once: true });
    if (stop.aborted) onStop();
  });
}

/** Node puts the reasons of several addresses into `errors` and leaves the message empty. */
export function textOf(error: unknown): string {
  if (error instanceof AggregateError && error.errors.length > 0) return textOf(error.errors[0]);
  return error instanceof Error ? error.message || error.name : String(error);
}
