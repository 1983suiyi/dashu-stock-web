/**
 * Web Push 发送实现（零第三方依赖，仅用 node:crypto 与全局 fetch）。
 *
 * 覆盖两项标准能力：
 * - RFC 8292 VAPID：为每次推送生成 ES256(ECDSA P-256) 的 JWT 鉴权头。
 * - RFC 8291 + RFC 8188：把 JSON 负载加密成 aes128gcm 记录体。
 *
 * 之所以自己实现而不引入 web-push 依赖，是为了与项目「运行层零 node_modules」
 * 的部署方式保持一致（Dockerfile 运行层只拷贝 dist 与 server）。
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto'

/** aes128gcm 单条记录长度上限，取标准推荐值 */
const RECORD_SIZE = 4096
/** 推送保留时长（秒），默认 4 周 */
const DEFAULT_TTL_SECONDS = 4 * 7 * 24 * 60 * 60

const b64url = (value) => Buffer.from(value).toString('base64url')
const fromB64url = (value) => Buffer.from(String(value ?? ''), 'base64url')

/**
 * 生成一对 VAPID 密钥。
 * @returns {{ publicKey: string, privateKey: string }} base64url 编码的公钥（65 字节未压缩点）与私钥（32 字节）
 */
export const generateVapidKeys = () => {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    publicKey: b64url(ecdh.getPublicKey()),
    privateKey: b64url(ecdh.getPrivateKey()),
  }
}

/**
 * 从环境变量读取 VAPID 配置。
 * 未配置完整密钥时返回 null，调用方据此关闭后台推送。
 */
export const loadVapidConfig = () => {
  const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim()
  const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim()
  const subject = (process.env.VAPID_SUBJECT || 'mailto:admin@example.com').trim()
  if (!publicKey || !privateKey) return null
  return { publicKey, privateKey, subject }
}

/**
 * 生成 VAPID 鉴权 JWT（RFC 8292）。
 * @param {string} endpoint 订阅端点，用于取 aud（推送服务源）
 * @param {{ publicKey: string, privateKey: string, subject: string }} vapid
 */
export const createVapidJwt = (endpoint, vapid) => {
  const publicKey = fromB64url(vapid.publicKey)
  if (publicKey.length !== 65) {
    throw new Error('VAPID_PUBLIC_KEY 不是合法的 P-256 未压缩公钥')
  }
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: b64url(publicKey.subarray(1, 33)),
    y: b64url(publicKey.subarray(33, 65)),
    d: vapid.privateKey,
  }
  const key = createPrivateKey({ key: jwk, format: 'jwk' })

  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  const issuedAt = Math.floor(Date.now() / 1000)
  const payload = b64url(
    JSON.stringify({
      aud: new URL(endpoint).origin,
      exp: issuedAt + 12 * 60 * 60,
      sub: vapid.subject,
    }),
  )
  const signingInput = `${header}.${payload}`
  const signature = sign('sha256', Buffer.from(signingInput), {
    key,
    dsaEncoding: 'ieee-p1363',
  })
  return `${signingInput}.${b64url(signature)}`
}

/**
 * 按 RFC 8291 加密推送负载，产出 aes128gcm 记录体（RFC 8188）。
 * @param {string} payload 待发送的 JSON 字符串
 * @param {string} p256dh 订阅公钥（base64url，65 字节未压缩点）
 * @param {string} auth 订阅鉴权密钥（base64url，16 字节）
 * @returns {Buffer} 可直接作为请求体发送的二进制
 */
export const encryptPayload = (payload, p256dh, auth) => {
  const uaPublic = fromB64url(p256dh)
  const authSecret = fromB64url(auth)
  if (uaPublic.length !== 65) {
    throw new Error('订阅 p256dh 长度非法')
  }
  if (authSecret.length !== 16) {
    throw new Error('订阅 auth 长度非法')
  }

  const as = createECDH('prime256v1')
  as.generateKeys()
  const asPublic = as.getPublicKey()
  const ecdhSecret = as.computeSecret(uaPublic)

  const salt = randomBytes(16)
  // 第一步：以 auth_secret 为盐提取，再用 key_info 扩展得到 IKM（RFC 8291 §3.4）
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    uaPublic,
    asPublic,
  ])
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32))

  // 第二步：以记录盐为盐，派生内容密钥与随机数（RFC 8188 §2.1）
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
  )
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
  )

  // 末条记录以 0x02 作填充分隔符
  const plaintext = Buffer.concat([Buffer.from(payload, 'utf8'), Buffer.from([2])])
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag()
  const encrypted = Buffer.concat([ciphertext, tag])

  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(RECORD_SIZE, 0)
  const idlen = Buffer.from([asPublic.length])
  return Buffer.concat([salt, rs, idlen, asPublic, encrypted])
}

/**
 * 向一个推送订阅发送消息。
 * @param {{ endpoint: string, p256dh: string, auth: string }} subscription
 * @param {object} payload 会被 JSON 序列化后推送
 * @param {{ vapid: object, ttl?: number }} options
 * @returns {Promise<{ ok: boolean, status: number, gone: boolean }>}
 */
export const sendPush = async (subscription, payload, { vapid, ttl = DEFAULT_TTL_SECONDS } = {}) => {
  const jwt = createVapidJwt(subscription.endpoint, vapid)
  const body = encryptPayload(JSON.stringify(payload), subscription.p256dh, subscription.auth)
  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapid.publicKey}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      'Content-Length': String(body.length),
    },
    body,
  })
  return {
    ok: response.ok,
    status: response.status,
    // 404/410 表示订阅已失效，调用方应删除
    gone: response.status === 404 || response.status === 410,
  }
}
