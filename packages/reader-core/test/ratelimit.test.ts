import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '@voice-reader/core';

test('burst capacity allows immediate requests then blocks', () => {
  let now = 0;
  const limiter = new RateLimiter({ default: { capacity: 2, refillPerSec: 1 } }, () => now);
  assert.equal(limiter.tryAcquire('a'), true);
  assert.equal(limiter.tryAcquire('a'), true);
  assert.equal(limiter.tryAcquire('a'), false, 'third request blocked');
  now += 1000; // one token refilled
  assert.equal(limiter.tryAcquire('a'), true);
});

test('keys are independent', () => {
  let now = 0;
  const limiter = new RateLimiter({ default: { capacity: 1, refillPerSec: 0.1 } }, () => now);
  assert.equal(limiter.tryAcquire('a'), true);
  assert.equal(limiter.tryAcquire('b'), true, 'different host unaffected');
});

test('acquire waits for a token', async () => {
  let now = 0;
  const tick = () => {
    now += 100;
  };
  const limiter = new RateLimiter({ default: { capacity: 1, refillPerSec: 10 } }, () => now);
  assert.equal(limiter.tryAcquire('a'), true);
  const timer = setInterval(tick, 10);
  const ok = await limiter.acquire('a', 5000);
  clearInterval(timer);
  assert.equal(ok, true);
});

test('acquire times out when no token becomes available', async () => {
  const limiter = new RateLimiter({ default: { capacity: 0, refillPerSec: 0 } }, () => Date.now());
  const ok = await limiter.acquire('a', 300);
  assert.equal(ok, false);
});
