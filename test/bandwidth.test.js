import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enforceBandwidthPolicy, BANDWIDTH_LIMIT_BYTES, BANDWIDTH_THROTTLE_RATE } from '../bandwidth.js';

test('BANDWIDTH_LIMIT_BYTES defaults to 100 GiB', () => {
  if (!process.env.BANDWIDTH_LIMIT_BYTES) {
    assert.equal(BANDWIDTH_LIMIT_BYTES, 100 * 1024 * 1024 * 1024);
  }
});

test('BANDWIDTH_THROTTLE_RATE defaults to 10mbit', () => {
  if (!process.env.BANDWIDTH_THROTTLE_RATE) {
    assert.equal(BANDWIDTH_THROTTLE_RATE, '10mbit');
  }
});

function makePeer(overrides = {}) {
  return {
    _id: 'test-peer',
    bandwidthRxBytes: 0,
    bandwidthTxBytes: 0,
    bandwidthLastRxBytes: 0,
    bandwidthLastTxBytes: 0,
    bandwidthThrottledAt: undefined,
    ...overrides,
  };
}

test('enforceBandwidthPolicy accumulates rx and tx bytes', async () => {
  const peer = makePeer();
  const result = await enforceBandwidthPolicy(peer, { rxBytes: 500, txBytes: 200 }, { limitBytes: Infinity });
  assert.equal(result.rxBytes, 500);
  assert.equal(result.txBytes, 200);
  assert.equal(result.totalBytes, 700);
  assert.equal(result.throttled, false);
  assert.equal(result.overLimit, false);
});

test('enforceBandwidthPolicy returns overLimit when total >= limitBytes', async () => {
  const peer = makePeer({ bandwidthRxBytes: 90, bandwidthTxBytes: 10 });
  const result = await enforceBandwidthPolicy(
    peer,
    { rxBytes: 100, txBytes: 10 },
    { limitBytes: 100 }
  );
  assert.ok(result.overLimit);
  assert.ok(result.throttled);
});

test('enforceBandwidthPolicy handles null usage', async () => {
  const peer = makePeer({ bandwidthRxBytes: 300, bandwidthTxBytes: 100 });
  const result = await enforceBandwidthPolicy(peer, null, { limitBytes: Infinity });
  assert.equal(result.rxBytes, 300);
  assert.equal(result.txBytes, 100);
  assert.equal(result.totalBytes, 400);
});

test('enforceBandwidthPolicy handles counter wraparound', async () => {
  const peer = makePeer({ bandwidthRxBytes: 500, bandwidthLastRxBytes: 1000 });
  const result = await enforceBandwidthPolicy(peer, { rxBytes: 50, txBytes: 0 }, { limitBytes: Infinity });
  assert.equal(result.rxBytes, 550);
});

test('enforceBandwidthPolicy updatedPeer has new accounting fields', async () => {
  const peer = makePeer({ bandwidthRxBytes: 100, bandwidthTxBytes: 50 });
  const result = await enforceBandwidthPolicy(peer, { rxBytes: 200, txBytes: 100 }, { limitBytes: Infinity });
  assert.equal(result.updatedPeer.bandwidthRxBytes, result.rxBytes);
  assert.equal(result.updatedPeer.bandwidthTxBytes, result.txBytes);
  assert.equal(result.updatedPeer.bandwidthLastRxBytes, 200);
  assert.equal(result.updatedPeer.bandwidthLastTxBytes, 100);
});
