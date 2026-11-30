// Run with `npm test` (node --test). Opened from Amashuri's check-in / check-out button.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amashuriOrigin, intentStep, readIntent, reportToAmashuri, withoutIntent } from '../src/clock/amashuriIntent.ts';

test('reads the wish and who sent it; anything else is ignored', () => {
  assert.deepEqual(readIntent('?do=in&from=amashuri'), { intent: 'in', fromAmashuri: true });
  assert.deepEqual(readIntent('?do=out'), { intent: 'out', fromAmashuri: false });
  assert.deepEqual(readIntent('?do=delete&from=elsewhere'), { intent: null, fromAmashuri: false });
  assert.deepEqual(readIntent(''), { intent: null, fromAmashuri: false });
});

test('drops do/from from the address but keeps the rest', () => {
  assert.equal(withoutIntent('/c/nga', '?do=in&from=amashuri'), '/c/nga');
  assert.equal(withoutIntent('/c/nga', '?h=abc&do=out', '#x'), '/c/nga?h=abc#x');
});

test('taps only when the day allows it and the location is good; check-out still asks', () => {
  assert.equal(intentStep('in', { next: 'check_in' }, true), 'punch');
  assert.equal(intentStep('in', { next: 'check_in' }, false), 'wait');
  assert.equal(intentStep('in', { next: 'check_out' }, true), 'drop');
  assert.equal(intentStep('in', { next: 'closed' }, true), 'drop');
  assert.equal(intentStep('out', { next: 'check_out' }, true), 'confirm-out');
  assert.equal(intentStep('out', { next: 'check_out', checkoutOpensAt: '08:42' }, true), 'drop');
  assert.equal(intentStep('out', { next: 'check_out' }, false), 'wait');
  assert.equal(intentStep('out', { next: 'done' }, true), 'drop');
});

test("tells only Amashuri's own origin, taken from the profile link", () => {
  assert.equal(amashuriOrigin('https://mis.amashuri.com/profile#staff-attendance'), 'https://mis.amashuri.com');
  assert.equal(amashuriOrigin('http://localhost:5173/profile'), 'http://localhost:5173');
  assert.equal(amashuriOrigin('http://evil.example/profile'), null);
  assert.equal(amashuriOrigin('not a url'), null);
  const calls: unknown[][] = [];
  const opener = { postMessage: (...a: unknown[]) => calls.push(a) } as unknown as Window;
  assert.equal(reportToAmashuri(opener, 'https://mis.amashuri.com', { action: 'check_in', at: '07:42', status: 'present' }), true);
  assert.deepEqual(calls[0], [{ type: 'amashuri:clock', action: 'check_in', at: '07:42', status: 'present' }, 'https://mis.amashuri.com']);
  assert.equal(reportToAmashuri(null, 'https://mis.amashuri.com', { action: 'check_in', at: '07:42', status: 'present' }), false);
  assert.equal(reportToAmashuri(opener, null, { action: 'check_in', at: '07:42', status: 'present' }), false);
});
