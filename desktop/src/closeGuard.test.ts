import assert from 'node:assert/strict';
import test from 'node:test';
import { ACK_MS, closeGuard, confirmAll, isCloseAnswer, parseUnsaved, type CloseGuard, type CloseGuardHost } from './closeGuard';

function host(confirmNative?: () => Promise<boolean>) {
  const log: string[] = [];
  let timer: { fn: () => void; ms: number } | undefined;
  const h: CloseGuardHost = {
    ask: (purpose) => log.push(purpose === 'switch' ? 'ask:switch' : 'ask'),
    ...(confirmNative && { confirmNative }),
    close: () => log.push('close'),
    cancelled: () => log.push('cancelled'),
    setTimer(fn, ms) {
      const t = { fn, ms };
      timer = t;
      return () => {
        if (timer === t) timer = undefined;
      };
    },
  };
  return { h, log, fire: () => timer?.fn(), timer: () => timer };
}

test('a page without unsaved changes closes at once', () => {
  const { h, log } = host();
  const g = closeGuard(h);
  assert.equal(g.hasUnsaved(), false);
  assert.equal(g.onClose(), true);
  assert.deepEqual(log, []);
  g.setUnsaved(2);
  assert.equal(g.hasUnsaved(), true);
  g.reset();
  assert.equal(g.hasUnsaved(), false);
});

test('the page asks; Close closes once, the next close asks again', () => {
  const { h, log, timer } = host();
  const g = closeGuard(h);
  g.setUnsaved(2);
  assert.equal(g.onClose(), false);
  assert.deepEqual(log, ['ask']);
  assert.equal(timer()?.ms, ACK_MS);
  g.answer('asking');
  assert.equal(timer(), undefined, 'the page took the question: no fallback');
  g.answer('close');
  assert.deepEqual(log, ['ask', 'close']);
  // That close goes through, to the page's objection (withdrawn) and any
  // other frame's (the native question).
  assert.equal(g.onClose(), true);
  // A close that did not happen (another frame's objection was kept) asks
  // the page again next time.
  assert.equal(g.onClose(), false);
  assert.deepEqual(log, ['ask', 'close', 'ask']);
});

test('Stay keeps the window and cancels a quit; the next close asks again', () => {
  const { h, log } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  g.onClose();
  g.answer('asking');
  g.answer('stay');
  assert.deepEqual(log, ['ask', 'cancelled']);
  assert.equal(g.onClose(), false);
  assert.deepEqual(log, ['ask', 'cancelled', 'ask']);
});

test('a page that does not take the question is closed the old way, once', () => {
  const { h, log, fire } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  assert.equal(g.onClose(), false);
  fire();
  assert.deepEqual(log, ['ask', 'close']);
  // That close goes through (to the native question), and a late answer is ignored.
  assert.equal(g.onClose(), true);
  g.answer('close');
  assert.deepEqual(log, ['ask', 'close']);
  assert.equal(g.onClose(), false, 'the next close asks the page again');
});

test('closing again while the page asks goes to the native question: a page cannot hold the window', () => {
  const { h, log, timer } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  g.onClose();
  g.answer('asking');
  assert.equal(g.onClose(), true);
  assert.equal(timer(), undefined);
  // Its answer after that changes nothing.
  g.answer('close');
  g.answer('stay');
  assert.deepEqual(log, ['ask']);
});

test('a shutdown never waits, also while the page asks', () => {
  const { h, log } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  assert.equal(g.onClose(true), true);
  g.onClose();
  assert.equal(g.onClose(true), true);
  assert.deepEqual(log, ['ask']);
});

test('a new page (or none) cancels a quit waiting on the old one, and its fallback', () => {
  const { h, log, fire } = host();
  const g = closeGuard(h);
  g.answer('close'); // no question: nothing
  g.setUnsaved(3);
  g.onClose();
  g.reset();
  assert.deepEqual(log, ['ask', 'cancelled']);
  fire();
  assert.deepEqual(log, ['ask', 'cancelled'], 'no fallback close after the reset');
  assert.equal(g.onClose(), true, 'a new page has nothing unsaved until it says so');
  g.reset();
  assert.deepEqual(log, ['ask', 'cancelled'], 'a reset without a question cancels nothing');
});

test('only well-formed messages count', () => {
  for (const v of ['asking', 'close', 'stay']) assert.ok(isCloseAnswer(v));
  for (const v of ['', 'quit', 1, null, undefined, {}]) assert.equal(isCloseAnswer(v), false);
  assert.equal(parseUnsaved(0), 0);
  assert.equal(parseUnsaved(12), 12);
  for (const v of [-1, 1.5, 10001, '3', NaN, null]) assert.equal(parseUnsaved(v), undefined);
});

test('alwaysAsk asks even with zero unsaved changes so detached windows can close their tab', () => {
  const { h, log } = host();
  const g = closeGuard(h);
  assert.equal(g.onClose(false, true), false);
  assert.deepEqual(log, ['ask']);
  g.answer('asking');
  g.answer('close');
  assert.deepEqual(log, ['ask', 'close']);
  assert.equal(g.onClose(false, true), true);
  assert.equal(g.onClose(true, true), true, 'shutdown still never waits');
});

// A hub switch replaces the window: the page is asked first, and the window
// is never closed by the question (the switch replaces it, or nothing does).

