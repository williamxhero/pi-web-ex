import { spawnSync } from 'node:child_process';

const exited = (process) => process.exitCode !== null || process.signalCode !== null;

export async function stopOwnedTree(process, log, { kill = spawnSync, deadline = 7000 } = {}) {
  if (!process?.pid || exited(process)) return;
  let listener, timer;
  const exit = new Promise((resolve, reject) => {
    listener = resolve;
    process.once('exit', listener);
    timer = setTimeout(() => reject(new Error('Timed out waiting for isolated server exit')), deadline);
  });
  try {
    const killed = kill('taskkill.exe', ['/pid', String(process.pid), '/t', '/f'], {
      windowsHide: true, encoding: 'utf8', timeout: 5000,
    });
    log.write(`Server stop: exit=${killed.status ?? 'none'}\n${killed.stdout ?? ''}${killed.stderr ?? ''}\n`);
    if (killed.status !== 0) throw new Error(`Could not confirm isolated server cleanup: exit ${killed.status ?? 'unknown'}`, { cause: killed.error });
    await exit;
  } finally {
    clearTimeout(timer);
    process.removeListener('exit', listener);
  }
}

export async function closeOwnedBrowser(browser, { deadline = 7000 } = {}) {
  if (!browser) return;
  let timer;
  try {
    await Promise.race([
      browser.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out closing the isolated browser')), deadline);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeBrowserAndStopOwnedTree(browser, process, log, {
  quietPeriod = 1500, settleDeadline = 5000, ...stopOptions
} = {}) {
  await withAcceptanceCleanup(() => closeOwnedBrowser(browser), async () => {
    if (process?.pid && !exited(process)) {
      // Closing the browser releases SSE and stops new requests. Let any final
      // Next work drain before taskkill takes its snapshot of the process tree.
      const started = Date.now();
      const settleReason = await new Promise(resolve => {
        let quietTimer;
        const restartQuietTimer = () => {
          clearTimeout(quietTimer);
          quietTimer = setTimeout(() => resolveAndClear('quiet period'), quietPeriod);
        };
        const deadlineTimer = setTimeout(() => resolveAndClear('deadline'), settleDeadline);
        const onExit = () => resolveAndClear('server exit');
        process.once('exit', onExit);
        process.stdout?.on('data', restartQuietTimer);
        process.stderr?.on('data', restartQuietTimer);
        restartQuietTimer();
        // The winner resolves the wait and releases all listeners and timers.
        function resolveAndClear(reason) {
          clearTimeout(quietTimer);
          clearTimeout(deadlineTimer);
          process.removeListener('exit', onExit);
          process.stdout?.removeListener('data', restartQuietTimer);
          process.stderr?.removeListener('data', restartQuietTimer);
          resolve(reason);
        }
      });
      log.write(`Server settle: ${settleReason} after ${Date.now() - started}ms
`);
    }
    await stopOwnedTree(process, log, stopOptions);
  });
}

export async function withAcceptanceCleanup(run, cleanup) {
  let original;
  try { return await run(); }
  catch (error) { original = error; throw error; }
  finally {
    try { await cleanup(); }
    catch (error) {
      if (original) throw new AggregateError([original, error], `Acceptance failed: ${original.message}; cleanup also failed: ${error.message}`, { cause: original });
      throw error;
    }
  }
}
