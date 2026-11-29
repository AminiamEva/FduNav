import {createCipheriv, createDecipheriv, randomBytes} from 'node:crypto'
import {EventEmitter} from 'node:events'
import {createReadStream, statSync} from 'node:fs'
import {createServer, type Server} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {Readable} from 'node:stream'
import {fileURLToPath, pathToFileURL} from 'node:url'
import type {BrowserWindowConstructorOptions, Cookie, CookiesSetDetails} from 'electron'
import {CookieJar} from 'tough-cookie'

export type {Cookie, CookiesSetDetails}
type Payload = Record<string, unknown>
const mainUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
const write = process.stdout.write.bind(process.stdout)
console.log = console.info = console.debug = (...args) => console.error(...args)
const send = (data: unknown) => write(JSON.stringify(data) + '\n')
let nextId = 0
const pending = new Map<number, {resolve: (value: any) => void; reject: (error: Error) => void}>()
function native<T = unknown>(method: string, params: Payload = {}): Promise<T> {
    const id = ++nextId
    return new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject})
        send({id, method, params})
    })
}
function notify(method: string, params: Payload = {}) {
    void native(method, params).catch(console.error)
}

const windows = new Map<string, BrowserWindow>()
const path = process.env.FDUNAV_DATA!
const resources = process.env.FDUNAV_RUNTIME!
const appEvents = new EventEmitter()
let openAtLogin = process.env.FDUNAV_AUTOSTART === 'true'
let quitting = false
let shutdown = false
function finish() {
    if (shutdown) return
    shutdown = true
    appEvents.emit('before-quit')
    appEvents.emit('will-quit')
}
export const app = Object.assign(appEvents, {
    whenReady: async () => {},
    commandLine: {hasSwitch: (name: string) => process.argv.includes(`--${name}`)},
    getPath: (name: string) => name === 'temp' ? tmpdir() : path,
    getAppPath: () => resources,
    getVersion: () => process.env.FDUNAV_APP_VERSION!,
    isPackaged: true,
    setName() {},
    setPath() {},
    requestSingleInstanceLock: () => true,
    setAppUserModelId() {},
    getLoginItemSettings: () => ({openAtLogin, executableWillLaunchAtLogin: openAtLogin}),
    async setLoginItemSettings({openAtLogin: enabled}: {openAtLogin: boolean}) {
        openAtLogin = await native('autostart', {enabled})
    },
    quit() {
        if (quitting) return
        quitting = true
        finish()
        notify('exit')
    },
})
export const powerMonitor = new EventEmitter()
let previousTick = Date.now()
setInterval(() => {
    const now = Date.now()
    if (now - previousTick > 20_000) powerMonitor.emit('resume')
    previousTick = now
}, 10_000).unref()

class Session extends EventEmitter {
    private readonly attached = new Set<BrowserWindow>()
    private readonly seeds = new Map<string, CookiesSetDetails>()
    readonly cookies = {
        set: async (cookie: CookiesSetDetails) => {
            const key = `${cookie.domain || new URL(cookie.url).hostname}\n${cookie.path}\n${cookie.name}`
            this.seeds.set(key, cookie)
            await Promise.all([...this.attached].map(window => window.created.then(() =>
                native('cookie_set', {label: window.label, cookie}))))
        },
        get: async (filter: {url?: string; name?: string}) => {
            const latest = [...this.attached].at(-1)
            if (!latest) return []
            await latest.created
            const result = await native<Cookie[]>('cookies', {label: latest.label, url: filter.url})
            return filter.name ? result.filter(cookie => cookie.name === filter.name) : result
        },
    }
    attach(window: BrowserWindow) {
        this.attached.add(window)
        window.once('closed', () => this.attached.delete(window))
    }
    async seed(label: string) {
        for (const cookie of this.seeds.values()) await native('cookie_set', {label, cookie})
    }
    async clearStorageData() {
        this.seeds.clear()
        await Promise.all([...this.attached].map(window => window.created.then(() => native('clear', {label: window.label}))))
    }
    async closeAllConnections() {
        if (!this.attached.size && this.partition !== 'fdunav-reader') sessions.delete(this.partition)
    }
    setPermissionRequestHandler() {}
    setPermissionCheckHandler() {}
    webRequest = {onBeforeRequest() {}}
    constructor(private readonly partition: string) { super() }
    async fetch(url: string, init?: RequestInit) {
        const jar = new CookieJar()
        for (const cookie of this.seeds.values()) {
            await jar.setCookie(`${cookie.name}=${cookie.value}; Path=${cookie.path || '/'}` +
                (cookie.domain ? `; Domain=${cookie.domain}` : '') +
                (cookie.secure ? '; Secure' : '') +
                (cookie.expirationDate ? `; Expires=${new Date(cookie.expirationDate * 1000).toUTCString()}` : ''),
            cookie.url, {ignoreError: true})
        }
        for (let count = 0; count < 10; count++) {
            const headers = new Headers(init?.headers)
            headers.set('cookie', await jar.getCookieString(url))
            const response = await fetch(url, {...init, headers, redirect: 'manual'})
            for (const value of response.headers.getSetCookie()) await jar.setCookie(value, url, {ignoreError: true})
            const location = response.headers.get('location')
            if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response
            await response.body?.cancel()
            const target = new URL(location, url)
            if (target.protocol !== 'https:' || !/(^|\.)fudan\.edu\.cn$/.test(target.hostname) || target.username || target.password) {
                throw new Error('不允许跳转到校外链接。')
            }
            url = target.href
        }
        throw new Error('校内页面重定向次数过多。')
    }
}

