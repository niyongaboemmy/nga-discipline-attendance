// Run with `npm test` (node --test). Phone, tablet or computer: a computer has no GPS, so the check-in
// page offers "Check in with my phone" (QR) at once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFormFactor } from '../src/clock/device.ts';

const UA = {
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  winEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
  linux: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  chromebook: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  ipadAsMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  androidPhone: 'Mozilla/5.0 (Linux; Android 13; TECNO KI5k) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
  androidTablet: 'Mozilla/5.0 (Linux; Android 13; SM-X200) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
};

test('computers are computers (also a touch-screen Windows laptop)', () => {
  assert.equal(classifyFormFactor({ ua: UA.macChrome, maxTouchPoints: 0, screenShort: 900 }), 'desktop');
  assert.equal(classifyFormFactor({ ua: UA.winEdge, maxTouchPoints: 10, screenShort: 1080 }), 'desktop');
  assert.equal(classifyFormFactor({ ua: UA.linux, maxTouchPoints: 0, screenShort: 1080 }), 'desktop');
  assert.equal(classifyFormFactor({ ua: UA.chromebook, maxTouchPoints: 0, screenShort: 768 }), 'desktop');
});

test('phones and tablets are not (an iPad that says Macintosh is a tablet)', () => {
  assert.equal(classifyFormFactor({ ua: UA.iphone, maxTouchPoints: 5, screenShort: 390 }), 'phone');
  assert.equal(classifyFormFactor({ ua: UA.ipadAsMac, maxTouchPoints: 5, screenShort: 820 }), 'tablet');
  assert.equal(classifyFormFactor({ ua: UA.androidPhone, maxTouchPoints: 5, screenShort: 393 }), 'phone');
  assert.equal(classifyFormFactor({ ua: UA.androidTablet, maxTouchPoints: 10, screenShort: 800 }), 'tablet');
});
