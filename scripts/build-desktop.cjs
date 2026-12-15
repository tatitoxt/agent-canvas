const { execFileSync } = require('node:child_process');
const { chmodSync, copyFileSync, mkdirSync, readFileSync } = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
function run(command, args, options = {}) {
  return execFileSync(command, args, { cwd: root, stdio: 'inherit', ...options });
}

// Tauri supplies the selected target to its before-build hook, including
// cross-compilation and universal macOS builds.
const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
  .split('\n').find((line) => line.startsWith('host: ')).slice(6);
const target = process.env.TAURI_ENV_TARGET_TRIPLE || host;
if (target.endsWith('apple-darwin')) {
  const binaries = path.join(root, 'src-tauri', 'binaries');
  const targetDirectory = path.join(root, 'target', 'desktop-helper');
  mkdirSync(binaries, { recursive: true });
  const output = path.join(binaries, `canvasd-agent-shim-${target}`);
  const targets = target === 'universal-apple-darwin'
    ? ['aarch64-apple-darwin', 'x86_64-apple-darwin'] : [target];
  const inputs = targets.map((architecture) => {
    run('cargo', ['build', '--locked', '-p', 'canvasd', '--bin', 'canvasd-agent-shim',
      '--release', '--target', architecture, '--target-dir', targetDirectory]);
    return path.join(targetDirectory, architecture, 'release', 'canvasd-agent-shim');
  });
  if (inputs.length === 1) copyFileSync(inputs[0], output);
  else run('lipo', ['-create', ...inputs, '-output', output]);
  chmodSync(output, 0o755);
}
const windows = process.platform === 'win32';
// Release workflows stamp the desktop version into tauri.conf.json immediately
// before `tauri build`. Feed that authoritative value into this frontend build
// instead of the static web/package.json version.
const desktopVersion = JSON.parse(readFileSync(path.join(root, 'src-tauri', 'tauri.conf.json'), 'utf8')).version;
const npmOptions = {
  ...(windows ? { shell: true } : {}),
  env: { ...process.env, SIURANA_APP_VERSION: desktopVersion },
};
run(windows ? 'npm.cmd' : 'npm', ['--prefix', 'web', 'run', process.argv.includes('--dev') ? 'dev' : 'build'], npmOptions);
