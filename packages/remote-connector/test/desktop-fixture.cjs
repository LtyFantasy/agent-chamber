// The production peer must be the registered Store app. The isolated protocol
// client is this Node process, verified by exact PID, image and socket instead.
const { DesktopPeerVerifier } = require('../dist/desktop/peer');
function nodePeer(install, pid) {
  const engine = new DesktopPeerVerifier(install, pid);
  const node = new DesktopPeerVerifier({ codex: process.execPath }, process.pid);
  return {
    verify(role, local, remote) {
      return (role === 'desktop' ? node : engine).verify('server', local, remote);
    },
    async close() {
      await Promise.all([engine.close(), node.close()]);
    },
  };
}
module.exports = { nodePeer };
