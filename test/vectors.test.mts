/** Runs every file of `conformance/`, whose README says what each field means. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { readOptions } from '../dist/config.js';
import { clean, MailculvertError } from '../dist/errors.js';
import { type Message, readAddress, readMessage, recipientsOf } from '../dist/message.js';
import { mime } from '../dist/mime.js';
import { type Api, type Provider, PROVIDERS, type ProviderName, readAnswer } from '../dist/providers.js';
import * as quota from '../dist/quota.js';
import { requestTo } from '../dist/mailculvert.js';
import { classify, parseReply, sendSmtp } from '../dist/smtp.js';
import { mailServer } from './support.mts';

type Case = Record<string, any>;
const vectors = (name: string) =>
  JSON.parse(readFileSync(new URL(`../conformance/${name}.json`, import.meta.url), 'utf8'));
const each = async (name: string, cases: Case[], check: (one: Case) => void | Promise<void>) =>
  test(name, async (t) => {
    assert.ok(cases.length > 0);
    for (const one of cases) await t.test(one.name ?? JSON.stringify(one.input ?? one), () => check(one));
  });

function messageOf(vector: Case): Message {
  const attachments = vector.attachments?.map(({ content, ...file }: Case) => ({
    ...file,
    content: contentOf(content),
  }));
  return { ...vector, ...(attachments ? { attachments } : {}) } as Message;
}
function contentOf({ text, base64, size }: Case): string | Uint8Array {
  if (text !== undefined) return text;
  return base64 === undefined ? new Uint8Array(size) : Buffer.from(base64, 'base64');
}
const accountOf = (account: any) => readOptions({ accounts: [account] }).accounts[0]!;
const apiOf = (provider: string): Api => (PROVIDERS[provider as ProviderName] as Provider).api!;
const isInvalid = (error: unknown) => error instanceof MailculvertError && error.code === 'invalid_message';

await each('addresses', vectors('addresses'), ({ input, expect, errorMentions }) => {
  if (expect) assert.deepEqual(readAddress(input), expect);
  else assert.throws(() => readAddress(input), new RegExp(errorMentions ?? ''));
});

await each('messages', vectors('messages'), ({ message, valid, recipients }) => {
  if (!valid) return assert.throws(() => readMessage(messageOf(message)), isInvalid);
  const mail = readMessage(messageOf(message));
  if (recipients) assert.deepEqual(recipientsOf(mail), recipients);
});

await each('mime', vectors('mime'), ({ id, now, message, expect }) => {
  const mail = readMessage(messageOf(message));
  assert.equal(mime({ ...mail, from: mail.from!, id, date: new Date(now) }), expect);
});

await each('requests', vectors('requests'), ({ account: options, id, now, message, expect }) => {
  const account = accountOf(options);
  const api = apiOf(options.provider);
  const mail = readMessage(messageOf(message));
  const draft = api.draft({ ...mail, from: mail.from ?? account.from, id, date: new Date(now) }, account);
  if (typeof draft === 'string') return assert.ok(expect.unsuitable, draft);
  const { method, url, headers, body } = requestTo(account, api, { method: 'POST', ...draft });
  if (!expect.multipart) {
    return assert.deepEqual({ method, url, headers, json: JSON.parse(body!) }, expect);
  }
  const { 'content-type': type, ...others } = headers;
  const [, boundary] = /^multipart\/form-data; boundary=(\S+)$/.exec(type!)!;
  assert.deepEqual({ method, url, headers: others, multipart: partsOf(body!, boundary!) }, expect);
});

function partsOf(body: string, boundary: string): Case[] {
  const parts = `\r\n${body}`.split(`\r\n--${boundary}`);
  assert.equal(parts.shift(), '');
  assert.equal(parts.pop(), '--\r\n');
  return parts.map((part) => {
    const [, head, value] = /^\r\n(.*?)\r\n\r\n(.*)$/s.exec(part)!;
    const [, name, filename] = /^Content-Disposition: form-data; name="(\w+)"(?:; filename="([\w.]+)")?$/m.exec(
      head!.replace(/\r/g, ''),
    )!;
    const contentType = /^Content-Type: (.+)$/m.exec(head!)?.[1];
    return { name, ...(filename ? { filename } : {}), ...(contentType ? { contentType } : {}), value };
  });
}

await each('answers', vectors('answers'), ({ provider, recipients, status, headers, body, expect }) => {
  const reply = readAnswer(apiOf(provider), { status, headers, body }, recipients);
  assert.deepEqual(
    {
      outcome: reply.outcome,
      messageId: reply.messageId ?? null,
      retryAfter: reply.retryAfter ?? null,
      rejected: (reply.rejected ?? []).map((one) => one.address),
    },
    expect,
  );
});

await each('probe requests', vectors('probes').requests, ({ account: options, expect }) => {
  const account = accountOf(options);
  const api = apiOf(options.provider);
  const { body, ...request } = requestTo(account, api, api.probe(account));
  assert.deepEqual({ ...request, ...(body === undefined ? {} : { json: JSON.parse(body) }) }, expect);
});

await each('probe answers', vectors('probes').answers, ({ provider, status, headers, body, expect }) => {
  assert.equal(apiOf(provider).probed({ status, headers, body }).ok, expect.ok);
});

await each('smtp', vectors('smtp'), ({ provider, stage, code, enhanced, text, expect }) => {
  assert.equal(classify(provider, stage, { code, enhanced, text }), expect);
});

await each('replies', vectors('replies'), ({ lines, expect }) => {
  assert.deepEqual(parseReply(lines) ?? null, expect);
});

await each('recipients', vectors('recipients'), async ({ provider, replies, expect }) => {
  const reasons = replies.map((one: Case) => [one.code, one.enhanced, one.text].filter(Boolean).join(' '));
  const said = replies.map((one: Case) => `${one.code} ${[one.enhanced, one.text].filter(Boolean).join(' ')}`);
  let asked = 0;
  const { port, commands } = await mailServer({
    script: (command) => (command.startsWith('RCPT') ? said[asked++] : undefined),
  });
  const recipients = replies.map((_: Case, i: number) => `r${i}@example.net`);
  const envelope = { from: 'a@example.com', recipients, mime: 'A: b\r\n\r\n' };
  const server = { host: '127.0.0.1', port, security: 'none' } as const;
  const reply = await sendSmtp(provider, server, envelope, new AbortController().signal);
  const goesOn = expect.outcome === null;
  assert.equal(asked, expect.asked);
  assert.deepEqual([reply.outcome, reply.reason], goesOn ? ['accepted', ''] : [expect.outcome, reasons[expect.by]]);
  assert.deepEqual(
    (reply.rejected ?? []).map((one) => one.address),
    expect.refused.map((i: number) => recipients[i]),
  );
  assert.deepEqual([commands.includes('DATA'), commands.includes('RSET')], [goesOn, !goesOn]);
});

await each('masking', vectors('masking'), ({ account, text, expect }) => {
  assert.equal(clean(text, accountOf(account).secrets), expect);
});

const { reserve, release, usage, blocks, failures } = vectors('quota');

await each('quota: reserve', reserve, ({ limits, state, now, recipients, expect }) => {
  const { limit: _, ...turn } = quota.reserve(limits, state ?? quota.emptyState(), now, recipients) as Case;
  assert.deepEqual(turn, expect);
});

await each('quota: release', release, ({ state, now, reservedAt, recipients, expect }) => {
  assert.deepEqual(quota.release(state, now, reservedAt, recipients), expect.state);
});

await each('quota: usage', usage, ({ limits, state, now, expect }) => {
  assert.deepEqual(
    limits.map((limit: quota.Limit) => quota.usage(limit, state ?? quota.emptyState(), now)),
    expect,
  );
});

await each('quota: blocks', blocks, ({ outcome, failures, retryAfter, expect }) => {
  assert.equal(quota.blockFor(outcome, failures, retryAfter ?? undefined), expect);
});

await each('quota: failures', failures, ({ state, now, reservedAt, recipients, expect, ...failure }) => {
  const taken = { at: reservedAt, recipients };
  const { outcome, reason } = failure;
  const retryAfter = failure.retryAfter ?? undefined;
  const after = quota.block(state ?? quota.emptyState(), now, taken, { outcome, reason, retryAfter });
  assert.deepEqual({ state: after, isQuota: quota.isQuotaBlock(after) }, expect);
});

await each('strategy', vectors('strategy'), ({ strategy, now, accounts, expect }) => {
  const states = accounts.map((account: Case) => ({ account, state: account.state ?? quota.emptyState() }));
  assert.deepEqual(
    quota.inOrder(strategy, states as any, now).map((account: any) => account.name),
    expect,
  );
});