const sessions = new Map<string, Session>()
export const session = {
    defaultSession: new Session('main'),
    fromPartition(partition: string) {
        const existing = sessions.get(partition) ?? new Session(partition)
        sessions.set(partition, existing)
        return existing
    },
}

export class WebContents extends EventEmitter {
    readonly mainFrame = {url: ''}
    loading = false
    constructor(readonly window: BrowserWindow) { super() }
    getURL() { return this.mainFrame.url }
    isLoading() { return this.loading }
    isDestroyed() { return this.window.isDestroyed() }
    setWindowOpenHandler() {}
    send(channel: string, payload: unknown = null) {
        notify('emit', {label: this.window.label, channel, payload})
    }
    reload() { this.window.action('reload') }
    executeJavaScript(script: string) {
        return this.window.created.then(() => native('evaluate', {label: this.window.label, script}))
    }
}

type WindowOptions = Omit<BrowserWindowConstructorOptions, 'webPreferences' | 'parent'> & {
    parent?: BrowserWindow
    webPreferences?: {session?: Session; preload?: string}
}
export class BrowserWindow extends EventEmitter {
    readonly webContents = new WebContents(this)
    readonly label: string
    readonly created: Promise<unknown>
    private readonly session?: Session
    private destroyed = false
    private maximized = false
    private minimized = false

    constructor(options: WindowOptions) {
        super()
        this.label = options.webPreferences?.preload ? 'main' : `school-${++nextId}`
        this.session = options.webPreferences?.session
        this.session?.attach(this)
        windows.set(this.label, this)
        const {parent, width, height, minWidth, minHeight, title, show, modal} = options
        this.created = native('create', {
            label: this.label, parent: parent?.label, width, height, minWidth, minHeight, title, show, modal,
        }).then(() => this.session?.seed(this.label)).catch(error => {
            this.closed()
            throw error
        })
    }

    static fromWebContents(contents: WebContents) { return contents.window }
    setMenu() {}
    isDestroyed() { return this.destroyed }
    isMinimized() { return this.minimized }
    isMaximized() { return this.maximized }
    minimize() { this.action('minimize') }
    maximize() { this.action('maximize') }
    unmaximize() { this.action('unmaximize') }
    restore() { this.action('unminimize') }
    show() { this.action('show') }
    hide() { this.action('hide') }
    focus() { this.action('focus') }
    async loadFile(_path: string) {
        this.webContents.mainFrame.url = mainUrl
        await this.created
        await native('show_main')
    }

    async loadURL(url: string) {
        await this.created
        this.webContents.loading = true
        let timer: ReturnType<typeof setTimeout>
        const loaded = new Promise<void>((resolve, reject) => {
            const finish = (error?: Error) => {
                clearTimeout(timer)
                this.webContents.removeListener('did-stop-loading', ready)
                this.removeListener('closed', closed)
                if (error) reject(error)
                else resolve()
            }
            const ready = () => finish()
            const closed = () => finish(new Error('窗口已关闭。'))
            timer = setTimeout(() => finish(new Error('校园页面加载超时。')), 45_000)
            this.webContents.once('did-stop-loading', ready)
            this.once('closed', closed)
        })
        await Promise.all([loaded, native('navigate', {label: this.label, url})])
    }

    action(method: string) {
        void this.created.then(() => native(method, {label: this.label})).catch(console.error)
    }
    destroy() { if (!this.destroyed) { this.action('destroy'); this.closed() } }

