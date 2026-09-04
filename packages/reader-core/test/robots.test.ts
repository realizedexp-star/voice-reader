import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPathAllowed, parseRobotsTxt } from '@voice-reader/core';

const RR_ROBOTS = `User-agent: *
Disallow: /fiction/chapter/*/vote
Disallow: /fictions/review/
Disallow: /forums/report/*
Disallow: /report/*

User-agent: GPTBot
Disallow: /
`;

const NF_ROBOTS = `User-agent: *
Content-Signal: search=yes,ai-train=no,use=reference
`;

test('parses royalroad robots and allows chapter pages', () => {
  const parsed = parseRobotsTxt(RR_ROBOTS, 'www.royalroad.com');
  assert.equal(parsed.rules.length, 2);
  assert.ok(isPathAllowed(parsed, '/fiction/106438/x/chapter/2075134/y', 'VoiceReaderApp'));
  assert.ok(!isPathAllowed(parsed, '/fiction/chapter/5/vote', 'VoiceReaderApp'));
  assert.ok(!isPathAllowed(parsed, '/report/chapter/2075134', 'VoiceReaderApp'));
});

test('honors specific user-agent groups', () => {
  const parsed = parseRobotsTxt(RR_ROBOTS, 'www.royalroad.com');
  assert.ok(!isPathAllowed(parsed, '/anything', 'GPTBot'));
  assert.ok(isPathAllowed(parsed, '/anything', 'VoiceReaderApp'));
});

test('content signals parsed from NovelPhoenix robots', () => {
  const parsed = parseRobotsTxt(NF_ROBOTS, 'novelphoenix.com');
  assert.equal(parsed.contentSignals.aiTrain, false);
  assert.equal(parsed.contentSignals.use, 'reference');
});

test('no rules means everything allowed', () => {
  const parsed = parseRobotsTxt('', 'example.com');
  assert.ok(isPathAllowed(parsed, '/', 'VoiceReaderApp'));
});

test('disallow / blocks everything', () => {
  const parsed = parseRobotsTxt('User-agent: *\nDisallow: /', 'example.com');
  assert.ok(!isPathAllowed(parsed, '/any/path', 'VoiceReaderApp'));
});
