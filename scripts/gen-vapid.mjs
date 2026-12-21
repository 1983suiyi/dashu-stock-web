/**
 * 生成一对 VAPID 密钥，用于 Web Push 后台推送。
 *
 * 用法：npm run gen:vapid
 * 把输出的三行写入 .env（或系统环境变量）后重启服务即可启用后台推送。
 */
import { generateVapidKeys } from '../server/web-push.mjs'

const { publicKey, privateKey } = generateVapidKeys()
console.log('# 将以下内容写入 .env（或系统环境变量），重启服务生效')
console.log(`VAPID_PUBLIC_KEY=${publicKey}`)
console.log(`VAPID_PRIVATE_KEY=${privateKey}`)
console.log('VAPID_SUBJECT=mailto:you@example.com')
