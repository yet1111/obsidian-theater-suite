'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createTlsCertManager, isPrivateLanIPv4, isPrivateLanIPv6, sanitizeDnsHost } = require('./gateway/tls-cert-manager.cjs');

function createTempCa(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-cert-mgr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const caCnf = path.join(dir, 'ca.cnf');
  const caKey = path.join(dir, 'antigravity-lan-ca.key');
  const caCrt = path.join(dir, 'antigravity-lan-ca.crt');
  fs.writeFileSync(caCnf, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_ca',
    'prompt = no',
    '[dn]',
    'CN = Test Local CA',
    'O = Test Local',
    '[v3_ca]',
    'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid:always,issuer',
    'basicConstraints = critical, CA:TRUE, pathlen:0',
    'keyUsage = critical, digitalSignature, cRLSign, keyCertSign',
    '',
  ].join('\n'));
  execFileSync('/usr/bin/openssl', ['genrsa', '-out', caKey, '2048'], { stdio: 'pipe' });
  execFileSync('/usr/bin/openssl', ['req', '-x509', '-new', '-nodes', '-key', caKey, '-sha256', '-days', '3650', '-config', caCnf, '-out', caCrt], { stdio: 'pipe' });
  return { dir, caKey, caCrt, caPem: fs.readFileSync(caCrt) };
}

function listLeftoverTmps(dir) {
  return fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
}

test('SAN collection filters private LAN IPs, excludes VPN/public/APIPA, and sanitizes hostnames', () => {
  assert.equal(isPrivateLanIPv4('192.168.10.46'), true);
  assert.equal(isPrivateLanIPv4('10.20.30.40'), true);
  assert.equal(isPrivateLanIPv4('172.20.10.3'), true);
  assert.equal(isPrivateLanIPv4('100.64.0.12'), true);
  assert.equal(isPrivateLanIPv4('28.0.0.1'), false);
  assert.equal(isPrivateLanIPv4('169.254.1.5'), false);
  assert.equal(isPrivateLanIPv4('8.8.8.8'), false);
  assert.equal(isPrivateLanIPv6('fd12:3456:789a::1'), true);
  assert.equal(isPrivateLanIPv6('fe80::1'), false);
  assert.equal(sanitizeDnsHost('my-mac.local'), 'my-mac.local');
  assert.equal(sanitizeDnsHost('bad/CN=injected'), '');

  const mgr = createTlsCertManager({
    CERTS_DIR: '/nonexistent',
    EXTRA_ALLOWED_HOSTS: new Set(['custom.lan', '10.99.0.1']),
    getHostname: () => 'Test-MacBook-Air.local',
    getNetworkInterfaces: () => ({
      lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      en0: [
        { address: '192.168.10.46', family: 'IPv4', internal: false },
        { address: 'fe80::1234', family: 'IPv6', internal: false },
        { address: 'fd00::46', family: 'IPv6', internal: false },
      ],
      utun4: [{ address: '28.0.0.1', family: 'IPv4', internal: false }],
      en5: [{ address: '169.254.10.2', family: 'IPv4', internal: false }],
    }),
  });
  const sans = mgr.collectDesiredSans();
  assert.equal(sans.cn, 'Test-MacBook-Air.local');
  assert.deepEqual(sans.dns, ['Test-MacBook-Air.local', 'localhost', 'custom.lan']);
  assert.deepEqual(sans.ips, ['192.168.10.46', 'fd00::46', '10.99.0.1', '127.0.0.1', '::1']);
});

