import { spawn } from 'node:child_process';
import { createDashboard } from './src/http.mjs';
import providers from './src/providers/index.mjs';
import { fileStore } from './src/store.mjs';

const session = process.env.TILEMETER_SESSION;
delete process.env.TILEMETER_SESSION;
// The Mac app says where to keep the last readings. Without that, nothing is written.
const readings = process.env.TILEMETER_READINGS;
const server = createDashboard(providers, { session, version: process.env.TILEMETER_VERSION, store: readings ? fileStore(readings) : undefined });
const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 47470);
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE' ? 'This port is busy. Choose a different port.' : 'Could not start Tilemeter.');
  process.exitCode = 1;
});
server.listen(port, host, () => {
  const url = 'http://' + host + ':' + server.address().port;
  if (session) return console.log(server.address().port);
  console.log('Tilemeter is running at ' + url);
  if (process.argv.includes('--open')) spawn('open', [url], { stdio: 'ignore' }).unref();
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 2000).unref();
  process.stdin.pause();
}

if (session) {
  process.stdin.once('end', stop);
  process.stdin.resume();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