    close() {
        let prevent = false
        this.emit('close', {preventDefault: () => { prevent = true }})
        if (!prevent) this.destroy()
    }

    closed() {
        if (this.destroyed) return
        this.destroyed = true
        windows.delete(this.label)
        this.emit('closed')
    }

    event(type: string, data: Payload) {
        switch (type) {
            case 'close': this.close(); return
            case 'destroyed': this.closed(); return
            case 'window_state': {
                this.minimized = data.minimized === true
                const maximized = data.maximized === true
                if (maximized !== this.maximized) {
                    this.maximized = maximized
                    this.emit(maximized ? 'maximize' : 'unmaximize')
                }
                return
            }
            case 'blocked': {
                const event = {url: data.url, isMainFrame: true, preventDefault() {}}
                this.webContents.emit('will-navigate', event, data.url)
                this.webContents.emit('will-frame-navigate', event)
                return
            }
            case 'started': this.webContents.loading = true; break
            case 'loaded': this.webContents.loading = false; break
            default: return
        }
        if (this.label !== 'main' && typeof data.url === 'string') this.webContents.mainFrame.url = data.url
        if (type === 'loaded') {
            this.webContents.emit('dom-ready')
            this.webContents.emit('did-stop-loading')
            this.emit('ready-to-show')
        }
    }
}

export type IpcMainInvokeEvent = {sender: WebContents; senderFrame: WebContents['mainFrame']}
export type IpcMainEvent = IpcMainInvokeEvent
const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: any[]) => unknown>()
export const ipcMain = {
    handle: (channel: string, handler: (event: IpcMainInvokeEvent, ...args: any[]) => unknown) => handlers.set(channel, handler),
    on: (channel: string, handler: (event: IpcMainEvent, ...args: any[]) => unknown) => handlers.set(channel, handler),
}

type PickerOptions = {title?: string; defaultPath?: string; properties?: string[]; filters?: {name: string; extensions: string[]}[]}
export const dialog = {
    async showOpenDialog(_parent: BrowserWindow, options: PickerOptions) {
        const selected = await native<string | null>('dialog', {...options, mode: options.properties?.includes('openDirectory') ? 'directory' : 'open'})
        return {canceled: !selected, filePaths: selected ? [selected] : []}
    },
    async showSaveDialog(parent: BrowserWindow | PickerOptions, actual?: PickerOptions) {
        const options = actual ?? parent as PickerOptions
        const filePath = await native<string | null>('dialog', {...options, mode: 'save'})
        return {canceled: !filePath, filePath: filePath ?? undefined}
    },
    showErrorBox: (title: string, body: string) => notify('error', {title, body}),
}
export const shell = {openExternal: (url: string) => native('open_external', {url})}
export const nativeImage = {createFromPath: (_path: string) => ({resize() {return this}, isEmpty: () => false})}

type MenuItem = {label?: string; click?: () => void; type?: string}
export const Menu = {buildFromTemplate: (items: MenuItem[]) => items}
let tray: Tray | undefined
export class Tray extends EventEmitter {
    private destroyed = false
    items: MenuItem[] = []
    constructor(_icon: unknown) { super(); tray = this }
    setToolTip() {}
    setContextMenu(items: MenuItem[]) {
        this.items = items
        notify('tray', {items: items.map(item => ({label: item.label, type: item.type}))})
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; notify('tray_remove') }
}
export class Notification extends EventEmitter {
    static isSupported() { return true }
    constructor(private readonly options: {title: string; body: string}) { super() }
    show() {
        void native('notification', this.options).catch(error => this.emit('failed', undefined, String(error)))
    }
    close() { this.emit('close') }
}

