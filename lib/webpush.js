'use strict';
const crypto = require('node:crypto');

/** Generate a fresh ECDSA P-256 VAPID keypair (uncompressed base64url public key + PKCS8 PEM private key). */
function generateVapidKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const rawPub = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]);
  return {
    publicKey: rawPub.toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' })
  };
}

/** Build the RFC 8292 VAPID Authorization header for a push endpoint. */
function buildVapidAuthHeader(endpoint, subject, publicKey, privateKeyPem) {
  const aud = new URL(endpoint).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ aud, exp, sub: subject })).toString('base64url');
  const input = `${header}.${payload}`;
  const sig = crypto.sign('sha256', Buffer.from(input), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363'
  }).toString('base64url');
  return `vapid t=${input}.${sig}, k=${publicKey}`;
}

/** Encrypt a UTF-8 push payload using RFC 8291 (aes128gcm). */
function encryptPayload(payloadStr, p256dhB64, authB64) {
  const clientPub = Buffer.from(p256dhB64, 'base64url');
  const authSecret = Buffer.from(authB64, 'base64url');
  if (clientPub.length !== 65 || clientPub[0] !== 0x04) {
    throw new Error('Invalid p256dh public key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid auth secret');
  }

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const serverPub = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(clientPub);
  const salt = crypto.randomBytes(16);

  const info = Buffer.concat([Buffer.from('WebPush: info\0'), clientPub, serverPub]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, info, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const plaintext = Buffer.concat([Buffer.from(payloadStr, 'utf8'), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([serverPub.length]), serverPub]);
  return Buffer.concat([header, encrypted]);
}

/**
 * Send a Web Push message to a single subscription.
 * Returns { ok, status, gone } where gone=true means the subscription is expired/revoked (404/410).
 */
async function sendWebPush(subscription, payloadObj, vapid) {
  const body = encryptPayload(JSON.stringify(payloadObj), subscription.p256dh, subscription.auth);
  const authHeader = buildVapidAuthHeader(
    subscription.endpoint,
    vapid.subject || 'mailto:noreply@localhost',
    vapid.publicKey,
    vapid.privateKey
  );
  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'TTL': '86400',
      'Urgency': 'high',
      'Authorization': authHeader
    },
    body,
    signal: AbortSignal.timeout(10000)
  });
  return {
    ok: res.ok,
    status: res.status,
    gone: res.status === 404 || res.status === 410
  };
}

module.exports = { generateVapidKeys, buildVapidAuthHeader, encryptPayload, sendWebPush };