/** Whether p has settled, after the microtasks queued so far. */
async function settled<T>(p: Promise<T>): Promise<{ done: boolean; value?: T }> {
  let out: { done: boolean; value?: T } = { done: false };
  void p.then((value) => (out = { done: true, value }));
  await new Promise((r) => setImmediate(r));
  return out;
}

test('a switch asks a page with unsaved changes; Stay keeps the window and its question usable', async () => {
  const { h, log, timer } = host();
  const g = closeGuard(h);
  assert.equal(await g.confirm(), true, 'nothing unsaved: no question');
  assert.deepEqual(log, []);
  g.setUnsaved(2);
  const asked = g.confirm();
  assert.deepEqual(log, ['ask:switch']);
  assert.equal(timer()?.ms, ACK_MS);
  g.answer('asking');
  assert.equal(timer(), undefined, 'the page took the question: no fallback');
  assert.equal((await settled(asked)).done, false, 'waits for the answer');
  g.answer('stay');
  assert.equal(await asked, false);
  assert.deepEqual(log, ['ask:switch'], 'neither closed nor a quit cancelled');
  assert.equal(g.hasUnsaved(), true, 'what the page said still holds');
  // The window's close still asks the page, as before the switch.
  assert.equal(g.onClose(), false);
  g.answer('asking');
  g.answer('close');
  assert.deepEqual(log, ['ask:switch', 'ask', 'close']);
  assert.equal(g.onClose(), true);
});

test('a switch the page lets go of resolves without closing the window', async () => {
  const { h, log } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  const asked = g.confirm();
  g.answer('asking');
  g.answer('close');
  assert.equal(await asked, true);
  assert.deepEqual(log, ['ask:switch']);
  // Asked again (the switch did not happen: another page stayed), it asks the page again.
  const again = g.confirm();
  assert.deepEqual(log, ['ask:switch', 'ask:switch']);
  g.answer('stay');
  assert.equal(await again, false);
});

test('a switch is refused while the page is asked already, and a close question is not disturbed', async () => {
  const { h, log } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  assert.equal(g.onClose(), false);
  assert.equal(await g.confirm(), false);
  assert.deepEqual(log, ['ask']);
  g.answer('asking');
  g.answer('close');
  assert.deepEqual(log, ['ask', 'close'], 'the close question still closes');
  const first = g.confirm();
  assert.equal(await g.confirm(), false, 'a second switch question is refused');
  g.answer('close');
  assert.equal(await first, true);
});

test('a page that does not take the switch question: the native question decides', async () => {
  let nativeAnswer = true;
  let native = 0;
  const { h, log, fire } = host(async () => {
    native++;
    return nativeAnswer;
  });
  const g = closeGuard(h);
  g.setUnsaved(1);
  const yes = g.confirm();
  fire();
  assert.equal(await yes, true);
  assert.equal(native, 1);
  g.answer('stay'); // late: ignored
  nativeAnswer = false;
  const no = g.confirm();
  fire();
  assert.equal(await no, false);
  assert.deepEqual(log, ['ask:switch', 'ask:switch'], 'never closed by the question');
  // Without a native question, a page that does not answer keeps its window.
  const bare = host();
  const g2 = closeGuard(bare.h);
  g2.setUnsaved(1);
  const unanswered = g2.confirm();
  bare.fire();
  assert.equal(await unanswered, false);
});

test('the window closing, or its page going, while a switch asks: no switch', async () => {
  const { h, log } = host();
  const g = closeGuard(h);
  g.setUnsaved(1);
  const closed = g.confirm();
  g.answer('asking');
  assert.equal(g.onClose(), true, 'the close goes on to the native question');
  assert.equal(await closed, false);
  g.answer('close'); // late: ignored
  assert.deepEqual(log, ['ask:switch']);
  g.setUnsaved(1);
  const gone = g.confirm();
  g.reset();
  assert.equal(await gone, false);
  assert.deepEqual(log, ['ask:switch', 'ask:switch'], 'a reset during a switch cancels no quit');
});

test('confirmAll asks one page at a time, those with unsaved changes first, and stops at the first that stays', async () => {
  const pages = ['clean', 'dirty', 'dirty2'].map((name) => {
    const { h, log } = host();
    const g = closeGuard(h);
    if (name !== 'clean') g.setUnsaved(1);
    return { name, g, log };
  });
  const asked = () => pages.filter((p) => p.log.length > 0).map((p) => p.name);
  const all = confirmAll(pages.map((p) => p.g));
  await settled(all);
  assert.deepEqual(asked(), ['dirty'], 'one question at a time, a dirty page first');
  pages[1]!.g.answer('close');
  await settled(all);
  assert.deepEqual(asked(), ['dirty', 'dirty2']);
  pages[2]!.g.answer('stay');
  assert.equal(await all, false);
  // Every page let go: true.
  const again = confirmAll(pages.map((p) => p.g));
  await settled(again);
  pages[1]!.g.answer('close');
  await settled(again);
  pages[2]!.g.answer('close');
  assert.equal(await again, true);
  assert.equal(await confirmAll([] as CloseGuard[]), true);
});

test('a run without a person lets unsaved changes go without asking the page, except a detached window that must close its tab', async () => {
  const { h, log } = host();
  const g = closeGuard({ ...h, unattended: () => true });
  g.setUnsaved(1);
  assert.equal(await g.confirm(), true);
  assert.equal(g.onClose(), true);
  assert.deepEqual(log, []);
  assert.equal(g.onClose(false, true), false);
  assert.deepEqual(log, ['ask']);
});
