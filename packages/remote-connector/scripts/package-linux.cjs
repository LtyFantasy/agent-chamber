if (process.platform !== 'linux') throw Error('Build on Linux, targeting this architecture.');
require('./package-native.cjs');
