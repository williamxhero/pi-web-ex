import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import * as cleanup from '../e2e/owned-process.mjs';

const { closeOwnedBrowser, stopOwnedTree, withAcceptanceCleanup } = cleanup;

function processFixture() {
  return Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null });
}

test('owned server stop fails by deadline when the process never exits', async () => {
  const process = processFixture();
  const logs = [];
  await assert.rejects(stopOwnedTree(process, { write: value => logs.push(value) }, {
    deadline: 20,
    kill(_command, args, options) {
      assert.deepEqual(args, ['/pid', '123', '/t', '/f']);
      assert.equal(options.windowsHide, true);
      return { status: 0, stdout: 'stop requested' };
    },
  }), /Timed out waiting/);
  assert.match(logs.join(''), /exit=0\nstop requested/);
  assert.equal(process.listenerCount('exit'), 0);
});

test('server teardown closes the browser and lets final server output settle before killing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const process = Object.assign(processFixture(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const browser = Promise.withResolvers();
  let killed = false;
  const stopping = cleanup.closeBrowserAndStopOwnedTree({ close: () => browser.promise }, process, { write() {} }, {
    quietPeriod: 100,
    settleDeadline: 500,
    kill() {
      killed = true;
      process.emit('exit');
      return { status: 0 };
    },
  });
  t.mock.timers.tick(500);
  assert.equal(killed, false);
  browser.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(90);
  process.stderr.emit('data', 'final request');
  t.mock.timers.tick(99);
  assert.equal(killed, false);
  t.mock.timers.tick(1);
  await stopping;
  assert.equal(killed, true);
  assert.equal(process.stdout.listenerCount('data'), 0);
  assert.equal(process.stderr.listenerCount('data'), 0);
});

test('browser close timeout releases acceptance and preserves the original assertion', async () => {
  const original = new Error('fixture original assertion');
  await assert.rejects(withAcceptanceCleanup(async () => { throw original; }, () =>
    closeOwnedBrowser({ close: () => new Promise(() => {}) }, { deadline: 20 })), error => {
    assert.equal(error.cause, original);
    assert.equal(error.errors[0], original);
    assert.match(error.errors[1].message, /Timed out closing the isolated browser/);
    return true;
  });
});

test('cleanup failure retains the original acceptance failure and the cleanup diagnostic', async () => {
  const original = new Error('acceptance assertion failed');
  const process = processFixture();
  const logs = [];
  await assert.rejects(withAcceptanceCleanup(async () => { throw original; }, () =>
    stopOwnedTree(process, { write: value => logs.push(value) }, {
      kill: () => ({ status: 5, stderr: 'fixture cleanup denied' }),
    })), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause, original);
    assert.equal(error.errors[0], original);
    assert.match(error.errors[1].message, /exit 5/);
    return true;
  });
  assert.match(logs.join(''), /fixture cleanup denied/);
});
