if (process.platform !== 'darwin' || process.arch !== 'arm64')
  throw Error('Build on macOS Apple Silicon.');
require('./package-native.cjs');
