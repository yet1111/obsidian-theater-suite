'use strict';
const { execFileSync } = require('node:child_process');
const { createConfig } = require('./gateway/config.cjs');
const { issueDesktopLaunchToken } = require('./gateway/desktop-auth.cjs');

function main(args) {
  if (args.length > 1 || args.some(arg => !['--open', '--print-only'].includes(arg))) {
    throw Error('Usage: node open-desktop.cjs [--open | --print-only]');
  }
  const { STATE, HTTP_PORT } = createConfig();
  const token = issueDesktopLaunchToken({ STATE });
  const url = 'http://127.0.0.1:' + HTTP_PORT + '/desktop#launch=' + token;
  if (args.includes('--open')) execFileSync('/usr/bin/open', [url], { stdio: 'ignore' });
  else console.log(url);
}
if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch { console.error('无法签发或打开桌面链接，请检查参数及网关状态目录。'); process.exitCode = 1; }
}
module.exports = { issueDesktopLaunchToken };
