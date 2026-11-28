// Loaded only by the isolated proof and its Node descendants. Next dev forks
// its serving process, and Playwright spawns Chromium without windowsHide.
if (process.platform === 'win32') {
  const cp = process.getBuiltinModule('node:child_process');
  const launch = (fn) => function (file, args, options) {
    if (!Array.isArray(args)) {
      options = args ?? options;
      args = [];
    }
    return fn.call(this, file, args, { ...options, windowsHide: true });
  };
  for (const name of ['spawn', 'spawnSync', 'fork']) cp[name] = launch(cp[name]);
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
}
