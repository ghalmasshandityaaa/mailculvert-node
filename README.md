# mailculvert

Send email from Node.js through your own free accounts. The library counts what each account has sent, stays below its limits, and goes on with the next account when one is full or fails.

- **No server and no queue.** It runs inside your application and has no dependencies.
- **Limits hold** across processes, restarts and crashes.
- **Nothing is sent twice.** When an answer is lost, the library does not guess: it tells you that the message may have been sent.

> The providers were tested against local servers that answer as documented, not yet against the real services.

## Install

Needs Node.js 22.13 or newer.

```sh
npm install mailculvert
```

## Use

```ts
import { Mailculvert } from 'mailculvert';

const mailculvert = new Mailculvert({
  accounts: [
    { provider: 'gmail', username: config.gmailUser, password: config.gmailAppPassword, from: 'My App <me@gmail.com>' },
    { provider: 'resend', apiKey: config.resendKey, from: 'My App <hi@example.com>' },
  ],
});

await mailculvert.send({ to: 'ann@example.net', subject: 'Hello', text: 'Hi Ann' });
```

The library never reads environment variables or files for its configuration. Your application has its own names for these values and passes them in. A missing, empty or unknown field is an error at once, and names the field.

`require('mailculvert')` works as well.

### Message

| Field | |
|---|---|
| `to`, `cc`, `bcc` | One address or a list, 50 in all. `a@b.c`, `Name <a@b.c>` or `{ name, address }` |
| `subject`, `text`, `html` | `text` or `html` or both |
| `replyTo`, `headers` | |
| `attachments` | `{ filename, content, contentType?, contentId? }`, 25 MB in all. With a `contentId` the HTML can show it: `<img src="cid:logo">` |
| `from` | Only accounts that may send as this address are used |
| `accounts` | Use only the accounts with these names |
| `idempotencyKey` | The same key is sent once within 24 hours. For that time the store keeps the result, with the addresses of the recipients |

`send(message, { signal })` takes an `AbortSignal`. It resolves with `{ id, account, provider, messageId?, accepted, rejected, attempts, duplicate }`. `rejected` lists recipients that the provider refused while it took the others.

`attempts` says how each account that was tried did. Its `outcome` is one of:

| `outcome` | Meaning | The account then |
|---|---|---|
| `accepted` | The provider took the message | |
| `quota`, `throttled`, `auth`, `transient` | Its limit is reached, it was too fast, the credentials are wrong, it cannot be reached or has a problem | rests for a while |
| `deferred` | An SMTP server refuses a recipient for now, for example because its domain was not found or its mailbox is full. Nobody got the message through this account | goes on with other messages |
| `unsuitable` | It cannot send this message | goes on with other messages |
| `rejected` | The message or every recipient is wrong for all accounts | goes on with other messages |
| `unclear` | The answer was lost | goes on with other messages |

### Options