let key: Promise<Buffer> | undefined
function encryptionKey() {
    key ??= native<string>('secret_key').then(value => Buffer.from(value, 'base64')).catch(error => {
        key = undefined
        throw error
    })
    return key
}
export const safeStorage = {
    isAsyncEncryptionAvailable: async () => encryptionKey().then(() => true, () => false),
    getSelectedStorageBackend: () => 'keyring',
    async encryptStringAsync(value: string) {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', await encryptionKey(), iv)
        const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
    },
    async decryptStringAsync(value: Buffer) {
        const decipher = createDecipheriv('aes-256-gcm', await encryptionKey(), value.subarray(0, 12))
        decipher.setAuthTag(value.subarray(12, 28))
        return {result: Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8')}
    },
}

export const net = {
    async fetch(url: string, options?: RequestInit) {
        if (!url.startsWith('file:')) return fetch(url, options)
        const file = fileURLToPath(url)
        const size = statSync(file).size
        const headers = new Headers({'Content-Length': String(size), 'Accept-Ranges': 'bytes'})
        const range = /^bytes=(\d*)-(\d*)$/.exec(new Headers(options?.headers).get('range') || '')
        const partial = range && (range[1] || range[2])
        const start = partial ? (range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]))) : 0
        const end = partial && range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1
        if (partial && (start >= size || start > end)) {
            return new Response(null, {status: 416, headers: {'Content-Range': `bytes */${size}`}})
        }
        headers.set('Content-Length', String(end - start + 1))
        if (partial) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
        const body = options?.method === 'HEAD' || size === 0 ? null :
            Readable.toWeb(createReadStream(file, {start, end})) as ReadableStream
        return new Response(body, {status: partial ? 206 : 200, headers})
    },
}

let pluginHandler: (request: Request) => Promise<Response>
export const protocol = {
    registerSchemesAsPrivileged() {},
    handle: (_scheme: string, handler: typeof pluginHandler) => { pluginHandler = handler },
}
const pluginServers = new Map<string, Promise<{origin: string; server: Server}>>()
function pluginServer(id: string) {
    const existing = pluginServers.get(id)
    if (existing) return existing
    const pending = new Promise<{origin: string; server: Server}>((resolve, reject) => {
        let origin: string
        const server = createServer(async (request, reply) => {
            try {
                if (request.headers.host !== origin.slice('http://'.length) || !request.url?.startsWith('/') ||
                    request.url.startsWith('//') || !['GET', 'HEAD'].includes(request.method || '')) {
                    reply.writeHead(403).end()
                    return
                }
                const target = new URL(request.url, origin)
                if (target.origin !== origin) { reply.writeHead(403).end(); return }
                const response = await pluginHandler(new Request(`fdunav-plugin://${id}${target.pathname}`, {
                    method: request.method, headers: request.headers.range ? {range: request.headers.range} : undefined,
                }))
                const headers = Object.fromEntries(response.headers)
                if (headers['content-security-policy']) {
                    headers['content-security-policy'] = headers['content-security-policy']
                        .replace(/frame-ancestors file:$/, 'frame-ancestors tauri://localhost http://tauri.localhost')
                        .concat("; frame-src 'none'")
                }
                reply.writeHead(response.status, headers)
                if (!response.body) { reply.end(); return }
                const stream = Readable.fromWeb(response.body)
                reply.once('close', () => stream.destroy())
                stream.on('error', () => reply.destroy()).pipe(reply)
            } catch { reply.destroy() }
        })
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            server.unref()
            const address = server.address()
            if (!address || typeof address === 'string') { server.close(); reject(new Error('插件地址无效。')); return }
            origin = `http://127.0.0.1:${address.port}`
            resolve({origin, server})
        })
    }).catch(error => { pluginServers.delete(id); throw error })
    pluginServers.set(id, pending)
    return pending
}

createInterface({input: process.stdin}).on('line', async line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.reply !== undefined) {
        const request = pending.get(message.reply)
        pending.delete(message.reply)
        if (message.error) request?.reject(new Error(message.error))
        else request?.resolve(message.value)
        return
    }
    if (message.event) {
        if (message.event === 'activate') app.emit('activate')
        else if (message.event === 'shutdown') finish()
        else if (message.event === 'tray') tray?.items[message.index]?.click?.()
        else if (message.event === 'tray_open') tray?.emit('click')
        else windows.get(message.label)?.event(message.event, message)
        return
    }
    try {
        const sender = windows.get('main')?.webContents
        const handler = handlers.get(message.channel)
        if (!sender || !handler) throw new Error('该桌面服务不可用。')
        const value: any = await handler({sender, senderFrame: sender.mainFrame}, ...message.args)
        const result: {value: unknown; pluginOrigins?: Record<string, string>} = {value: value ?? null}
        if (message.channel.startsWith('plugins:') && value?.ok && Array.isArray(value.data?.installed)) {
            result.pluginOrigins = Object.fromEntries(await Promise.all(value.data.installed.map(async ({manifest}: {manifest: {id: string}}) =>
                [manifest.id, (await pluginServer(manifest.id)).origin])))
        }
        send({reply: message.id, value: result})
    } catch (error) {
        send({reply: message.id, error: error instanceof Error ? error.message : '桌面服务调用失败。'})
    }
}).once('close', () => { finish(); process.exit() })
