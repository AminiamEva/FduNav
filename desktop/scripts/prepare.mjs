import {cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {build as buildRenderer} from 'vite'
import react from '@vitejs/plugin-react'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const upstream = resolve(process.env.FDUNAV_UPSTREAM || join(desktop, '..'))
const out = join(desktop, 'build')
const native = join(desktop, 'src-tauri')
const runtime = join(native, 'runtime')
const renderer = join(upstream, 'src/renderer')
const services = join(out, 'services.cjs')
const version = JSON.parse(readFileSync(join(upstream, 'package.json'), 'utf8')).version
const rustc = process.env.RUSTC || 'rustc'
const host = /^host: (.+)$/m.exec(execFileSync(rustc, ['-vV'], {encoding: 'utf8'}))[1]
const target = process.env.FDUNAV_TARGET || host
if (target !== host) throw new Error('Build the service executable on a runner matching the Rust target.')

rmSync(runtime, {recursive: true, force: true})
for (const folder of [out, runtime, join(native, 'binaries')]) mkdirSync(folder, {recursive: true})

const modules = join(upstream, 'node_modules')
const pdf = join(runtime, 'pdfjs')
mkdirSync(pdf, {recursive: true})
for (const name of ['pdf.mjs', 'pdf.worker.mjs']) {
    cpSync(join(modules, 'pdfjs-dist/legacy/build', name), join(pdf, name))
}
const canvas = {'darwin-arm64': 'canvas-darwin-arm64', 'win32-x64': 'canvas-win32-x64-msvc', 'linux-x64': 'canvas-linux-x64-gnu'}[`${process.platform}-${process.arch}`]
if (!canvas) throw new Error('Unsupported Node.js build platform.')
const canvasModules = join(runtime, 'node_modules/@napi-rs')
for (const name of ['canvas', canvas]) {
    cpSync(join(modules, '@napi-rs', name), join(canvasModules, name), {recursive: true})
}
const licenses = join(runtime, 'licenses')
mkdirSync(licenses, {recursive: true})
cpSync(join(upstream, 'LICENSE'), join(licenses, 'FduNav.txt'))
cpSync(join(modules, 'pdfjs-dist/LICENSE'), join(licenses, 'PDF.js.txt'))
const nodeLicense = [join(dirname(process.execPath), 'LICENSE'), join(dirname(process.execPath), '../LICENSE')].find(existsSync)
if (nodeLicense) cpSync(nodeLicense, join(licenses, 'Node.js.txt'))
mkdirSync(join(runtime, 'resources'), {recursive: true})
cpSync(join(upstream, 'resources/icon.png'), join(runtime, 'resources/icon.png'))

await build({
    absWorkingDir: upstream,
    nodePaths: [modules],
    entryPoints: ['src/main/index.ts'],
    alias: {electron: join(desktop, 'src/electron-main.ts')},
    bundle: true,
    platform: 'node',
    target: 'node26',
    outfile: services,
    logOverride: {'empty-import-meta': 'silent'},
    plugins: [{
        name: 'system-webview-backend',
        setup(builder) {
            builder.onLoad({filter: /(?:notice-pdf|general-settings)\.ts$/}, ({path}) => {
                const source = readFileSync(path, 'utf8')
                if (path.endsWith('notice-pdf.ts')) {
                    const replacement = source.replace(
                        "'pdfjs-dist/legacy/build/pdf.mjs'",
                        "require('node:url').pathToFileURL(require('node:path').join(process.env.FDUNAV_RUNTIME!, 'pdfjs', 'pdf.mjs')).href",
                    )
                    return {contents: replacement, loader: 'ts', resolveDir: dirname(path)}
                }
                if (!source.includes('app.setLoginItemSettings(')) return
                const contents = source
                    .replace('=> GeneralSettings)', '=> GeneralSettings | Promise<GeneralSettings>)')
                    .replace('(event, input): Result<GeneralSettings>', 'async (event, input): Promise<Result<GeneralSettings>>')
                    .replace('data: action(input)', 'data: await action(input)')
                    .replace("handle('settings:set-launch-at-login', input =>", "handle('settings:set-launch-at-login', async input =>")
                    .replace('app.setLoginItemSettings(', 'await app.setLoginItemSettings(')
                return {contents, loader: 'ts', resolveDir: dirname(path)}
            })
        },
    }],
    define: {'process.env.FDUNAV_APP_VERSION': JSON.stringify(version)},
})
const binary = join(native, 'binaries', `fdunav-services-${target}${process.platform === 'win32' ? '.exe' : ''}`)
const seaConfig = join(out, 'sea.json')
writeFileSync(seaConfig, JSON.stringify({
    main: services,
    output: binary,
    disableExperimentalSEAWarning: true,
    execArgvExtension: 'none',
}))
execFileSync(process.execPath, ['--build-sea', seaConfig], {stdio: 'inherit'})
if (process.platform === 'darwin') execFileSync('codesign', ['--force', '--sign', '-', binary], {stdio: 'inherit'})

await buildRenderer({
    configFile: false,
    root: renderer,
    base: './',
    resolve: {alias: {electron: join(desktop, 'src/electron-renderer.ts')}},
    plugins: [react(), {
        name: 'system-webview-renderer',
        transform(source, id) {
            if (id.replaceAll('\\', '/').endsWith('/src/renderer/src/main.tsx')) {
                return `import '../../preload/index.ts'\n${source}`
            }
            if (id.replaceAll('\\', '/').endsWith('/src/shared/plugins.ts')) {
                return source.replace('return `${pluginScheme}://${id}`',
                    "return Reflect.get(globalThis, 'fdunavPluginOrigins')?.[id] || 'about:blank'")
            }
        },
        transformIndexHtml(source) {
            return source.replace('fdunav-plugin:;', 'http://127.0.0.1:*;')
                .replace("connect-src 'self'", "connect-src 'self' ipc: http://ipc.localhost")
        },
    }],
    build: {outDir: join(desktop, 'dist'), emptyOutDir: true, target: ['chrome115', 'safari16.4']},
})
