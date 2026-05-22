import { runHostCommand } from './_host.js';

function assertSafeIp(ip, label) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip || ''))) {
    throw new Error(`Invalid ${label}`);
  }
}

function assertSafePublicKey(key) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(String(key || ''))) {
    throw new Error('Invalid WireGuard public key');
  }
}

export function normalizeThrottleRate(rate) {
  const raw = String(rate || '').trim().toLowerCase();
  const match = raw.match(/^(\d+)\s*(b|bit|bps|k|kb|kbit|kbps|m|mb|mbit|mbps|g|gb|gbit|gbps)$/);
  if (!match) {
    throw new Error('Invalid throttle rate');
  }
  const [, amount, unit] = match;
  const normalizedUnit = {
    b: 'bit', bit: 'bit', bps: 'bit',
    k: 'kbit', kb: 'kbit', kbit: 'kbit', kbps: 'kbit',
    m: 'mbit', mb: 'mbit', mbit: 'mbit', mbps: 'mbit',
    g: 'gbit', gb: 'gbit', gbit: 'gbit', gbps: 'gbit',
  }[unit];
  return `${amount}${normalizedUnit}`;
}

export async function generateKeypair() {
  const { stdout: privateKey } = await runHostCommand('wg genkey');
  const trimmedPrivate = privateKey.trim();
  const { stdout: publicKey } = await runHostCommand(`echo "${trimmedPrivate}" | wg pubkey`);
  return { privateKey: trimmedPrivate, publicKey: publicKey.trim() };
}

export async function getServerPublicKey() {
  try {
    const { stdout } = await runHostCommand('wg show wg0 public-key');
    return stdout.trim();
  } catch {
    return process.env.WG_SERVER_PUBLIC_KEY || '<SERVER_PUBLIC_KEY>';
  }
}

export function buildConfigFile({ clientPrivateKey, clientTunnelIp, serverPublicKey, serverEndpoint }) {
  return `[Interface]
PrivateKey = ${clientPrivateKey}
Address = ${clientTunnelIp}/32
DNS = 1.1.1.1, 8.8.8.8
MTU = 1280

[Peer]
PublicKey = ${serverPublicKey}
Endpoint = ${serverEndpoint}
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25`;
}

export async function allocateIps({ pool, isIpTaken }) {
  let publicIp = null;
  for (const ip of pool) {
    if (!await isIpTaken(ip)) {
      publicIp = ip;
      break;
    }
  }
  if (!publicIp) throw new Error('No available public IPs in pool');

  for (let i = 2; i <= 254; i++) {
    const candidate = `10.10.0.${i}`;
    if (!await isIpTaken(candidate)) {
      return { publicIp, internalIp: candidate };
    }
  }
  throw new Error('No tunnel IPs available in 10.10.0.0/24');
}

async function persistWireGuardConfig() {
  // Atomic write: temp file + rename so a crash mid-write can't leave a zero-byte wg0.conf.
  const tmp = '/etc/wireguard/wg0.conf.new';
  try {
    await runHostCommand(`wg showconf wg0 > ${tmp} && mv -f ${tmp} /etc/wireguard/wg0.conf`);
    console.log('[WG] wg0.conf persisted atomically');
  } catch (e) {
    console.error('[WG] wg0.conf persist failed, peers will be lost on restart:', e.message);
    throw e;
  }
}

