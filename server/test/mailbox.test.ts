import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import type { AddressInfo, Server } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { fetchReceipts, loadMailConfig } from '../src/services/mailbox.ts';
import type { MailConfig } from '../src/services/mailbox.ts';
import { fixture } from './helpers.ts';

/**
 * A minimal IMAP server on loopback: just enough of the protocol for a real
 * client to sign in, open a mailbox read-only, search and fetch. It records
 * every command, so the tests can assert that nothing was ever modified.
 */
let running: Server | undefined;
async function fakeImap(messages: Uint8Array[], password = 'app-password'): Promise<{ config: MailConfig; commands: string[] }> {
  const commands: string[] = [];
  const server = createServer((socket) => {
    const send = (text: string) => socket.write(`${text}\r\n`);
    let buffer = '';
    send('* OK [CAPABILITY IMAP4rev1] ready');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (let end = buffer.indexOf('\r\n'); end >= 0; end = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const [tag = '', ...rest] = line.split(' ');
        const command = rest.join(' ');
        commands.push(command);
        const verb = rest[0]?.toUpperCase();
        if (verb === 'CAPABILITY') send('* CAPABILITY IMAP4rev1');
        if (verb === 'LOGIN' && !command.includes(password)) {
          send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          continue;
        }
        if (verb === 'LIST') send('* LIST (\\HasNoChildren) "/" "INBOX"');
        if (verb === 'EXAMINE') {
          send(`* ${messages.length} EXISTS`);
          send('* FLAGS (\\Seen)');
          send('* OK [UIDVALIDITY 1] ok');
          send(`* OK [UIDNEXT ${messages.length + 1}] ok`);
          send(`${tag} OK [READ-ONLY] done`);
          continue;
        }
        if (/^UID SEARCH/i.test(command)) send(`* SEARCH ${messages.map((_m, i) => i + 1).join(' ')}`);
        const fetched = /^UID FETCH (\d+)/i.exec(command);
        if (fetched) {
          const uid = Number(fetched[1]);
          const body = Buffer.from(messages[uid - 1]!);
          const section = /BODY\.PEEK\[\](<\d+)?/i.exec(command)?.[1] ? 'BODY[]<0>' : 'BODY[]';
          socket.write(`* ${uid} FETCH (UID ${uid} ${section} {${body.length}}\r\n`);
          socket.write(body);
          send(')');
        }
        if (verb === 'LOGOUT') send('* BYE bye');
        send(`${tag} OK done`);
        if (verb === 'LOGOUT') socket.end();
      }
    });
  });
  running = server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    commands,
    config: loadMailConfig({ IMAP_HOST: '127.0.0.1', IMAP_PORT: String(port), IMAP_USER: 'alex.sample@example.test', IMAP_PASSWORD: 'app-password' }),
  };
}
afterEach(() => {
  running?.close();
  running = undefined;
});

const flyer = new TextEncoder().encode(
  'From: Metro <news@email.metro.ca>\r\nTo: alex.sample@example.test\r\nSubject: This week\r\nDate: Mon, 05 Oct 2026 10:00:00 +0000\r\n\r\nDeals\r\n',
);

describe('receipt mailbox', () => {
  it('imports receipts, skips flyers, and never changes the mailbox', async () => {
    const db = openDatabase(':memory:');
    const { config, commands } = await fakeImap([fixture('metro-receipt.eml'), flyer]);

    const first = await fetchReceipts(db, config, { days: 30 });
    assert.deepEqual([first.found, first.imported, first.alreadyImported, first.notReceipts], [2, 1, 0, 1]);
    assert.deepEqual([first.unverified, first.failed], [[], []]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get()!['n'], 1);

    const second = await fetchReceipts(db, config, { days: 30 });
    assert.deepEqual([second.imported, second.alreadyImported], [0, 1]);

    assert.ok(commands.some((c) => /^EXAMINE/i.test(c)), 'the mailbox is opened read-only');
    assert.ok(commands.some((c) => /BODY\.PEEK\[\]/i.test(c)), 'messages stay unread');
    assert.ok(commands.some((c) => /SEARCH.*FROM.*transaction-metro\.ca/i.test(c)), 'only receipt senders are searched');
    assert.deepEqual(commands.filter((c) => /\b(SELECT|STORE|EXPUNGE|APPEND|COPY|MOVE|DELETE|CREATE)\b/i.test(c)), []);
  });

  it('a dry run stores nothing', async () => {
    const db = openDatabase(':memory:');
    const { config } = await fakeImap([fixture('metro-receipt.eml')]);
    const result = await fetchReceipts(db, config, { days: 30, dryRun: true });
    assert.equal(result.imported, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get()!['n'], 0);
  });

  it('explains a rejected sign-in without repeating the password', async () => {
    const { config } = await fakeImap([], 'something-else');
    await assert.rejects(fetchReceipts(openDatabase(':memory:'), config, { days: 30 }), (error: Error) => {
      assert.match(error.message, /app password/);
      assert.doesNotMatch(error.message, /app-password/);
      return true;
    });
  });
});

describe('mail settings', () => {
  const base = { IMAP_USER: 'alex.sample@example.test', IMAP_PASSWORD: 'abcd efgh ijkl mnop' };

  it('defaults to Gmail over TLS and accepts an app password as Google displays it', () => {
    const config = loadMailConfig({ ...base, IMAP_HOST: '' });
    assert.deepEqual([config.host, config.port, config.secure, config.mailbox], ['imap.gmail.com', 993, true, 'INBOX']);
    assert.equal(config.password, 'abcdefghijklmnop');
  });

  it('uses TLS for every host that is not this computer', () => {
    assert.equal(loadMailConfig({ ...base, IMAP_HOST: 'mail.example.test' }).secure, true);
    assert.equal(loadMailConfig({ ...base, IMAP_HOST: 'mail.example.test' }).password, base.IMAP_PASSWORD);
    assert.equal(loadMailConfig({ ...base, IMAP_HOST: '127.0.0.1' }).secure, false);
  });

  it('names what is missing and never prints a value', () => {
    assert.throws(() => loadMailConfig({ IMAP_PASSWORD: 'hunter2-secret' }), (error: Error) => {
      assert.match(error.message, /IMAP_USER/);
      assert.doesNotMatch(error.message, /hunter2/);
      return true;
    });
  });
});
