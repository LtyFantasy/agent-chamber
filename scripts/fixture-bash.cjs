/** Keep shell contract tests on the current checkout. On Windows the bare
 *  "bash" command can launch WSL with a different filesystem and Node runtime. */
const { execFileSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { resolve } = require('node:path');

function fixtureBash() {
  if (process.platform !== 'win32') return '/bin/bash';
  const gitCore = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  const bash = resolve(gitCore, '../../../usr/bin/bash.exe');
  if (!existsSync(bash)) throw new Error('Install Git for Windows with Git Bash: ' + bash);
  return bash;
}

module.exports = fixtureBash;