| Option | Default | |
|---|---|---|
| `accounts` | | In order of preference |
| `strategy` | `priority` | `priority`: the order of the list. `round_robin`: the fewest messages in the last 24 hours, divided by `weight`. `least_used`: the most room below the limits |
| `store` | files in `.mailculvert` | See [Stores](#stores) |
| `timeout` | `60_000` | Milliseconds for a whole `send`. A short rate limit is waited for within this time. In the last 5 seconds (or the last half, if that is less) no account gets the message any more |
| `onEvent` | | Is called with `{ type, id, account, provider, outcome, reason, at }`. `type` is `sent`, `attempt_failed`, `account_blocked`, `failed` or `store_error`. Never holds recipients, content or credentials |

### Other calls

- `usage()`: what each account has used, what is left and when it comes back
- `verify()`: signs in to each account and sends nothing

## Providers

The limits are those of the free plans. Set `limits` if yours differ.

| `provider` | Fields | Limits, in recipients |
|---|---|---|
| `gmail` | `username`, `password` (an [app password](https://support.google.com/accounts/answer/185833)) | 500 in 24 hours |
| `resend` | `apiKey` | 100 a day, 3000 a month |
| `brevo` | `apiKey` | 300 in 24 hours |
| `mailjet` | `apiKey`, `secretKey` | 200 in 24 hours, 6000 in 31 days |
| `smtp2go` | `apiKey` | 200 in 24 hours, 1000 in 31 days |
| `mailersend` | `apiKey` | 100 messages a day, 500 a month; at most 10 recipients each |
| `postmark` | `apiKey` (the server token) | 100 in 31 days |
| `mailgun` | `apiKey`, `domain`, `region` (`us` or `eu`) | 100 in 24 hours |
| `sendgrid` | `apiKey`, `region` (`global` or `eu`) | 100 in 24 hours (trial) |
| `smtp` | `host`, `port`, `username`, `password`, `security` | none |

Every account also takes:

| Field | |
|---|---|
| `from` | Required. The sender that the provider has verified |
| `senders` | More addresses, or `@example.com`, that this account may send as |
| `name` | Its name in results, events and the store. Needed when two accounts have the same provider |
| `limits` | `[{ max: 100, per: 'day', count: 'recipients' }]`. `per`: `hour`, `day`, `month` (UTC), `24h`, `31d` (rolling). `count`: `recipients` or `messages`. `[]` for no limit |
| `weight` | For `round_robin` |
| `baseUrl` | For HTTP providers: another scheme and host, for tests and regional hosts |

- **Free hosts often block SMTP** (Render, Railway and others). `gmail` and `smtp` need it, all others use HTTPS.
- For `smtp`, `security` is `tls` (default for port 465) or `starttls` (default otherwise, and required then). `none` works for `localhost` only.
- Mail that you send with the same account from elsewhere is not counted here.
- Brevo takes only [some types of files](https://developers.brevo.com/reference/send-transac-email) and no inline ones. Such a message goes to another account.

## Stores

The store holds the counts of each account. If you use idempotency keys, it also holds a hash of each key and the result of its message, with the addresses of the recipients, for 24 hours. **All applications that use one account must share one store**, or they exceed its limits together.

| Where you run | Store |
|---|---|
| One machine with a disk that stays | Nothing to do: files in `.mailculvert` below the working directory, or `fileStore('/var/lib/my-app/mail')`, or `sqliteStore('/var/lib/my-app/mail.db')` |
| A free host or serverless, whose disk is wiped; several machines | `postgresStore(pool)` or `mysqlStore(pool)` |
| Tests | `memoryStore()`. It forgets everything on a restart |

```ts
import pg from 'pg';
import { Mailculvert, postgresStore } from 'mailculvert';

const store = postgresStore(new pg.Pool({ connectionString: config.databaseUrl }));
const mailculvert = new Mailculvert({ accounts, store });
```

- `postgresStore` takes a `Pool` of `pg`, `mysqlStore` a pool of `mysql2/promise`. Give them the pool and not a connection inside a transaction. They create the table `mailculvert_state` if it is missing; `{ table: 'other_name' }` chooses another name.
- `fileStore` works on **local disks only**, not on network disks (NFS, SMB) or synchronised folders. The directory should belong to the store alone. Several processes, and containers that share a local volume, can use one directory. Keep it out of what your web server publishes.
- When the store cannot be read or written, nothing is sent.
- A store of your own is an object with `load(key)` and `save(key, value, expectedVersion)`; the type `Store` says what they promise.

## Errors

`send` rejects with a `MailculvertError` that has `code`, `message`, `attempts` and sometimes `retryAt`.

| `code` | Meaning | Was it sent? |
|---|---|---|
| `invalid_config`, `invalid_message` | A mistake in the call | no |
| `rejected` | Refused for good, by a provider or by every account | no |
| `quota_exhausted` | Every usable account is at its limit. `retryAt` says when one is free | no |
| `unavailable` | All accounts failed, are blocked or refuse a recipient for now. `retryAt` says when to try again | no |
| `unknown` | The message was handed over and the answer was lost | **maybe**. The library never sends it again by itself |
| `in_progress` | The same idempotency key is being sent now | by the other call |
| `idempotency_conflict` | The same key was used for other content | no |
| `store` | The store cannot be read or written | no |

There is no queue. To send later, use the job system that you have:

```ts
try {
  await mailculvert.send(message);
} catch (error) {
  if (error instanceof MailculvertError && error.retryAt) await jobs.add(message, { runAt: error.retryAt });
  else throw error;
}
```

When you abort the `signal` while nothing was handed over, `send` rejects with the reason of the signal, and nothing was sent. After the hand-over it is `unknown`.

## What is not here

A queue and scheduled retries, templates, bounces and webhooks, OAuth (so no personal Outlook and no Microsoft 365), connection pooling, a dashboard. If you need these, use the Mailculvert gateway, a server of its own.

## License

[Apache-2.0](LICENSE)
