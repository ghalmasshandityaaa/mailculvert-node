/** One application of `processes.test.mts`. Sends to the first argument's server and prints what became of each message. */

import { Mailculvert, MailculvertError } from 'mailculvert';

import { open, type Place } from './databases.mts';
import { brevo, MESSAGE } from './support.mts';

export interface Work {
  place: Place;
  url: string;
  messages: number;
  max: number;
  timeout?: number;
  idempotencyKey?: string;
}

const { place, url, messages, max, timeout = 60_000, idempotencyKey } = JSON.parse(process.argv[2]!) as Work;
const { store, close } = open(place);
const mailculvert = new Mailculvert({ accounts: [brevo(url, { limits: [{ max, per: '24h' }] })], store, timeout });
const one = () =>
  mailculvert.send({ ...MESSAGE, idempotencyKey }).then(
    () => 'accepted',
    // Nobody expects a `store` error here, so it says what happened.
    (error: unknown) => (error instanceof MailculvertError && error.code !== 'store' ? error.code : String(error)),
  );
console.log(JSON.stringify(await Promise.all(Array.from({ length: messages }, one))));
await close();
