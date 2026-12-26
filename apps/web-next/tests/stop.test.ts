/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import fixtureBash from '../../../scripts/fixture-bash.cjs';
/** Source mode cannot execute stop main; no real signal is sent by these tests. */
const bash = fixtureBash();
const cwdRoot = path.resolve(__dirname, '../../..');
const script = 'scripts/stop.sh';
// The unwrapped Git Bash binary does not add its coreutils to PATH.
const env = { ...process.env, PATH: [path.dirname(bash), process.env.PATH].join(path.delimiter) };
// Compare metadata in the same path namespace as the sourced script (e.g. /d/...).
const root = execFileSync(bash, ['-c', 'pwd'], { cwd: cwdRoot, env, encoding: 'utf8' }).trim();
function classify(cwd: string, cmdline = '') {
  const result = spawnSync(
    bash,
    [
      '-c',
      'kill() { echo "SIGNAL FORBIDDEN" >&2; exit 99; }; source "$1"; metadata_is_deployment_candidate "$2" "$3"',
      'test',
      script,
      cwd,
      cmdline,
    ],
    { cwd: cwdRoot, env, encoding: 'utf8' },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe('');
  expect(result.status === 0 || result.status === 1).toBe(true);
  return result.status === 0;
}
describe('deployment candidate isolation', () => {
  it('wires the same gate into actual orphan collection and F10 KILL review', () => {
    const source = readFileSync(path.join(cwdRoot, script), 'utf8');
    const orphan = source.slice(
      source.indexOf('for pid in $(ps aux'),
      source.indexOf('if [ -z "$PIDS" ]'),
    );
    const recheck = source.slice(source.indexOf('# ─── KILL 兜底'), source.indexOf('kill -KILL'));
    expect(orphan).toContain('if pid_is_deployment_candidate "$pid"; then');
    expect(orphan).not.toContain('pid_belongs_to_project');
    expect(recheck).toContain('if ! pid_is_deployment_candidate "$pid"; then');
  });

  it.each([
    [root, '', true],
    [root + '/apps/web', '', true],
    [root + '/apps/web/.next', '', true],
    [root + '/apps/backend', '', true],
    [root + '/apps/web-next', '', false],
    [root + '/apps/web-next/.next-dev/server', '', false],
    [root + '/apps/web-nextish', '', true],
    [root + '-neighbor/apps/web', '', false],
    ['/another/project', root + '/apps/web-next/server.js', false],
    [root + '/apps/web', root + '/apps/web-next/server.js', true],
    ['', 'node ' + root + '/apps/web/.next/server.js', true],
    ['', 'node ' + root + '/apps/web-next/.next-dev/server.js', false],
    ['', 'next --dir=' + root + '/apps/web-next', false],
    ['', 'node "' + root + '/apps/web-next"', false],
    ['', 'node ' + root + '/apps/web-nextish/server.js', true],
    ['', 'node /another/project/server.js', false],
  ])('classifies cwd=%s cmdline=%s', (cwd, cmdline, expected) =>
    expect(classify(cwd, cmdline)).toBe(expected),
  );
  it('accepts only a marked host instance and protects a preview reusing the same PID and cwd', () => {
    const result = spawnSync(bash, [
      '-c',
      `kill() { exit 99; }; source "$1"
       readlink() { printf "%s/apps/web-next" "$PROJECT_ROOT"; }
       grep() { [[ "$*" == "-zFxq CHAMBER_HOST_WEB=8742 /proc/424242/environ" && "$marked" = 1 ]]; }
       marked=1; pid_is_deployment_candidate 424242 || exit 10
       marked=0; if pid_is_deployment_candidate 424242; then exit 11; fi`,
      'test',
      script,
    ], { cwd: cwdRoot, env, encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('re-reads metadata before KILL so an old web PID reused by web-next is rejected', () => {
    const result = spawnSync(
      bash,
      [
        '-c',
        'kill() { exit 99; }; source "$1"; phase=old; readlink() { if [ "$phase" = old ]; then printf "%s/apps/web" "$PROJECT_ROOT"; else printf "%s/apps/web-next" "$PROJECT_ROOT"; fi; }; pid_is_deployment_candidate 424242 || exit 10; phase=new; if pid_is_deployment_candidate 424242; then exit 11; fi',
        'test',
        script,
      ],
      { cwd: cwdRoot, env, encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
  });
});
