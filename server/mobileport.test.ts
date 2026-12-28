// The phone listener's port: held by systemd on a server (deploy/taskdesk-phone.socket), taken as the fd named `phone`,
// and a port another process holds ends the service there instead of leaving it running without its phone listener.
// scans: deploy/taskdesk-phone.socket deploy/taskdesk.service
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { listenPhone, mobileListening, phoneBind, PHONE_FD_NAME } from './mobile.ts';
import { until } from './testuntil.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
const listening = (s: net.Server, port: number) => new Promise<void>((resolve) => s.listen(port, '127.0.0.1', () => resolve()));
const get = (port: number) =>
  new Promise<string>((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });

test('the phone port: the fd named phone from systemd, else the port itself', () => {
  assert.deepEqual(phoneBind({ 'taskdesk.socket': 3, phone: 4 }), { fd: 4 });
  assert.deepEqual(phoneBind({ 'taskdesk.socket': 3 }), { fd: null }, 'no phone socket: it binds the port itself');
  assert.deepEqual(phoneBind({}), { fd: null }, 'a computer');
});

test('a phone port another process holds: the log says who to look for, the service runs on', async () => {
  const port = await freePort();
  const other = net.createServer((s) => s.end());
  await listening(other, port);
  const said: string[] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => void said.push(a.join(' '));
  try {
    listenPhone(http.createServer(), { fd: null }, port);
    await until('the listener reports the taken port', () => said.length > 0);
    assert.match(said[0]!, /Another process holds it \(ss -ltnpe/);
    assert.equal(mobileListening(), false);
  } finally {
    console.error = log;
    await new Promise((r) => other.close(r));
  }
});

test('the deploy units: the phone socket is the port the service and the network node use, named as mobile.ts takes it', () => {
  const sock = read('deploy/taskdesk-phone.socket');
  assert.match(sock, /^ListenStream=127\.0\.0\.1:5272$/m, 'loopback only, the default TASKDESK_MOBILE_PORT');
  assert.match(sock, new RegExp(`^FileDescriptorName=${PHONE_FD_NAME}$`, 'm'));
  assert.match(sock, /^Service=taskdesk\.service$/m, 'handed to the service, not to a unit of its own name');
  assert.match(sock, /^WantedBy=sockets\.target$/m);
  const unit = read('deploy/taskdesk.service');
  assert.match(unit, /^Wants=.*\btaskdesk-phone\.socket\b/m);
  assert.match(unit, /^After=.*\btaskdesk-phone\.socket\b/m);
  // install-server.sh writes it at the server's phone port (its sed matches the unit's line), enables it and (re)starts it.
  const sh = read('scripts/install-server.sh');
  const line = sh.split('\n').find((l) => l.includes('"$APP/deploy/taskdesk-phone.socket"') && l.startsWith('sed '));
  assert.ok(line, 'install-server.sh writes the phone socket');
  const cmd = line.replace(/>.*$/, '').replace('$APP', ROOT);
  const written = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', env: { ...process.env, PHONE_PORT: '6272' } });
  assert.equal(written.status, 0, written.stderr);
  assert.match(written.stdout, /^ListenStream=127\.0\.0\.1:6272$/m, 'another phone port is written into the unit');
  assert.match(sh, /^PHONE_PORT="\$\{TASKDESK_MOBILE_PORT:-5272\}"$/m);
  assert.match(sh, /systemctl enable taskdesk\.socket taskdesk-phone\.socket/);
  assert.match(sh, /systemctl start taskdesk-phone\.socket/);
  assert.match(sh, /! systemctl is-active --quiet taskdesk-phone\.socket/, 'an existing server gets it on its next update');
  // The network's node forwards the phones to this same loopback port.
  assert.match(read('scripts/server/mesh.sh'), /--http="\$MOBILE_PORT" "http:\/\/127\.0\.0\.1:\$MOBILE_PORT"/);
});

// A real handover, as systemd does it (LISTEN_PID, LISTEN_FDS, LISTEN_FDNAMES): the listener answers on the fd it was
// given, and a request that came while nothing ran yet waits in the socket and is answered.
const activate = spawnSync('systemd-socket-activate', ['--help'], { encoding: 'utf8' });
test('the phone listener takes the socket systemd hands over by its name', { skip: activate.status !== 0 && 'no systemd-socket-activate here' }, async () => {
  const port = await freePort();
  const code = `
    import http from 'node:http';
    import { listenPhone, phoneBind } from ${JSON.stringify(path.join(ROOT, 'server/mobile.ts'))};
    import { systemdFds } from ${JSON.stringify(path.join(ROOT, 'kit/lib/loopowner.mjs'))};
    const fds = systemdFds();
    const loop = http.createServer((q, r) => r.end('phone listener ' + JSON.stringify(fds) + ' ' + (process.env.LISTEN_FDS ?? 'cleared')));
    listenPhone(loop, phoneBind(fds), ${port});
  `;
  const child = spawn('systemd-socket-activate', ['-l', `127.0.0.1:${port}`, `--fdname=${PHONE_FD_NAME}`, process.execPath, '--import', path.join(ROOT, 'server/testenv.ts'), '--input-type=module', '-e', code], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TASKDESK_REPORT_URL: 'off' },
  });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stderr.on('data', (c) => (out += c));
  try {
    await until('systemd-socket-activate listens', () => /Listening on/.test(out), 10_000, { detail: () => out });
    // The first request starts the process (socket activation) and is answered by it.
    assert.equal(await get(port), `phone listener {"phone":3} cleared`);
    assert.match(out, /systemd socket/);
  } finally {
    child.kill();
  }
});