export async function autoProvisionVPN(peer, { pool, isIpTaken, saveCallback }) {
  let publicIp = peer.dedicatedIpAddress;
  let internalIp = peer.wgPeerAddress;
  if (!publicIp || !internalIp) {
    ({ publicIp, internalIp } = await allocateIps({ pool, isIpTaken }));
  }

  const { privateKey, publicKey } = await generateKeypair();
  assertSafePublicKey(publicKey);
  const serverPublicKey = await getServerPublicKey();

  console.log(`[WG] Provisioning peer: publicKey=${publicKey} internalIp=${internalIp} publicIp=${publicIp}`);

  await runHostCommand(`wg set wg0 peer ${publicKey} allowed-ips ${internalIp}/32`);
  await persistWireGuardConfig();

  const peerVerified = await verifyPeerOnServer(publicKey, internalIp);
  if (!peerVerified) {
    throw new Error(`[WG] Peer verification failed after wg set: publicKey=${publicKey} internalIp=${internalIp}`);
  }

  await runHostCommand(`ip addr add ${publicIp}/32 dev gre1 2>/dev/null || true`);
  await runHostCommand(`iptables -A FORWARD -i wg0 -o gre1 -j ACCEPT 2>/dev/null || true`);
  await runHostCommand(`iptables -A FORWARD -i gre1 -o wg0 -m state --state RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || true`);
  await runHostCommand(`iptables -t nat -I POSTROUTING 1 -s ${internalIp}/32 -o gre1 -j SNAT --to-source ${publicIp}`);

  try {
    await runHostCommand('netfilter-persistent save');
  } catch (e) {
    console.warn('[WG] netfilter-persistent save failed, ignoring', e.message);
  }

  const configText = buildConfigFile({
    clientPrivateKey: privateKey,
    clientTunnelIp: internalIp,
    serverPublicKey,
    serverEndpoint: process.env.WG_ENDPOINT || 'wg1.getprivateip.com:51820',
  });

  const { encrypt } = await import('./crypto.js');
  const updated = {
    ...peer,
    dedicatedIpAddress: publicIp,
    wgPeerAddress: internalIp,
    wgPeerPublicKey: publicKey,
    wgPeerPrivateKeyEncrypted: encrypt(privateKey),
    configFileContent: encrypt(configText),
    primaryIpv4Status: 'assigned',
    primaryIpv4ProvisioningMode: 'automatic',
    primaryIpv4AssignedAt: new Date(),
  };

  await saveCallback(updated);
  console.log(`[WG] Auto-provisioned: publicKey=${publicKey} publicIp=${publicIp} internalIp=${internalIp}`);
  return updated;
}

export async function removePeerFromWireGuard({ publicKey, internalIp, publicIp }) {
  if (publicKey) {
    assertSafePublicKey(publicKey);
    try {
      await runHostCommand(`wg set wg0 peer ${publicKey} remove`);
      await persistWireGuardConfig();
      console.log(`[WG] Removed peer ${publicKey} and persisted wg0.conf`);
    } catch (e) {
      console.error(`[WG] Failed to remove peer ${publicKey}:`, e.message);
    }
  }
  try {
    if (internalIp && publicIp) await runHostCommand(`iptables -t nat -D POSTROUTING -s ${internalIp}/32 -o gre1 -j SNAT --to-source ${publicIp}`);
  } catch (e) {
    console.error(`[WG] Failed to remove SNAT rule for ${internalIp}:`, e.message);
  }
  try {
    if (publicIp) await runHostCommand(`ip addr del ${publicIp}/32 dev gre1 2>/dev/null || true`);
  } catch (e) {
    console.error(`[WG] Failed to remove IP alias ${publicIp}:`, e.message);
  }
  try {
    await runHostCommand('netfilter-persistent save');
  } catch (e) {
    console.warn('[WG] netfilter-persistent save failed, ignoring', e.message);
  }
}

export async function addPeerToWireGuard({ publicKey, internalIp, publicIp }) {
  try {
    if (publicKey && internalIp) {
      assertSafePublicKey(publicKey);
      await runHostCommand(`wg set wg0 peer ${publicKey} allowed-ips ${internalIp}/32`);
      await persistWireGuardConfig();
      console.log(`[WG] Added peer ${publicKey} (${internalIp}) and persisted wg0.conf`);
    }
    if (publicIp) await runHostCommand(`ip addr add ${publicIp}/32 dev gre1 2>/dev/null || true`);
    if (internalIp && publicIp) await runHostCommand(`iptables -t nat -I POSTROUTING 1 -s ${internalIp}/32 -o gre1 -j SNAT --to-source ${publicIp}`);
    await runHostCommand('netfilter-persistent save');
  } catch (e) {
    console.error(`[WG] Failed to add peer/rules for ${internalIp}:`, e.message);
    throw e;
  }
}

export async function verifyPeerOnServer(publicKey, expectedIp) {
  try {
    const { stdout } = await runHostCommand('wg show wg0 allowed-ips');
    const lines = stdout.trim().split('\n');
    for (const line of lines) {
      const [pk, ...ips] = line.trim().split(/\s+/);
      if (pk === publicKey) {
        if (expectedIp) {
          const match = ips.some(ip => ip === `${expectedIp}/32` || ip === expectedIp);
          if (!match) {
            console.error(`[WG] Peer ${publicKey} found but AllowedIPs mismatch: expected ${expectedIp}/32, got ${ips.join(', ')}`);
            return false;
          }
        }
        return true;
      }
    }
    console.error(`[WG] Peer ${publicKey} not found in wg show wg0 allowed-ips`);
    return false;
  } catch (e) {
    console.error('[WG] verifyPeerOnServer failed:', e.message);
    return false;
  }
}
