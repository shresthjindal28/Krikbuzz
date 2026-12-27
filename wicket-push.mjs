import { sendNotification } from 'web-push'

export function createWicketPush(env, send = sendNotification) {
  const { PUSH_SUBJECT: subject, PUSH_PUBLIC_KEY: publicKey, PUSH_PRIVATE_KEY: privateKey } = env
  if (!subject || !publicKey || !privateKey) return null

  return {
    publicKey,
    async send(subscription, ball) {
      const payload = JSON.stringify({
        title: `Wicket! ${ball.batter} is out`,
        body: `${ball.team} ${ball.score.runs}/${ball.score.wickets} (${ball.score.overs} overs)`,
        seq: ball.seq,
      })
      await send(subscription, payload, {
        vapidDetails: { subject, publicKey, privateKey },
        TTL: 60,
        timeout: 5000,
      })
    },
  }
}

export function pushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    const host = url.hostname
    const knownHost =
      host === 'fcm.googleapis.com' ||
      host === 'updates.push.services.mozilla.com' ||
      host.endsWith('.push.apple.com') ||
      host.endsWith('.notify.windows.com')

    if (url.protocol === 'https:' && knownHost && !url.port && !url.username && !url.password && !url.hash) {
      return url.href
    }
  } catch {
    return null
  }
  return null
}

export function pushSubscription(body) {
  const endpoint = pushEndpoint(body.endpoint)
  const { p256dh, auth } = body.keys ?? {}
  if (!endpoint || typeof p256dh !== 'string' || typeof auth !== 'string') return null
  if (!/^[A-Za-z0-9_-]{87}$/.test(p256dh) || !/^[A-Za-z0-9_-]{22}$/.test(auth)) return null
  return { endpoint, keys: { p256dh, auth } }
}
