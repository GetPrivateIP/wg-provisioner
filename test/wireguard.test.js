import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildConfigFile, normalizeThrottleRate, allocateIps } from '../wireguard.js';

test('buildConfigFile embeds all fields correctly', () => {
  const cfg = buildConfigFile({
    clientPrivateKey: 'FAKE_PRIVATE_KEY',
    clientTunnelIp: '10.10.0.5',
    serverPublicKey: 'FAKE_SERVER_PUBLIC_KEY',
    serverEndpoint: 'vpn.example.com:51820',
  });
  assert.match(cfg, /PrivateKey = FAKE_PRIVATE_KEY/);
  assert.match(cfg, /Address = 10\.10\.0\.5\/32/);
  assert.match(cfg, /PublicKey = FAKE_SERVER_PUBLIC_KEY/);
  assert.match(cfg, /Endpoint = vpn\.example\.com:51820/);
  assert.match(cfg, /AllowedIPs = 0\.0\.0\.0\/0, ::\/0/);
  assert.match(cfg, /PersistentKeepalive = 25/);
});

test('buildConfigFile does not contain server private key', () => {
  const cfg = buildConfigFile({
    clientPrivateKey: 'CLIENT_PRIV',
    clientTunnelIp: '10.10.0.2',
    serverPublicKey: 'SERVER_PUB',
    serverEndpoint: 'vpn.example.com:51820',
  });
  const lines = cfg.split('\n').filter(l => l.includes('PrivateKey'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /CLIENT_PRIV/);
});

test('normalizeThrottleRate accepts mbit variants', () => {
  assert.equal(normalizeThrottleRate('10mbit'), '10mbit');
  assert.equal(normalizeThrottleRate('10mbps'), '10mbit');
  assert.equal(normalizeThrottleRate('10mb'), '10mbit');
  assert.equal(normalizeThrottleRate('10m'), '10mbit');
});

test('normalizeThrottleRate accepts gbit variants', () => {
  assert.equal(normalizeThrottleRate('1gbit'), '1gbit');
  assert.equal(normalizeThrottleRate('1gbps'), '1gbit');
  assert.equal(normalizeThrottleRate('1g'), '1gbit');
});

test('normalizeThrottleRate accepts kbit variants', () => {
  assert.equal(normalizeThrottleRate('512kbit'), '512kbit');
  assert.equal(normalizeThrottleRate('512kbps'), '512kbit');
});

test('normalizeThrottleRate throws on invalid input', () => {
  assert.throws(() => normalizeThrottleRate('fast'), /Invalid throttle rate/);
  assert.throws(() => normalizeThrottleRate(''), /Invalid throttle rate/);
  assert.throws(() => normalizeThrottleRate('10'), /Invalid throttle rate/);
});

test('allocateIps returns first available public IP', async () => {
  const pool = ['1.2.3.4', '1.2.3.5', '1.2.3.6'];
  const taken = new Set(['1.2.3.4']);
  const { publicIp, internalIp } = await allocateIps({
    pool,
    isIpTaken: async (ip) => taken.has(ip),
  });
  assert.equal(publicIp, '1.2.3.5');
  assert.match(internalIp, /^10\.10\.0\.\d+$/);
  const last = Number(internalIp.split('.').at(-1));
  assert.ok(last >= 2 && last <= 254);
});

test('allocateIps skips taken tunnel IPs', async () => {
  const pool = ['1.2.3.4'];
  const taken = new Set(['10.10.0.2', '10.10.0.3']);
  const { publicIp, internalIp } = await allocateIps({
    pool,
    isIpTaken: async (ip) => taken.has(ip),
  });
  assert.equal(publicIp, '1.2.3.4');
  assert.equal(internalIp, '10.10.0.4');
});

test('allocateIps throws when public pool is exhausted', async () => {
  await assert.rejects(
    allocateIps({ pool: ['1.2.3.4', '1.2.3.5'], isIpTaken: async () => true }),
    /No available public IPs/
  );
});

test('allocateIps throws when tunnel range is exhausted', async () => {
  const taken = new Set(Array.from({ length: 253 }, (_, i) => `10.10.0.${i + 2}`));
  await assert.rejects(
    allocateIps({ pool: ['1.2.3.4'], isIpTaken: async (ip) => taken.has(ip) }),
    /No tunnel IPs available/
  );
});
