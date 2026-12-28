'use strict';
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');

const DEFAULT_VALIDITY_DAYS = 730;
const DEFAULT_RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
const OPENSSL_TIMEOUT_MS = 10000;

const PRIVATE_LAN_V4 = (() => {
  const bl = new net.BlockList();
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('100.64.0.0', 10, 'ipv4');
  return bl;
})();

const ULA_V6 = (() => {
  const bl = new net.BlockList();
  bl.addSubnet('fc00::', 7, 'ipv6');
  return bl;
})();

function isPrivateLanIPv4(ip) {
  return net.isIP(ip) === 4 && PRIVATE_LAN_V4.check(ip, 'ipv4');
}

function isPrivateLanIPv6(ip) {
  return net.isIP(ip) === 6 && ULA_V6.check(ip, 'ipv6');
}

function sanitizeDnsHost(raw) {
  const cleaned = String(raw || '').trim().replace(/\.$/, '');
  if (!cleaned || cleaned.length > 253) return '';
  if (net.isIP(cleaned) !== 0) return '';
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(cleaned)
    ? cleaned
    : '';
}

function buildServerExtConfig(desired) {
  const entries = [
    ...desired.dns.map(host => `DNS:${host}`),
    ...desired.ips.map(ip => `IP:${ip}`),
  ];
  return [
    'authorityKeyIdentifier = keyid,issuer',
    'basicConstraints = CA:FALSE',
    'keyUsage = digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${entries.join(',')}`,
    '',
  ].join('\n');
}

function randomSerialHex() {
  const bytes = crypto.randomBytes(8);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return `0x${bytes.toString('hex')}`;
}

function keysMatch(cert, keyPem) {
  const expectedDer = crypto.createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
  const actualDer = cert.publicKey.export({ type: 'spki', format: 'der' });
  return expectedDer.equals(actualDer);
}

function evaluateCert(cert, caCert, keyPem, desired, nowMs, renewBeforeMs) {
  if (!cert) return { ok: false, reason: 'missing_cert' };
  if (caCert && !cert.verify(caCert.publicKey)) return { ok: false, reason: 'ca_mismatch' };
  if (keyPem && !keysMatch(cert, keyPem)) return { ok: false, reason: 'key_mismatch' };
  if (cert.validFromDate.getTime() > nowMs) return { ok: false, reason: 'not_yet_valid' };
  if (cert.validToDate.getTime() <= nowMs + renewBeforeMs) return { ok: false, reason: 'expiring_soon' };
  for (const host of desired.dns) {
    if (!cert.checkHost(host)) return { ok: false, reason: `missing_dns:${host}` };
  }
  for (const ip of desired.ips) {
    if (!cert.checkIP(ip)) return { ok: false, reason: `missing_ip:${ip}` };
  }
  return { ok: true, reason: 'valid' };
}

function execFileAsync(bin, args, options) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function unlinkQuiet(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    /* best effort */
  }
}

