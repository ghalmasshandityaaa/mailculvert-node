import { domainOf, type File, type Letter, type Mailbox } from './message.js';

const CRLF = '\r\n';
/** RFC 2047 section 2: no line with an encoded word is longer. */
const LINE = 76;
/** Bytes per encoded word, so that the first one also fits behind `Reply-To: `. */
const WORD = 39;

/** The whole message in ASCII. `Bcc` is never in it. */
export function mime(letter: Letter): string {
  const addresses: [string, Mailbox[]][] = [
    ['From', [letter.from]],
    ['Reply-To', letter.replyTo ? [letter.replyTo] : []],
    ['To', letter.to],
    ['Cc', letter.cc],
  ];
  const head = [
    `Date: ${letter.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${letter.id}@${domainOf(letter.from.address)}>`,
    ...addresses
      .filter(([, list]) => list.length > 0)
      .map(([name, list]) => `${name}: ${list.map(headerMailbox).join(`,${CRLF} `)}`),
    mustEncode(letter.subject) ? `Subject: ${encodedWords(letter.subject)}` : fold('Subject', letter.subject),
    ...letter.headers.map(([name, value]) => fold(name, value)),
    'MIME-Version: 1.0',
  ];
  return [...head, content(letter)].join(CRLF) + CRLF;
}

// Header --------------------------------------------------------------------------------

/** A mailbox as a header field has it. */
export function headerMailbox({ name, address }: Mailbox): string {
  if (name === '') return address;
  if (mustEncode(name) || name.length > 60) return `${encodedWords(name)}${CRLF} <${address}>`;
  return `${quoted(name)} <${address}>`;
}

function quoted(text: string): string {
  return `"${text.replace(/["\\]/g, '\\$&')}"`;
}

/** Also what a reader would not give back as it was. */
function mustEncode(text: string): boolean {
  return /[^\x20-\x7e]|=\?|^ | $/.test(text);
}

function encodedWords(text: string): string {
  const words: string[] = [];
  let word = '';
  for (const character of text) {
    if (Buffer.byteLength(word + character) > WORD) {
      words.push(word);
      word = '';
    }
    word += character;
  }
  words.push(word);
  return words.map((one) => `=?UTF-8?B?${Buffer.from(one).toString('base64')}?=`).join(`${CRLF} `);
}

/** Breaks lines in front of a space, which stays. */
function fold(name: string, value: string): string {
  const lines: string[] = [];
  let line = `${name}:`;
  let isBreakable = false;
  for (const word of value.split(' ')) {
    if (isBreakable && word !== '' && line.length + 1 + word.length > LINE) {
      lines.push(line);
      line = '';
      isBreakable = false;
    }
    line += ` ${word}`;
    isBreakable ||= word !== '';
  }
  return [...lines, line].join(CRLF);
}

// Content -------------------------------------------------------------------------------

/** The header fields of a part, an empty line and its body, without a line end. */
function content(letter: Letter): string {
  const texts: string[] = [];
  if (letter.text !== undefined) texts.push(textPart('plain', letter.text));
  if (letter.html !== undefined) texts.push(textPart('html', letter.html));
  let root = texts[0]!;
  let type = letter.text === undefined ? 'text/html' : 'text/plain';
  if (texts.length > 1) {
    type = 'multipart/alternative';
    root = multipart('alternative', letter.id, texts);
  }
  const inline = letter.attachments.filter((file) => file.contentId !== undefined);
  const others = letter.attachments.filter((file) => file.contentId === undefined);
  if (inline.length > 0) root = multipart('related', letter.id, [root, ...inline.map(filePart)], type);
  if (others.length > 0) root = multipart('mixed', letter.id, [root, ...others.map(filePart)]);
  return root;
}

/** No part can contain the boundary: every body is base64, which has no hyphen. */
function multipart(kind: string, id: string, parts: string[], type?: string): string {
  const boundary = `${kind}-${id}`;
  const parameters = [...(type ? [`type="${type}"`] : []), `boundary="${boundary}"`];
  return [
    `Content-Type: multipart/${kind};${CRLF} ${parameters.join(`;${CRLF} `)}`,
    '',
    ...parts.flatMap((part) => [`--${boundary}`, part]),
    `--${boundary}--`,
  ].join(CRLF);
}

function textPart(kind: string, text: string): string {
  // RFC 2045 section 6.8: lines of text end with CRLF before they are encoded.
  const canonical = text.replace(/\r\n|\r|\n/g, CRLF);
  return part([`Content-Type: text/${kind}; charset=utf-8`], Buffer.from(canonical));
}

function filePart(file: File): string {
  const kind = file.contentId === undefined ? 'attachment' : 'inline';
  const name = /^[\x20-\x7e]*$/.test(file.filename)
    ? `filename=${quoted(file.filename)}`
    : `filename*=UTF-8''${percentEncoded(file.filename)}`;
  const head = [`Content-Type: ${file.contentType}`, `Content-Disposition: ${kind};${CRLF} ${name}`];
  if (file.contentId !== undefined) head.push(`Content-ID: <${file.contentId}>`);
  return part(head, file.content);
}

/** RFC 2231 section 7. Only letters, digits, `-`, `.` and `_` stay. */
function percentEncoded(text: string): string {
  return encodeURIComponent(text.toWellFormed()).replace(
    /[!'()*~]/g,
    (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function part(head: string[], body: Buffer): string {
  const lines = body.toString('base64').match(/.{1,76}/g) ?? [];
  return [...head, 'Content-Transfer-Encoding: base64', '', ...lines].join(CRLF);
}
