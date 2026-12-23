import { strict as assert } from 'node:assert';
import { test, TestContext } from 'node:test';
import SftpClient = require('ssh2-sftp-client');
import { connectAndListSftp } from '../src/sftp-api/sftp-api-connect';

const credentials = { host: 'sftp.invalid', port: 22, username: 'test', password: 'test' };
const list = (check?: () => Promise<void>) => connectAndListSftp('test', credentials, '/upload', check);
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const stall = () => new Promise<never>(() => {});

function harness(t: TestContext, connect: (attempt: number) => void | Promise<void>, read?: (attempt: number) => void | Promise<void>) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Math, 'random', () => 0.5);
  const clients: SftpClient[] = [];
  const closed: SftpClient[] = [];
  const destroyed: SftpClient[] = [];
  t.mock.method(SftpClient.prototype, 'connect', async function (this: SftpClient, options: SftpClient.ConnectOptions) {
    assert.equal(options.retries, 0);
    const ssh = (this as SftpClient & { client: { destroy(): void } }).client;
    t.mock.method(ssh, 'destroy', () => destroyed.push(this));
    await connect(clients.push(this));
  });
  t.mock.method(SftpClient.prototype, 'list', async (path: string) => {
    assert.equal(path, '/upload');
    await read?.(clients.length);
    return [{ name: 'stock.csv' }];
  });
  t.mock.method(SftpClient.prototype, 'end', async function (this: SftpClient) {
    closed.push(this);
    return true;
  });
  return { clients, closed, destroyed };
}

test('fresh SSH sessions and exponential jitter after keepalive and directory listing failures', async t => {
  const h = harness(t, n => {
    if (n === 1) throw new Error('getConnection: Keepalive timeout');
  }, n => {
    if (n === 2) throw Object.assign(new Error('list: reset'), { code: 'ECONNRESET' });
  });
  let checks = 0;
  const result = list(async () => { checks++; });
  for (const [attempt, wait] of [2500, 4500].entries()) {
    await flush();
    t.mock.timers.tick(wait - 1);
    await flush();
    assert.equal(h.clients.length, attempt + 1);
    t.mock.timers.tick(1);
  }
  const { entries, client } = await result;
  assert.equal(checks, 2);
  assert.equal(new Set(h.clients).size, 3);
  assert.deepEqual(h.closed, h.clients.slice(0, 2));
  assert.deepEqual(h.destroyed, h.closed);
  assert.equal(client, h.clients[2]);
  assert.equal(entries[0].name, 'stock.csv');
  await client.end();
});

test('a silent SSH channel, stalled listing and stalled cleanup cannot keep retrying forever', async t => {
  const h = harness(t, n => n === 1 ? stall() : undefined, stall);
  t.mock.method(SftpClient.prototype, 'end', stall);
  const rejected = assert.rejects(list(), /SFTP timeout: listado/);
  for (const ms of [75_000, 2500, 90_000, 4500, 90_000]) {
    await flush();
    t.mock.timers.tick(ms);
  }
  await rejected;
  assert.equal(h.clients.length, 3);
  assert.deepEqual(h.destroyed, h.clients);
});

test('do not reconnect after cancellation during backoff', async t => {
  const h = harness(t, () => { throw new Error('getConnection: Unexpected close event'); });
  const rejected = assert.rejects(list(async () => { throw new Error('cancelled'); }), /cancelled/);
  await flush();
  t.mock.timers.tick(2500);
  await rejected;
  assert.equal(h.clients.length, 1);
  assert.deepEqual(h.closed, h.clients);
});

for (const failure of ['All configured authentication methods failed', 'Permission denied', 'No such file', 'Unknown error']) {
  test(`fail once on ${failure}`, async t => {
    const h = harness(t, () => { throw new Error(failure); });
    await assert.rejects(list(), { message: failure });
    assert.equal(h.clients.length, 1);
    assert.deepEqual(h.closed, h.clients);
  });
}
