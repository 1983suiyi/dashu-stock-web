import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createECDH,
  createDecipheriv,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from 'node:crypto'
import { encryptPayload, createVapidJwt, generateVapidKeys } from '../server/web-push.mjs'

const b64url = (value) => Buffer.from(value).toString('base64url')
const fromB64url = (value) => Buffer.from(String(value), 'base64url')

/** 造一个模拟浏览器的订阅密钥对，返回订阅所需的 p256dh / auth 及解密用的私钥。 */
const makeSubscriber = () => {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    publicKey: ecdh.getPublicKey(),
    privateKey: ecdh.getPrivateKey(),
    p256dh: b64url(ecdh.getPublicKey()),
    auth: b64url(randomBytes(16)),
  }
}

/** 按 RFC 8291 / RFC 8188 解密 encryptPayload 的输出，用于验证往返一致。 */
const decrypt = (body, subscriber) => {
  const salt = body.subarray(0, 16)
  const idlen = body.readUInt8(20)
  const asPublic = body.subarray(21, 21 + idlen)
  const ciphertext = body.subarray(21 + idlen)
  const tag = ciphertext.subarray(ciphertext.length - 16)
  const data = ciphertext.subarray(0, ciphertext.length - 16)

  const ua = createECDH('prime256v1')
  ua.setPrivateKey(subscriber.privateKey)
  const ecdhSecret = ua.computeSecret(asPublic)

  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    subscriber.publicKey,
    asPublic,
  ])
  const ikm = Buffer.from(
    hkdfSync('sha256', ecdhSecret, fromB64url(subscriber.auth), keyInfo, 32),
  )
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
  )
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
  )
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(tag)
  const plaintext = Buffer.concat([decipher.update(data), decipher.final()])
  // 去掉末条记录的 0x02 分隔符
  assert.equal(plaintext[plaintext.length - 1], 2)
  return plaintext.subarray(0, plaintext.length - 1).toString('utf8')
}

test('generateVapidKeys 产出合法的 P-256 密钥对', () => {
  const { publicKey, privateKey } = generateVapidKeys()
  assert.equal(fromB64url(publicKey).length, 65)
  assert.equal(fromB64url(publicKey)[0], 4)
  assert.equal(fromB64url(privateKey).length, 32)
})

test('createVapidJwt 生成的 ES256 签名可被公钥验证', () => {
  const vapid = { ...generateVapidKeys(), subject: 'mailto:test@example.com' }
  const endpoint = 'https://fcm.googleapis.com/fcm/send/abc123'
  const jwt = createVapidJwt(endpoint, vapid)

  const [header, payload, signature] = jwt.split('.')
  assert.equal(header.length > 0, true)
  assert.equal(payload.length > 0, true)

  const parsedPayload = JSON.parse(fromB64url(payload).toString('utf8'))
  assert.equal(parsedPayload.aud, 'https://fcm.googleapis.com')
  assert.equal(parsedPayload.sub, 'mailto:test@example.com')

  const publicKey = fromB64url(vapid.publicKey)
  const keyObject = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: b64url(publicKey.subarray(1, 33)),
      y: b64url(publicKey.subarray(33, 65)),
    },
    format: 'jwk',
  })
  const valid = verify(
    'sha256',
    Buffer.from(`${header}.${payload}`),
    { key: keyObject, dsaEncoding: 'ieee-p1363' },
    fromB64url(signature),
  )
  assert.equal(valid, true)
})

test('encryptPayload 输出可被订阅方按 RFC 8291 解密还原', () => {
  const subscriber = makeSubscriber()
  const message = JSON.stringify({ title: '完美世界 到达目标价', body: '最新价 9.2600' })
  const body = encryptPayload(message, subscriber.p256dh, subscriber.auth)

  // 记录头：salt(16) + rs(4) + idlen(1) + keyid(65)
  assert.equal(body.readUInt8(20), 65)
  assert.equal(decrypt(body, subscriber), message)
})
