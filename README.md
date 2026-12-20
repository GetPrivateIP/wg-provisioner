# wg-provisioner

Production-grade WireGuard VPN provisioning used at [GetPrivateIP](https://getprivateip.com/en), a dedicated-IPv4 VPN over WireGuard hosted in Germany.

## Install

```bash
npm install github:GetPrivateIP/wg-provisioner
```

Requires Node 18+ and an ES module project (`"type": "module"`). See [Requirements](#requirements) for what the Linux host needs, and [`examples/provision.js`](examples/provision.js) for a runnable example. Quick usage is under [API: wireguard.js](#api--wireguardjs).

## About GetPrivateIP

This library is the provisioning core of the [GetPrivateIP](https://getprivateip.com/en) service. It is published under the MIT license so the code that provisions peers, installs per-peer firewall rules and applies bandwidth limits on the servers can be audited. The billing system, customer portal and customer data are not part of this repository.

Don't want to run your own servers? [GetPrivateIP](https://getprivateip.com/en) is the hosted version: a WireGuard VPN with your own dedicated public IPv4 address.

- [Open-source overview](https://getprivateip.com/en/open-source): what is published and what stays private
- [Running a game server, Plex or home lab behind CGNAT](https://getprivateip.com/en/blog/game-server-plex-home-lab-cgnat): why a dedicated public IP matters when your ISP shares one address between customers

## What it does

- Generates WireGuard keypairs on the host via `wg genkey` / `wg pubkey`
- Allocates a dedicated public IP from a GRE pool and a tunnel IP from `10.10.0.0/24`
- Adds peers to `wg0` and persists config atomically with `wg showconf` + rename
- Installs iptables SNAT rules so each peer egresses through its own public IP
- Throttles peers that exceed their bandwidth limit via `tc` HTB classes on `wg0` and `gre1`
- Builds a ready-to-import WireGuard client config file

## Architecture

```
your app
   │
   ├── wireguard.js ──── SSH (or local exec) ──── Linux host
   │                                               ├── wg0
   │                                               ├── gre1
   │                                               └── iptables / tc
   │
   └── bandwidth.js ─── SSH (or local exec) ──── wg show wg0 transfer
```

## Requirements

- Node 18+
- Linux host with `wg0` already configured
- `gre1` interface with public IPs routed to it
- `iptables`, `netfilter-persistent`, `iproute2` (`tc`)

## Environment variables

| Variable | Description | Default |
|---|---|---|
| `HOST_SSH_KEY` | Private key (PEM string) for SSH access to the Linux host | — |
| `HOST_IP` | IP or hostname of the Linux host | — |
| `WG_ENDPOINT` | `host:port` written into generated client configs | `vpn.example.com:51820` |
| `WG_SERVER_PUBLIC_KEY` | Fallback server public key if `wg show wg0 public-key` fails | `<SERVER_PUBLIC_KEY>` |
| `GRE_PUBLIC_IPS` | Comma-separated pool of public IPs available on `gre1` | — |
| `BANDWIDTH_LIMIT_BYTES` | Cumulative RX+TX bytes before throttling kicks in | `107374182400` (100 GiB) |
| `BANDWIDTH_THROTTLE_RATE` | `tc` rate applied once a peer hits the limit | `10mbit` |

## API — wireguard.js

### `autoProvisionVPN(peer, options)` — primary entry point

Allocates IPs, generates a keypair, configures `wg0`, installs SNAT rules, and persists the result via `saveCallback`.

```js
import { autoProvisionVPN } from 'wg-provisioner';

const result = await autoProvisionVPN(
  { _id: 'peer-001' },
  {
    pool: process.env.GRE_PUBLIC_IPS.split(','),
    isIpTaken: async (ip) => db.peers.exists({ $or: [{ dedicatedIpAddress: ip }, { wgPeerAddress: ip }] }),
    saveCallback: async (peer) => db.peers.findOneAndUpdate({ _id: peer._id }, peer, { upsert: true }),
  }
);

// result.configFileContent — ready-to-import WireGuard client config
```

**Params**

| Name | Type | Description |
|---|---|---|
| `peer` | `object` | Existing peer doc. If `dedicatedIpAddress` and `wgPeerAddress` are set, IP allocation is skipped. |
| `options.pool` | `string[]` | Ordered list of public IPs to allocate from. |
| `options.isIpTaken` | `(ip: string) => Promise<boolean>` | Returns `true` if the IP is already assigned. |
| `options.saveCallback` | `(peer: object) => Promise<void>` | Persists the updated peer doc after provisioning succeeds. |

**Returns** the updated peer object with `dedicatedIpAddress`, `wgPeerAddress`, `wgPeerPublicKey`, `wgPeerPrivateKey`, `configFileContent`, and `primaryIpv4Status` set.

---

### Other exports

| Export | Description |
|---|---|
| `allocateIps({ pool, isIpTaken })` | Picks the first available public IP from `pool` and a free `10.10.0.x` tunnel IP. |
| `removePeerFromWireGuard({ publicKey, internalIp, publicIp })` | Removes the peer from `wg0`, deletes SNAT rules, and releases the IP alias on `gre1`. |
| `addPeerToWireGuard({ publicKey, internalIp, publicIp })` | Inverse of remove — re-adds a previously deprovisioned peer. |
| `verifyPeerOnServer(publicKey, expectedIp)` | Reads `wg show wg0 allowed-ips` and confirms the peer and its AllowedIPs are present. |
| `generateKeypair()` | Returns `{ privateKey, publicKey }` generated on the host. |
| `buildConfigFile({ clientPrivateKey, clientTunnelIp, serverPublicKey, serverEndpoint })` | Returns the WireGuard INI config string for the client. |
| `normalizeThrottleRate(rate)` | Normalizes a rate string (e.g. `"50mbps"`) to the `tc` canonical form (`"50mbit"`). |
| `getServerPublicKey()` | Reads the public key from `wg0`; falls back to `WG_SERVER_PUBLIC_KEY`. |

## API — bandwidth.js

```js
import { getPeerBandwidth, enforceBandwidthPolicy } from 'wg-provisioner/bandwidth';
```

### `getPeerBandwidth(publicKey)`

Parses `wg show wg0 transfer` and returns `{ rxBytes, txBytes }` for the given peer public key, or `null` if the peer is not found.

### `enforceBandwidthPolicy(peer, usage, options?)`

Accumulates bandwidth deltas, applies or clears `tc` throttling, and returns the updated peer state.

```js
// Poll loop — run every minute per peer
const usage = await getPeerBandwidth(peer.wgPeerPublicKey);
const { updatedPeer, throttled, totalBytes } = await enforceBandwidthPolicy(peer, usage);
await db.peers.findOneAndUpdate({ _id: peer._id }, updatedPeer);
```

`options.limitBytes` defaults to `BANDWIDTH_LIMIT_BYTES`. `options.throttleRate` defaults to `BANDWIDTH_THROTTLE_RATE`.

Pass `usage = null` to read the current accumulated totals from the peer doc without touching `tc`.

### `applyPeerThrottle({ internalIp, publicIp, rate? })`

Installs HTB classes and `u32` filters on `wg0` and `gre1` that cap the peer to `rate`.

### `clearPeerThrottle({ internalIp })`

Removes the HTB class and filter for the peer from both interfaces.

## Security

### SSH key handling

`HOST_SSH_KEY` is written to a `mkdtemp` directory with mode `0o600` before the SSH client opens. The file is removed on process exit, `SIGTERM`, and `SIGINT`.

### Input validation

`assertSafeIp` and `assertSafePublicKey` validate against strict regexes and throw before any shell command is constructed. An invalid IP or WireGuard public key will never reach a `runHostCommand` call.

### Allocation safety

`allocateIps` is not atomic. Two concurrent provisioning requests can race and pick the same IP. Back `isIpTaken` with a unique database constraint — for example, a MongoDB `findOneAndUpdate` with a unique sparse index on both `dedicatedIpAddress` and `wgPeerAddress` — so the DB rejects the second writer even if both passed the `isIpTaken` check simultaneously.

## License

MIT
