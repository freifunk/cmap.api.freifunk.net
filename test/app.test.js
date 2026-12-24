const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const npmLock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const yarnLock = fs.readFileSync(path.join(root, 'yarn.lock'), 'utf8');

function parseYarnVersions(lockfile) {
  const versions = new Map();
  let selectors = null;

  for (const line of lockfile.split(/\r?\n/)) {
    if (/^[^#\s].*:$/.test(line)) {
      selectors = line.slice(0, -1).split(', ').map((s) => s.replace(/^"|"$/g, ''));
    } else if (selectors) {
      const match = line.match(/^  version "([^"]+)"/);
      if (match) {
        for (const selector of selectors) versions.set(selector, match[1]);
        selectors = null;
      }
    }
  }

  return versions;
}

function get(port, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
      let body = '';
      res.setEncoding('binary');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('package.json and both lockfiles agree on all direct dependencies', () => {
  assert.deepEqual(
    npmLock.packages[''].dependencies,
    pkg.dependencies,
    'package-lock.json root dependencies differ from package.json',
  );

  const yarnVersions = parseYarnVersions(yarnLock);
  for (const [name, range] of Object.entries(pkg.dependencies)) {
    const npmEntry = npmLock.packages[`node_modules/${name}`];
    assert.ok(npmEntry, `package-lock.json is missing ${name}`);

    const selector = `${name}@${range}`;
    assert.ok(yarnVersions.has(selector), `yarn.lock is missing ${selector}`);
    assert.equal(yarnVersions.get(selector), npmEntry.version, `version mismatch for ${name}`);

    assert.ok(
      fs.existsSync(path.join(root, 'node_modules', name, 'package.json')),
      `${name} is not installed`,
    );
  }
});

test('all local assets referenced by the HTML pages exist', () => {
  const html = ['index.html', 'map.html']
    .map((file) => fs.readFileSync(path.join(root, file), 'utf8'))
    .join('\n');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((match) => match[1])
    .filter((ref) => !/^(https?:|\/\/|#)/.test(ref) && !ref.includes('<%'));

  assert.ok(refs.length > 0, 'expected local asset references in HTML');
  for (const ref of refs) {
    assert.ok(fs.existsSync(path.join(root, ref)), `missing referenced asset: ${ref}`);
  }
});

test('config.json.sample is valid JSON', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json.sample'), 'utf8'));
  assert.equal(typeof config, 'object');
  assert.ok(config.ffGeoJsonUrl);
});

test('server.js serves index.html, map.html and static assets', async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(root, 'server.js'), String(port)], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server.js did not start in time')), 5000);
    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('Static file server running')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server.js exited early with code ${code}`));
    });
  });

  for (const urlPath of [
    '/',
    '/map.html',
    '/community_map.css',
    '/node_modules/jquery/dist/jquery.min.js',
    '/external/forkawesome/css/fork-awesome.min.css',
  ]) {
    const res = await get(port, urlPath);
    assert.equal(res.status, 200, `unexpected status for ${urlPath}`);
  }

  const index = await get(port, '/');
  assert.match(index.body, /Freifunk Community Map/);

  const missing = await get(port, '/does-not-exist');
  assert.equal(missing.status, 404);
});
