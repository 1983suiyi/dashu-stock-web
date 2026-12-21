/**
 * 浏览器后台推送（Web Push）客户端能力封装。
 *
 * 与服务端 server/price-alert.mjs、public/sw.js 配合：
 * 注册 Service Worker → 订阅 PushManager → 把订阅上报给服务端保存，
 * 之后即使关闭页面/浏览器，服务端命中的提醒也会由 SW 弹出系统通知。
 */
import { apiGet, apiSend } from '../auth/api'

const SW_URL = '/sw.js'

/** 后台推送可用状态 */
export type PushState =
  | 'unsupported' // 浏览器不支持
  | 'default' // 未申请权限
  | 'denied' // 权限被拒绝
  | 'granted' // 有权限但尚未订阅
  | 'subscribed' // 已订阅，服务端可后台推送

export const isPushSupported = (): boolean =>
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  'PushManager' in window &&
  'Notification' in window

const urlBase64ToUint8Array = (base64: string) => {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(normalized)
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i)
  return bytes
}

const getVapidPublicKey = async (): Promise<{ enabled: boolean; publicKey: string }> => {
  const result = await apiGet<{ enabled: boolean; publicKey: string }>(
    '/api/push/vapid-public-key',
  )
  return result.ok ? result.data : { enabled: false, publicKey: '' }
}

/** 读取当前后台推送状态 */
export const getPushState = async (): Promise<PushState> => {
  if (!isPushSupported()) return 'unsupported'
  if (Notification.permission === 'denied') return 'denied'
  if (Notification.permission !== 'granted') return 'default'
  try {
    const registration = await navigator.serviceWorker.getRegistration(SW_URL)
    const subscription = await registration?.pushManager.getSubscription()
    return subscription ? 'subscribed' : 'granted'
  } catch {
    return 'granted'
  }
}

/** 上报订阅到服务端 */
const saveSubscription = async (subscription: PushSubscription): Promise<boolean> => {
  const json = subscription.toJSON()
  if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) return false
  const result = await apiSend<{ subscribed: boolean }>('/api/push/subscribe', 'POST', {
    endpoint: json.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
  })
  return result.ok
}

/**
 * 开启后台推送：申请通知权限 → 注册 SW → 订阅 → 上报服务端。
 * @returns 成功返回 { ok: true }，失败返回可展示的原因。
 */
export const enablePush = async (): Promise<{ ok: boolean; message?: string }> => {
  if (!isPushSupported()) {
    return { ok: false, message: '当前浏览器不支持后台推送（需 HTTPS 且支持 Service Worker）。' }
  }
  const { enabled, publicKey } = await getVapidPublicKey()
  if (!enabled || !publicKey) {
    return { ok: false, message: '服务端尚未启用后台推送，请联系管理员配置 VAPID 密钥。' }
  }
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') {
    return { ok: false, message: '未获得通知权限，请在浏览器站点设置中允许通知。' }
  }
  try {
    const registration = await navigator.serviceWorker.register(SW_URL)
    await navigator.serviceWorker.ready
    let subscription = await registration.pushManager.getSubscription()
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      })
    }
    const saved = await saveSubscription(subscription)
    if (!saved) return { ok: false, message: '订阅上报失败，请稍后重试。' }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : '开启后台推送失败。',
    }
  }
}

/** 关闭后台推送：通知服务端删除订阅并退订 */
export const disablePush = async (): Promise<void> => {
  if (!isPushSupported()) return
  try {
    const registration = await navigator.serviceWorker.getRegistration(SW_URL)
    const subscription = await registration?.pushManager.getSubscription()
    if (!subscription) return
    await apiSend('/api/push/unsubscribe', 'POST', { endpoint: subscription.endpoint })
    await subscription.unsubscribe()
  } catch {
    // 忽略退订失败；服务端仍会在推送返回 404/410 时自动清理
  }
}

/**
 * 页面加载时静默重同步：浏览器可能轮换订阅 endpoint，
 * 需要把最新订阅重新上报，避免服务端持有过期订阅。
 */
export const resyncPushSubscription = async (): Promise<void> => {
  if (!isPushSupported() || Notification.permission !== 'granted') return
  try {
    const registration = await navigator.serviceWorker.getRegistration(SW_URL)
    const subscription = await registration?.pushManager.getSubscription()
    if (subscription) await saveSubscription(subscription)
  } catch {
    // 静默失败，不影响页面
  }
}
