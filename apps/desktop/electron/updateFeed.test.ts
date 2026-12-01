import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFeedUrl } from './updateFeed.js';

test('a tailnet http feed is accepted and gets a trailing slash', () => {
  assert.equal(parseFeedUrl('http://100.80.0.42:8782'), 'http://100.80.0.42:8782/');
  assert.equal(parseFeedUrl(' http://100.80.0.42:8782/lowscramble/ '), 'http://100.80.0.42:8782/lowscramble/');
  assert.equal(parseFeedUrl('http://lowprime.tail1234.ts.net:8782/'), 'http://lowprime.tail1234.ts.net:8782/');
  assert.equal(parseFeedUrl('http://127.0.0.1:9000/'), 'http://127.0.0.1:9000/');
});

test('plain http to a public host is refused — no downgrade of the update channel', () => {
  assert.equal(parseFeedUrl('http://example.com/updates/'), undefined);
  assert.equal(parseFeedUrl('http://100.63.0.1/'), undefined); // just below 100.64/10
  assert.equal(parseFeedUrl('http://100.128.0.1/'), undefined); // just above it
  assert.equal(parseFeedUrl('http://192.168.1.5/'), undefined); // LAN is not the tailnet
});

test('https anywhere is accepted', () => {
  assert.equal(parseFeedUrl('https://updates.example.com/app'), 'https://updates.example.com/app/');
});

test('junk, credentials, queries and other schemes are refused', () => {
  for (const bad of [undefined, null, 5, '', '   ', 'not a url', 'ftp://100.80.0.42/', 'file:///c:/x',
    'http://user:pw@100.80.0.42/', 'http://100.80.0.42/?x=1', 'http://100.80.0.42/#f', 'http://100.300.1.1/']) {
    assert.equal(parseFeedUrl(bad), undefined, String(bad));
  }
});
