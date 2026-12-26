/** Windows SEA. A synchronous Claude display hook should not load the WebSocket,
 * protocol schemas, SQLite, release manager or the other native adapters. */
if (process.argv[2] === 'claude-hook') {
  const { runHook } = require('./claude/wire') as typeof import('./claude/wire');
  void runHook(process.argv[3]).catch(() => {
    /* Native UI and approval stay unchanged. */
  });
} else {
  require('./cli');
}
