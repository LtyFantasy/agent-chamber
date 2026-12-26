/** For both workers and the Desktop bridge. Never pass connector keys, parent thread IDs or stale URLs into Codex. */
export function serverEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !/^(CHAMBER_|RH_|CHATGPT_|CODEX_)/i.test(name) || name.toUpperCase() === 'CODEX_HOME',
    ),
  );
}
