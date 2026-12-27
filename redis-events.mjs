import { createClient } from 'redis'

export async function connectMatchEvents(url, onEvent, onError) {
  const publisher = createClient({
    url,
    disableOfflineQueue: true,
    socket: {
      connectTimeout: 1500,
      reconnectStrategy: (retries) => (retries < 2 ? 100 * (retries + 1) : false),
    },
  })
  const subscriber = publisher.duplicate()
  const channel = 'krikbuzz:demo:events'

  publisher.on('error', onError)
  subscriber.on('error', onError)
  try {
    await Promise.all([publisher.connect(), subscriber.connect()])
    await subscriber.subscribe(channel, onEvent)
  } catch (error) {
    if (publisher.isOpen) publisher.destroy()
    if (subscriber.isOpen) subscriber.destroy()
    throw error
  }

  return {
    publish: () => publisher.publish(channel, 'commit'),
    close() {
      if (subscriber.isOpen) subscriber.destroy()
      if (publisher.isOpen) publisher.destroy()
    },
  }
}
