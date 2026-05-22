import { autoProvisionVPN } from '../wireguard.js';

const pool = (process.env.GRE_PUBLIC_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
if (pool.length === 0) {
  console.error('GRE_PUBLIC_IPS is required (comma-separated list of public IPs)');
  process.exit(1);
}

// Production should back this with a DB that has a unique constraint on the IP field.
// MongoDB example: findOneAndUpdate with a unique sparse index on dedicatedIpAddress / wgPeerAddress.
const takenIps = new Set();
const isIpTaken = (ip) => takenIps.has(ip);

const result = await autoProvisionVPN(
  { _id: 'peer-001' },
  {
    pool,
    isIpTaken,
    saveCallback: async (peer) => {
      takenIps.add(peer.dedicatedIpAddress);
      takenIps.add(peer.wgPeerAddress);
      console.log('Provisioned:', {
        peerId: peer._id,
        publicIp: peer.dedicatedIpAddress,
        internalIp: peer.wgPeerAddress,
        publicKey: peer.wgPeerPublicKey,
        status: peer.primaryIpv4Status,
      });
    },
  }
);

console.log('\n--- WireGuard client config ---\n');
console.log(result.configFileContent);
