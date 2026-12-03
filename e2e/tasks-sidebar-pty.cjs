// Preloaded only by the isolated Windows Tasks proof. Keep the real PTY and
// terminal endpoints, but never launch the host's default PowerShell/profile.
const Module = process.getBuiltinModule('node:module');
const load = Module._load;
Module._load = function (id, ...args) {
  const loaded = load.call(this, id, ...args);
  // Turbopack gives external packages a hashed alias in the dev server.
  if (!/^node-pty(?:-[a-f0-9]+)?$/.test(id)) return loaded;
  return {
    ...loaded,
    spawn(_shell, _args, options) {
      console.log('[Tasks proof] real PTY: fixture Node REPL');
      return loaded.spawn(process.execPath, ['--interactive'], options);
    },
  };
};
