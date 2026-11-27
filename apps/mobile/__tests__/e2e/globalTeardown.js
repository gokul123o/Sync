const { spawnSync } = require('node:child_process');

module.exports = async () => {
  const server = global.__LIFESYNC_SERVER__;
  if (!server || !server.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F']);
  else server.kill('SIGTERM');
};