function createTlsCertManager(ctx = {}) {
  const CERTS_DIR = ctx.CERTS_DIR;
  const EXTRA_ALLOWED_HOSTS = ctx.EXTRA_ALLOWED_HOSTS || new Set();
  const OPENSSL_BIN = ctx.OPENSSL_BIN || '/usr/bin/openssl';
  const VALIDITY_DAYS = Number(ctx.TLS_VALIDITY_DAYS || DEFAULT_VALIDITY_DAYS);
  const RENEW_BEFORE_MS = Number(ctx.TLS_RENEW_BEFORE_MS ?? DEFAULT_RENEW_BEFORE_MS);
  const log = ctx.log || (() => {});
  const getInterfaces = ctx.getNetworkInterfaces || (() => os.networkInterfaces());
  const getHostname = ctx.getHostname || (() => os.hostname());
  const getNow = ctx.now || (() => Date.now());

  const caCrtPath = path.join(CERTS_DIR, 'antigravity-lan-ca.crt');
  const caKeyPath = path.join(CERTS_DIR, 'antigravity-lan-ca.key');
  const serverKeyPath = path.join(CERTS_DIR, 'server.key');
  const serverCrtPath = path.join(CERTS_DIR, 'server.crt');
  const serverExtPath = path.join(CERTS_DIR, 'server-ext.cnf');

  let cachedCert = null;
  let cachedCaCert = null;
  let cachedKeyPem = null;
  let inFlight = null;

  function collectDesiredSans() {
    const rawHost = String(getHostname() || '').replace(/\.local$/i, '');
    const cleanBase = sanitizeDnsHost(rawHost);
    const localHost = cleanBase && cleanBase.toLowerCase() !== 'localhost' ? `${cleanBase}.local` : 'localhost';
    const cn = localHost;
    const dnsList = [];
    const dnsSeen = new Set();
    const addDns = (host) => {
      const clean = sanitizeDnsHost(host);
      if (!clean) return;
      const lower = clean.toLowerCase();
      if (dnsSeen.has(lower)) return;
      dnsSeen.add(lower);
      dnsList.push(clean);
    };
    addDns(localHost);
    addDns('localhost');

    const ipList = [];
    const ipSeen = new Set();
    const addIp = (rawIp) => {
      const ip = String(rawIp || '').split('%')[0].trim();
      if (!ip || net.isIP(ip) === 0) return;
      const lower = ip.toLowerCase();
      if (ipSeen.has(lower)) return;
      ipSeen.add(lower);
      ipList.push(ip);
    };

    const ifaces = getInterfaces() || {};
    const orderedNames = [
      ...['en0', 'en1'].filter(name => Object.prototype.hasOwnProperty.call(ifaces, name)),
      ...Object.keys(ifaces).filter(name => name !== 'en0' && name !== 'en1').sort(),
    ];
    for (const name of orderedNames) {
      for (const item of ifaces[name] || []) {
        if (!item || item.internal || !item.address) continue;
        const addr = String(item.address).split('%')[0];
        if ((item.family === 'IPv4' || item.family === 4) && isPrivateLanIPv4(addr)) addIp(addr);
        else if ((item.family === 'IPv6' || item.family === 6) && isPrivateLanIPv6(addr)) addIp(addr);
      }
    }
    if (typeof ctx.getLanIPv4 === 'function') {
      const lanIp = String(ctx.getLanIPv4() || '').trim();
      if (net.isIP(lanIp) === 4 && lanIp !== '127.0.0.1') addIp(lanIp);
    }
    for (const extra of EXTRA_ALLOWED_HOSTS) {
      const val = String(extra || '').trim();
      if (!val) continue;
      if (net.isIP(val) !== 0) addIp(val);
      else addDns(val);
    }
    addIp('127.0.0.1');
    addIp('::1');
    return { cn, dns: dnsList, ips: ipList };
  }

  function readExistingMaterial() {
    const hasCa = fs.existsSync(caCrtPath) && fs.existsSync(caKeyPath);
    const caPem = hasCa ? fs.readFileSync(caCrtPath) : null;
    const caCert = caPem ? new crypto.X509Certificate(caPem) : null;
    const keyPem = fs.existsSync(serverKeyPath) ? fs.readFileSync(serverKeyPath) : null;
    const certPem = fs.existsSync(serverCrtPath) ? fs.readFileSync(serverCrtPath) : null;
    let cert = null;
    if (certPem) {
      try {
        cert = new crypto.X509Certificate(certPem);
      } catch {
        cert = null;
      }
    }
    return { hasCa, caCert, keyPem, certPem, cert };
  }

  function makeTempPaths() {
    const tag = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    return {
      tmpKey: path.join(CERTS_DIR, `.server-key.${tag}.tmp`),
      tmpExt: path.join(CERTS_DIR, `.server-ext.${tag}.tmp`),
      tmpCsr: path.join(CERTS_DIR, `.server-csr.${tag}.tmp`),
      tmpCrt: path.join(CERTS_DIR, `.server-crt.${tag}.tmp`),
    };
  }

  function commitSignedCert(tmpCrt, tmpExt, caCert, keyPem, desired) {
    const newCertPem = fs.readFileSync(tmpCrt);
    const newCert = new crypto.X509Certificate(newCertPem);
    const check = evaluateCert(newCert, caCert, keyPem, desired, Date.now(), 0);
    if (!check.ok) {
      throw new Error(`Signed certificate verification failed (${check.reason})`);
    }
    fs.chmodSync(tmpCrt, 0o644);
    fs.chmodSync(tmpExt, 0o644);
    fs.renameSync(tmpCrt, serverCrtPath);
    fs.renameSync(tmpExt, serverExtPath);
    cachedCert = newCert;
    cachedCaCert = caCert;
    cachedKeyPem = keyPem;
    return { key: keyPem, cert: newCertPem, x509: newCert };
  }

  function signServerCertSync(desired, caCert, existingKeyPem) {
    const temps = makeTempPaths();
    let keyPem = existingKeyPem;
    try {
      if (!keyPem) {
        execFileSync(OPENSSL_BIN, ['genrsa', '-out', temps.tmpKey, '2048'], {
          timeout: OPENSSL_TIMEOUT_MS,
          stdio: 'pipe',
        });
        fs.chmodSync(temps.tmpKey, 0o600);
        fs.renameSync(temps.tmpKey, serverKeyPath);
        keyPem = fs.readFileSync(serverKeyPath);
      }
      fs.writeFileSync(temps.tmpExt, buildServerExtConfig(desired), { mode: 0o600, flag: 'wx' });
      execFileSync(OPENSSL_BIN, ['req', '-new', '-key', serverKeyPath, '-subj', `/CN=${desired.cn}`, '-out', temps.tmpCsr], {
        timeout: OPENSSL_TIMEOUT_MS,
        stdio: 'pipe',
      });
      execFileSync(OPENSSL_BIN, [
        'x509', '-req', '-in', temps.tmpCsr, '-CA', caCrtPath, '-CAkey', caKeyPath,
        '-set_serial', randomSerialHex(), '-days', String(VALIDITY_DAYS), '-sha256',
        '-extfile', temps.tmpExt, '-out', temps.tmpCrt,
      ], { timeout: OPENSSL_TIMEOUT_MS, stdio: 'pipe' });
      return commitSignedCert(temps.tmpCrt, temps.tmpExt, caCert, keyPem, desired);
    } finally {
      unlinkQuiet(temps.tmpKey);
      unlinkQuiet(temps.tmpCsr);
      unlinkQuiet(temps.tmpExt);
      unlinkQuiet(temps.tmpCrt);
    }
  }

  async function signServerCertAsync(desired, caCert, existingKeyPem) {
    const temps = makeTempPaths();
    let keyPem = existingKeyPem;
    try {
      if (!keyPem) {
        await execFileAsync(OPENSSL_BIN, ['genrsa', '-out', temps.tmpKey, '2048'], { timeout: OPENSSL_TIMEOUT_MS });
        fs.chmodSync(temps.tmpKey, 0o600);
        fs.renameSync(temps.tmpKey, serverKeyPath);
        keyPem = fs.readFileSync(serverKeyPath);
      }
      fs.writeFileSync(temps.tmpExt, buildServerExtConfig(desired), { mode: 0o600, flag: 'wx' });
      await execFileAsync(OPENSSL_BIN, ['req', '-new', '-key', serverKeyPath, '-subj', `/CN=${desired.cn}`, '-out', temps.tmpCsr], {
        timeout: OPENSSL_TIMEOUT_MS,
      });
      await execFileAsync(OPENSSL_BIN, [
        'x509', '-req', '-in', temps.tmpCsr, '-CA', caCrtPath, '-CAkey', caKeyPath,
        '-set_serial', randomSerialHex(), '-days', String(VALIDITY_DAYS), '-sha256',
        '-extfile', temps.tmpExt, '-out', temps.tmpCrt,
      ], { timeout: OPENSSL_TIMEOUT_MS });
      return commitSignedCert(temps.tmpCrt, temps.tmpExt, caCert, keyPem, desired);
    } finally {
      unlinkQuiet(temps.tmpKey);
      unlinkQuiet(temps.tmpCsr);
      unlinkQuiet(temps.tmpExt);
      unlinkQuiet(temps.tmpCrt);
    }
  }

  function ensureServerCertSync() {
    const desired = collectDesiredSans();
    let existing;
    try {
      existing = readExistingMaterial();
    } catch (err) {
      log(`TLS certificate inspection failed: ${err?.message || 'unknown'}`);
      return { updated: false, key: null, cert: null, reason: 'read_error' };
    }
    if (!existing.hasCa) {
      cachedCert = existing.cert;
      cachedKeyPem = existing.keyPem;
      return { updated: false, key: existing.keyPem, cert: existing.certPem, reason: 'ca_missing' };
    }
    const status = evaluateCert(existing.cert, existing.caCert, existing.keyPem, desired, getNow(), RENEW_BEFORE_MS);
    if (status.ok) {
      cachedCert = existing.cert;
      cachedCaCert = existing.caCert;
      cachedKeyPem = existing.keyPem;
      return { updated: false, key: existing.keyPem, cert: existing.certPem, reason: 'valid' };
    }
    try {
      const signed = signServerCertSync(desired, existing.caCert, existing.keyPem);
      log(`TLS server certificate auto-signed (${status.reason}) with SANs: ${desired.ips.join(', ')}`);
      return { updated: true, key: signed.key, cert: signed.cert, reason: status.reason };
    } catch (err) {
      log(`WARNING: TLS certificate auto-sign failed (${status.reason}): ${err?.message || 'unknown'}`);
      cachedCert = existing.cert;
      cachedCaCert = existing.caCert;
      cachedKeyPem = existing.keyPem;
      return { updated: false, key: existing.keyPem, cert: existing.certPem, reason: 'sign_failed' };
    }
  }

  async function syncServerCertAsync(httpsServer) {
    if (ctx.lifecycle?.shuttingDown) return { updated: false, reason: 'shutting_down' };
    if (inFlight) return inFlight;
    const desired = collectDesiredSans();
    if (cachedCert && cachedKeyPem) {
      const quick = evaluateCert(cachedCert, null, null, desired, getNow(), RENEW_BEFORE_MS);
      if (quick.ok) return { updated: false, reason: 'valid' };
    }
    const run = (async () => {
      let existing;
      try {
        existing = readExistingMaterial();
      } catch (err) {
        log(`TLS certificate inspection failed: ${err?.message || 'unknown'}`);
        return { updated: false, reason: 'read_error' };
      }
      if (!existing.hasCa) return { updated: false, reason: 'ca_missing' };
      const status = evaluateCert(existing.cert, existing.caCert, existing.keyPem, desired, getNow(), RENEW_BEFORE_MS);
      if (status.ok) {
        cachedCert = existing.cert;
        cachedCaCert = existing.caCert;
        cachedKeyPem = existing.keyPem;
        return { updated: false, reason: 'valid' };
      }
      try {
        const signed = await signServerCertAsync(desired, existing.caCert, existing.keyPem);
        if (httpsServer && typeof httpsServer.setSecureContext === 'function' && !ctx.lifecycle?.shuttingDown) {
          httpsServer.setSecureContext({ key: signed.key, cert: signed.cert });
        }
        log(`TLS server certificate hot-reloaded (${status.reason}) with SANs: ${desired.ips.join(', ')}`);
        return { updated: true, key: signed.key, cert: signed.cert, reason: status.reason };
      } catch (err) {
        log(`WARNING: TLS certificate hot-reload failed (${status.reason}): ${err?.message || 'unknown'}`);
        return { updated: false, reason: 'sign_failed' };
      }
    })();
    inFlight = run;
    try {
      return await run;
    } finally {
      if (inFlight === run) inFlight = null;
    }
  }

  return {
    collectDesiredSans,
    evaluateCert: (cert, caCert, keyPem, desired, nowMs = getNow()) =>
      evaluateCert(cert, caCert, keyPem, desired, nowMs, RENEW_BEFORE_MS),
    ensureServerCertSync,
    syncServerCertAsync,
  };
}

module.exports = {
  createTlsCertManager,
  isPrivateLanIPv4,
  isPrivateLanIPv6,
  sanitizeDnsHost,
  buildServerExtConfig,
};
