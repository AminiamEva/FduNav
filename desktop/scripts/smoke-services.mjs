import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'

const native = fileURLToPath(new URL('../src-tauri/', import.meta.url))
const target = process.env.FDUNAV_TARGET ||
    {'linux-x64': 'x86_64-unknown-linux-gnu', 'darwin-arm64': 'aarch64-apple-darwin', 'win32-x64': 'x86_64-pc-windows-msvc'}[
        `${process.platform}-${process.arch}`
    ]
const candidate = join(native, 'binaries', `fdunav-services-${target}${process.platform === 'win32' ? '.exe' : ''}`)
const packaged = process.env.FDUNAV_SMOKE_MAC_BUNDLE === 'true'
const app = join(native, 'target', target, 'release/bundle/macos/FduNav.app/Contents')
const exe = packaged ? join(app, 'MacOS/fdunav-services') : candidate
const runtime = packaged ? join(app, 'Resources/runtime') : join(native, 'runtime')
const profile = await mkdtemp(join(tmpdir(), 'fdunav-smoke-'))
const child = spawn(exe, [], {
    env: {...process.env, FDUNAV_DATA: profile, FDUNAV_RUNTIME: runtime},
    stdio: ['pipe', 'pipe', 'inherit'],
})
const stopped = once(child, 'close')
const send = message => child.stdin.write(JSON.stringify(message) + '\n')
try {
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Desktop service startup timed out')), 30_000)
        child.once('error', reject)
        child.once('exit', code => reject(new Error(`Desktop service stopped early (${code})`)))
        createInterface({input: child.stdout}).on('line', line => {
            try {
                const message = JSON.parse(line)
                if (message.method === 'error' || message.method === 'exit') {
                    throw new Error(message.params?.body || 'Desktop service initialization failed')
                }
                if (message.method) send({reply: message.id, value: null})
                if (message.method === 'show_main') {
                    send({id: 1, channel: 'app:info', args: []})
                    send({id: 2, channel: 'plugins:get', args: []})
                    send({id: 3, channel: 'settings:get-general', args: []})
                }
                if (message.reply >= 1 && message.reply <= 3) {
                    assert.equal(message.value?.value?.ok, true, JSON.stringify(message))
                    if (message.reply === 1) assert.match(message.value.value.data.version, /^\d+\.\d+\.\d+/)
                    if (message.reply === 2) assert.deepEqual(message.value.value.data.installed, [])
                    if (message.reply === 3) assert.ok(Array.isArray(message.value.value.data.sidebar))
                    replies.add(message.reply)
                    if (replies.size === 3) { clearTimeout(timeout); resolve() }
                }
            } catch (error) {
                clearTimeout(timeout)
                reject(error)
            }
        })
        const replies = new Set()
    })
    assert.ok((await stat(join(profile, 'fdunav.sqlite'))).size > 0)
} finally {
    child.stdin.end()
    await stopped
    await rm(profile, {recursive: true, force: true})
}
