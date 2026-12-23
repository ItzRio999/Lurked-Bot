// Runs the bot and its Cloudflare connector together on a Node-only host.
const fs = require('fs');
const https = require('https');
const { spawn, execFileSync } = require('child_process');
const path = require('path');

const root = path.resolve(__dirname, '..');
process.chdir(root);
require('dotenv').config({ path: path.join(root, '.env'), quiet: true });
const origins = new Set((process.env.API_CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean));
origins.add('https://lurkedaccounts.netlify.app');
process.env.API_CORS_ORIGIN = [...origins].join(',');
process.env.API_PORT = '8091';
process.env.FRONTEND_URL = process.env.SITE_URL || 'https://lurkedaccounts.xyz';
origins.add(process.env.FRONTEND_URL);
process.env.API_CORS_ORIGIN = [...origins].join(',');

const bot = spawn(process.execPath, ['index.js'], { stdio: 'inherit', env: process.env });
let connector;
let stopped = false;
bot.on('exit', (code, signal) => {
  stopped = true;
  if (connector) connector.kill();
  process.exit(code || (signal ? 1 : 0));
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  stopped = true;
  if (connector) connector.kill(signal);
  bot.kill(signal);
});

const binary = path.join(root, 'cloudflared');
const minimumVersion = '2026.12.2';
function needsUpdate() {
  if (!fs.existsSync(binary)) return true;
  const output = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 5000 });
  const version = output.match(/\d+\.\d+\.\d+/)?.[0];
  return !version || version.localeCompare(minimumVersion, 'en', { numeric: true }) < 0;
}
let checked = false;
function download(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects < 5) {
        response.resume();
        return resolve(download(new URL(response.headers.location, url).href, redirects + 1));
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Download failed with status ${response.statusCode}`));
      }
      const file = fs.createWriteStream(binary + '.tmp', { mode: 0o700 });
      require('node:stream/promises').pipeline(response, file).then(() => {
        const candidate = binary + '.tmp';
        fs.chmodSync(candidate, 0o700);
        const output = execFileSync(candidate, ['--version'], { encoding: 'utf8', timeout: 5000 });
        if (!output.includes(minimumVersion)) throw new Error('Unexpected connector version');
        fs.renameSync(candidate, binary);
      }).then(resolve, reject);
    }).on('timeout', function () { this.destroy(new Error('Download timed out')); })
      .on('error', reject).setTimeout(30000);
  });
}

async function runConnector() {
  if (stopped) return;
  try {
    const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
    if (process.platform !== 'linux' || !arch) throw new Error('Unsupported connector platform');
    if (!checked) {
      try {
        if (needsUpdate()) {
          await download(`https://github.com/cloudflare/cloudflared/releases/download/${minimumVersion}/cloudflared-linux-${arch}`);
          console.info('Cloudflare connector installed:', minimumVersion);
        }
      } catch (error) {
        if (!fs.existsSync(binary)) throw error;
        console.warn('Connector update failed, using existing binary:', error.message);
      }
      checked = true;
    }
    if (stopped) return;
    const match = fs.readFileSync(path.join(root, '.tunnel-command'), 'utf8').match(/--token\s+(\S+)/);
    if (!match) throw new Error('Tunnel credential is missing');
    // --post-quantum: require X25519MLKEM768 (no classical fallback) and, from 2026.12.2,
    // authenticate Cloudflare's edge with ML-DSA-44 (beta). Remove it if the tunnel cannot connect.
    connector = spawn(binary, ['tunnel', '--no-autoupdate', '--loglevel', 'warn', 'run', '--post-quantum'], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TUNNEL_TOKEN: match[1] }
    });
    for (const input of [connector.stdout, connector.stderr]) {
      require('node:readline').createInterface({ input }).on('line', line => {
        if (line.includes('Incoming request ended abruptly: context canceled')) return;
        console.error(line.replace(/(https?:\/\/[^\s?]+)\?\S+/g, '$1'));
      });
    }
    connector.on('error', err => console.error('Cloudflare connector error:', err.message));
    connector.on('close', (code, signal) => {
      connector = null;
      if (!stopped) {
        console.error('Cloudflare connector exited, retrying in 5s:', signal || code);
        setTimeout(runConnector, 5000);
      }
    });
  } catch (err) {
    console.error('Cloudflare connector setup failed:', err.message);
    if (!stopped) setTimeout(runConnector, 30000);
  }
}
runConnector();
