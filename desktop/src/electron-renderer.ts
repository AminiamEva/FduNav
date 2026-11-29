import {invoke} from '@tauri-apps/api/core'
import {listen, type UnlistenFn} from '@tauri-apps/api/event'

type Listener = (event: undefined, payload: never) => void
type Reply = {value: unknown; pluginOrigins?: Record<string, string>}
const listeners = new Map<string, Map<Listener, Promise<UnlistenFn>>>()

export const contextBridge = {
    exposeInMainWorld(name: string, value: unknown) {
        Object.defineProperty(window, name, {value})
    },
}

export const ipcRenderer = {
    async invoke(channel: string, ...args: unknown[]) {
        const reply = await invoke<Reply>('service_call', {channel, args})
        if (reply.pluginOrigins) Reflect.set(window, 'fdunavPluginOrigins', reply.pluginOrigins)
        return reply.value
    },
    send(channel: string, ...args: unknown[]) {
        void this.invoke(channel, ...args).catch(console.error)
    },
    on(channel: string, listener: Listener) {
        const byChannel = listeners.get(channel) ?? new Map()
        listeners.set(channel, byChannel)
        byChannel.set(listener, listen<{channel: string; payload: never}>('service-event', ({payload}) => {
            if (payload.channel === channel) listener(undefined, payload.payload)
        }))
    },
    removeListener(channel: string, listener: Listener) {
        const byChannel = listeners.get(channel)
        const unlisten = byChannel?.get(listener)
        byChannel?.delete(listener)
        if (unlisten) void unlisten.then(stop => stop()).catch(console.error)
    },
}

document.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !(event.target instanceof Element)) return
    if (event.target.closest('button,a,input,select,textarea,[role=button]')) return
    if (event.target.closest('.window-titlebar,.plugin-drag-region')) {
        void invoke('drag_main_window').catch(console.error)
    }
})
document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'p') {
        event.preventDefault()
        ipcRenderer.send('plugins:enter-safe-mode')
    }
})
