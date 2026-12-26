if (process.platform !== 'win32') throw Error('Build on Windows, targeting this architecture.');
require('./package-native.cjs');