test('startup auto-resigns stale server.crt using existing CA and is idempotent on steady IP', t => {
  const { dir, caPem } = createTempCa(t);
  let currentIp = '192.168.50.229';
  const logs = [];
  const makeMgr = () => createTlsCertManager({
    CERTS_DIR: dir,
    log: msg => logs.push(msg),
    getHostname: () => 'dev-macbook-air',
    getNetworkInterfaces: () => ({
      en0: [{ address: currentIp, family: 'IPv4', internal: false }],
    }),
  });

  // First boot generates server.key + server.crt for old IP 192.168.50.229
  const first = makeMgr().ensureServerCertSync();
  assert.equal(first.updated, true);
  assert.ok(first.key && first.cert);
  const firstKeyPem = first.key.toString('utf8');
  const firstCert = new crypto.X509Certificate(first.cert);
  assert.equal(firstCert.verify(new crypto.X509Certificate(caPem).publicKey), true);
  assert.equal(firstCert.checkIP('192.168.50.229'), '192.168.50.229');
  assert.equal(firstCert.checkIP('192.168.10.46'), undefined);
  assert.deepEqual(listLeftoverTmps(dir), []);

  // Second boot on same IP is a clean no-op
  const steady = makeMgr().ensureServerCertSync();
  assert.equal(steady.updated, false);
  assert.equal(steady.reason, 'valid');
  assert.equal(new crypto.X509Certificate(steady.cert).serialNumber, firstCert.serialNumber);

  // Switch Wi-Fi to new IP 192.168.10.46 and restart: reuses server.key, re-signs with CA
  currentIp = '192.168.10.46';
  const resigned = makeMgr().ensureServerCertSync();
  assert.equal(resigned.updated, true);
  assert.equal(resigned.reason, 'missing_ip:192.168.10.46');
  assert.equal(resigned.key.toString('utf8'), firstKeyPem);
  const newCert = new crypto.X509Certificate(resigned.cert);
  assert.notEqual(newCert.serialNumber, firstCert.serialNumber);
  assert.equal(newCert.verify(new crypto.X509Certificate(caPem).publicKey), true);
  assert.equal(newCert.checkIP('192.168.10.46'), '192.168.10.46');
  assert.equal(newCert.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(newCert.checkIP('::1'), '::1');
  assert.equal(newCert.checkHost('dev-macbook-air.local'), 'dev-macbook-air.local');
  assert.equal(newCert.checkHost('localhost'), 'localhost');
  assert.match(fs.readFileSync(path.join(dir, 'server-ext.cnf'), 'utf8'), /IP:192\.168\.10\.46/);
  assert.deepEqual(listLeftoverTmps(dir), []);
});

test('runtime IP change hot-reloads live HTTPS server via setSecureContext and ignores transient Wi-Fi drop', async t => {
  const { dir, caPem } = createTempCa(t);
  let currentIps = ['192.168.10.46'];
  const mgr = createTlsCertManager({
    CERTS_DIR: dir,
    getHostname: () => 'dev-macbook-air',
    getNetworkInterfaces: () => ({
      en0: currentIps.map(address => ({ address, family: 'IPv4', internal: false })),
    }),
  });

  const boot = mgr.ensureServerCertSync();
  assert.equal(boot.updated, true);
  const server = https.createServer({ key: boot.key, cert: boot.cert }, (_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const fetchPeerCert = () => new Promise((resolve, reject) => {
    const req = https.get({ host: '127.0.0.1', port, ca: caPem, agent: false }, res => {
      const peer = res.socket.getPeerX509Certificate();
      res.resume();
      res.on('end', () => resolve(peer));
    });
    req.on('error', reject);
  });

  const beforePeer = await fetchPeerCert();
  assert.equal(beforePeer.checkIP('192.168.10.46'), '192.168.10.46');
  assert.equal(beforePeer.checkIP('10.0.88.5'), undefined);

  // Transient Wi-Fi disconnect (0 LAN IPs) should NOT churn the cert
  currentIps = [];
  const dropRes = await mgr.syncServerCertAsync(server);
  assert.equal(dropRes.updated, false);
  assert.equal(dropRes.reason, 'valid');

  // Switch to a new LAN IP; overlapping calls serialize cleanly
  currentIps = ['10.0.88.5'];
  const [r1, r2] = await Promise.all([mgr.syncServerCertAsync(server), mgr.syncServerCertAsync(server)]);
  assert.equal(r1.updated, true);
  assert.equal(r1, r2);

  // Live HTTPS server immediately presents the newly signed certificate
  const afterPeer = await fetchPeerCert();
  assert.notEqual(afterPeer.serialNumber, beforePeer.serialNumber);
  assert.equal(afterPeer.checkIP('10.0.88.5'), '10.0.88.5');
  assert.deepEqual(listLeftoverTmps(dir), []);

  // Approaching expiry (1-day cert vs 30-day renew window) triggers renewal even without IP change
  const shortLivedMgr = createTlsCertManager({
    CERTS_DIR: dir,
    TLS_VALIDITY_DAYS: 1,
    TLS_RENEW_BEFORE_MS: 0,
    getHostname: () => 'dev-macbook-air',
    getNetworkInterfaces: () => ({ en0: [{ address: '10.0.88.5', family: 'IPv4', internal: false }] }),
  });
  fs.unlinkSync(path.join(dir, 'server.crt'));
  assert.equal(shortLivedMgr.ensureServerCertSync().updated, true);
  const renewMgr = createTlsCertManager({
    CERTS_DIR: dir,
    getHostname: () => 'dev-macbook-air',
    getNetworkInterfaces: () => ({ en0: [{ address: '10.0.88.5', family: 'IPv4', internal: false }] }),
  });
  const renewRes = await renewMgr.syncServerCertAsync(server);
  assert.equal(renewRes.updated, true);
  assert.equal(renewRes.reason, 'expiring_soon');
  const renewedPeer = await fetchPeerCert();
  assert.ok(renewedPeer.validToDate.getTime() > Date.now() + 700 * 24 * 60 * 60 * 1000);
});

test('missing CA or openssl failure falls back gracefully without clobbering existing server.crt', t => {
  const { dir } = createTempCa(t);
  let currentIp = '192.168.10.46';
  const baseMgr = createTlsCertManager({
    CERTS_DIR: dir,
    getHostname: () => 'dev-macbook-air',
    getNetworkInterfaces: () => ({ en0: [{ address: currentIp, family: 'IPv4', internal: false }] }),
  });
  const boot = baseMgr.ensureServerCertSync();
  assert.equal(boot.updated, true);
  const savedCertText = fs.readFileSync(path.join(dir, 'server.crt'), 'utf8');

  // OpenSSL failure keeps existing cert intact
  currentIp = '192.168.99.9';
  const brokenMgr = createTlsCertManager({
    CERTS_DIR: dir,
    OPENSSL_BIN: '/nonexistent/openssl',
    getHostname: () => 'dev-macbook-air',
    getNetworkInterfaces: () => ({ en0: [{ address: currentIp, family: 'IPv4', internal: false }] }),
  });
  const failRes = brokenMgr.ensureServerCertSync();
  assert.equal(failRes.updated, false);
  assert.equal(failRes.reason, 'sign_failed');
  assert.equal(failRes.cert.toString('utf8'), savedCertText);
  assert.equal(fs.readFileSync(path.join(dir, 'server.crt'), 'utf8'), savedCertText);
  assert.deepEqual(listLeftoverTmps(dir), []);

  // Missing CA key keeps existing cert intact
  fs.unlinkSync(path.join(dir, 'antigravity-lan-ca.key'));
  const noCaRes = baseMgr.ensureServerCertSync();
  assert.equal(noCaRes.updated, false);
  assert.equal(noCaRes.reason, 'ca_missing');
  assert.equal(noCaRes.cert.toString('utf8'), savedCertText);
});
