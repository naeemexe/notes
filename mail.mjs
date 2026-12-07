// Sends plain-text email over SMTP. Zero dependencies: node:net + node:tls.
// Settings (in .env): SMTP_USER, SMTP_PASS, and optionally SMTP_HOST (default smtp.gmail.com),
// SMTP_PORT (465 = TLS from the start, 587 = STARTTLS; default 465), MAIL_FROM (default SMTP_USER).
// For Gmail, SMTP_PASS is an app password (Google Account → Security → App passwords), not the real password.
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';

const TIMEOUT_MS = 20000;

export const mailConfigured = () => !!(process.env.SMTP_USER && process.env.SMTP_PASS);

/** Reads SMTP replies (one or more "NNN-text" lines ending with "NNN text") from a socket. */
function replies(sock) {
  let buf = '';
  const waiting = [];
  let failed = null;
  const pump = () => {
    while (waiting.length) {
      const lines = buf.split('\r\n');
      const end = lines.findIndex((l, i) => i < lines.length - 1 && /^\d{3}(?: |$)/.test(l));
      if (end < 0) return;
      buf = lines.slice(end + 1).join('\r\n');
      waiting.shift().resolve({ code: Number(lines[end].slice(0, 3)), text: lines.slice(0, end + 1).join('\n') });
    }
  };
  const fail = (e) => { failed = e; while (waiting.length) waiting.shift().reject(e); };
  sock.setEncoding('utf8');
  sock.on('data', (d) => { buf += d; pump(); });
  sock.on('error', fail);
  sock.on('close', () => fail(new Error('SMTP connection closed')));
  sock.setTimeout(TIMEOUT_MS, () => sock.destroy(new Error('SMTP timed out')));
  return () => new Promise((resolve, reject) => {
    if (failed) return reject(failed);
    waiting.push({ resolve, reject });
    pump();
  });
}

const headerSafe = (s) => String(s).replace(/[\r\n]+/g, ' ');
// Non-ASCII header text as an RFC 2047 encoded word.
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

/** @param {{ to: string, subject: string, text: string, fromName?: string }} m */
export async function sendMail({ to, subject, text, fromName = 'Notes' }) {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = Number(process.env.SMTP_PORT || 465);
  const user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
  const from = process.env.MAIL_FROM || user;
  if (!user || !pass) throw new Error('SMTP is not configured');

  let sock = port === 465 ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
  let next = replies(sock);
  const expect = async (ok) => {
    const r = await next();
    if (!ok.includes(r.code)) throw new Error(`SMTP: ${r.text}`);
    return r;
  };
  const cmd = (line, ok) => { sock.write(`${line}\r\n`); return expect(ok); };

  try {
    await expect([220]);
    const ehlo = await cmd('EHLO notes', [250]);
    if (port !== 465) {
      if (!/STARTTLS/i.test(ehlo.text)) throw new Error('SMTP server does not offer STARTTLS');
      await cmd('STARTTLS', [220]);
      sock.removeAllListeners('data'); sock.removeAllListeners('close'); sock.removeAllListeners('error');
      sock = tls.connect({ socket: sock, servername: host });
      next = replies(sock);
      await cmd('EHLO notes', [250]);
    }
    await cmd('AUTH LOGIN', [334]);
    await cmd(Buffer.from(user).toString('base64'), [334]);
    await cmd(Buffer.from(pass).toString('base64'), [235]);
    await cmd(`MAIL FROM:<${headerSafe(from)}>`, [250]);
    await cmd(`RCPT TO:<${headerSafe(to)}>`, [250, 251]);
    await cmd('DATA', [354]);
    const domain = from.split('@')[1] || 'localhost';
    const body = [
      `From: ${encodeHeader(headerSafe(fromName))} <${headerSafe(from)}>`,
      `To: <${headerSafe(to)}>`,
      `Subject: ${encodeHeader(headerSafe(subject))}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${domain}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(text).toString('base64').replace(/.{76}/g, '$&\r\n'),
    ].join('\r\n');
    sock.write(`${body}\r\n.\r\n`);
    await expect([250]);
    sock.write('QUIT\r\n');
  } finally {
    setTimeout(() => sock.destroy(), 1000).unref();
  }
}
