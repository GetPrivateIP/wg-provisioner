import { runHostCommand } from './_host.js';
import { assertSafeIp, normalizeThrottleRate } from './wireguard.js';

const DEFAULT_BANDWIDTH_LIMIT_BYTES = 100 * 1024 * 1024 * 1024;
const DEFAULT_THROTTLE_RATE = '10mbit';

export const BANDWIDTH_LIMIT_BYTES = Number(process.env.BANDWIDTH_LIMIT_BYTES || DEFAULT_BANDWIDTH_LIMIT_BYTES);
export const BANDWIDTH_THROTTLE_RATE = normalizeThrottleRate(process.env.BANDWIDTH_THROTTLE_RATE || DEFAULT_THROTTLE_RATE);

function classMinorForPeer(internalIp) {
  assertSafeIp(internalIp, 'internal IP');
  const lastOctet = Number(String(internalIp).split('.').at(-1));
  const minor = 1000 + lastOctet;
  return { classId: minor.toString(16), priority: minor };
}

async function ensureTcRoot(dev) {
  // Try replace first (no-op if HTB is already set up). On failure the
  // interface likely has a 'noqueue' qdisc — delete and add fresh.
  try {
    await runHostCommand(`tc qdisc replace dev ${dev} root handle 1: htb default fffe`);
  } catch {
    await runHostCommand(`tc qdisc del dev ${dev} root 2>/dev/null || true`);
    await runHostCommand(`tc qdisc add dev ${dev} root handle 1: htb default fffe`);
  }
  await runHostCommand(`tc class replace dev ${dev} parent 1: classid 1:fffe htb rate 10gbit ceil 10gbit`);
}

export async function applyPeerThrottle({ internalIp, publicIp, rate = BANDWIDTH_THROTTLE_RATE }) {
  assertSafeIp(internalIp, 'internal IP');
  assertSafeIp(publicIp, 'public IP');
  const tcRate = normalizeThrottleRate(rate);
  const { classId, priority } = classMinorForPeer(internalIp);

  await ensureTcRoot('wg0');
  await runHostCommand(`tc class replace dev wg0 parent 1: classid 1:${classId} htb rate ${tcRate} ceil ${tcRate}`);
  await runHostCommand(`tc filter replace dev wg0 protocol ip parent 1: prio ${priority} u32 match ip dst ${internalIp}/32 flowid 1:${classId}`);

  await ensureTcRoot('gre1');
  await runHostCommand(`tc class replace dev gre1 parent 1: classid 1:${classId} htb rate ${tcRate} ceil ${tcRate}`);
  await runHostCommand(`tc filter replace dev gre1 protocol ip parent 1: prio ${priority} u32 match ip src ${publicIp}/32 flowid 1:${classId}`);
}

export async function clearPeerThrottle({ internalIp }) {
  assertSafeIp(internalIp, 'internal IP');
  const { classId, priority } = classMinorForPeer(internalIp);
  for (const dev of ['wg0', 'gre1']) {
    await runHostCommand(`tc filter del dev ${dev} parent 1: protocol ip prio ${priority} 2>/dev/null || true`);
    await runHostCommand(`tc class del dev ${dev} classid 1:${classId} 2>/dev/null || true`);
  }
}

export async function getPeerBandwidth(publicKey) {
  try {
    const { stdout } = await runHostCommand('wg show wg0 transfer');
    for (const line of stdout.trim().split('\n')) {
      const [pk, rx, tx] = line.trim().split(/\s+/);
      if (pk === publicKey) {
        const rxBytes = parseInt(rx, 10);
        const txBytes = parseInt(tx, 10);
        if (!Number.isFinite(rxBytes) || !Number.isFinite(txBytes)) return null;
        return { rxBytes, txBytes };
      }
    }
    return null;
  } catch (err) {
    console.error('[BW] Failed to get bandwidth:', err);
    return null;
  }
}

function counterDelta(current, previous) {
  const cur = Number(current || 0);
  const prev = Number(previous || 0);
  if (!Number.isFinite(cur) || cur < 0) return 0;
  if (!Number.isFinite(prev) || prev < 0) return cur;
  return cur >= prev ? cur - prev : cur;
}

export async function enforceBandwidthPolicy(peer, usage, { limitBytes = BANDWIDTH_LIMIT_BYTES, throttleRate = BANDWIDTH_THROTTLE_RATE } = {}) {
  const effectiveLimitBytes = Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : Infinity;

  if (usage === null) {
    const rxBytes = Number(peer.bandwidthRxBytes || 0);
    const txBytes = Number(peer.bandwidthTxBytes || 0);
    const totalBytes = rxBytes + txBytes;
    return {
      rxBytes, txBytes, totalBytes,
      throttled: Boolean(peer.bandwidthThrottledAt),
      overLimit: totalBytes >= effectiveLimitBytes,
      updatedPeer: { ...peer },
    };
  }

  const rawRx = Number(usage?.rxBytes || 0);
  const rawTx = Number(usage?.txBytes || 0);

  const lastRx = Number(peer.bandwidthLastRxBytes || 0);
  const lastTx = Number(peer.bandwidthLastTxBytes || 0);

  const rxDelta = counterDelta(rawRx, lastRx);
  const txDelta = counterDelta(rawTx, lastTx);

  const rxBytes = Number(peer.bandwidthRxBytes || 0) + rxDelta;
  const txBytes = Number(peer.bandwidthTxBytes || 0) + txDelta;
  const totalBytes = rxBytes + txBytes;
  const shouldThrottle = totalBytes >= effectiveLimitBytes;
  const wasThrottled = Boolean(peer.bandwidthThrottledAt);

  const updatedPeer = {
    ...peer,
    bandwidthRxBytes: rxBytes,
    bandwidthTxBytes: txBytes,
    bandwidthLastRxBytes: rawRx,
    bandwidthLastTxBytes: rawTx,
    bandwidthThrottledAt: shouldThrottle
      ? (peer.bandwidthThrottledAt || new Date())
      : undefined,
  };

  if (shouldThrottle !== wasThrottled && peer.wgPeerAddress && peer.dedicatedIpAddress) {
    try {
      if (shouldThrottle) {
        await applyPeerThrottle({
          internalIp: peer.wgPeerAddress,
          publicIp: peer.dedicatedIpAddress,
          rate: throttleRate,
        });
      } else {
        await clearPeerThrottle({ internalIp: peer.wgPeerAddress });
      }
    } catch (err) {
      console.error('[BW] Failed to enforce bandwidth policy:', err.message);
    }
  }

  return { rxBytes, txBytes, totalBytes, throttled: shouldThrottle, overLimit: shouldThrottle, updatedPeer };
}
