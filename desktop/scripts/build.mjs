import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const desktop = fileURLToPath(new URL('../', import.meta.url))
const upstream = resolve(process.env.FDUNAV_UPSTREAM || join(desktop, '..'))
const {version} = JSON.parse(readFileSync(join(upstream, 'package.json'), 'utf8'))
const cli = join(desktop, 'node_modules/@tauri-apps/cli/tauri.js')
const result = spawnSync(process.execPath, [
    cli, 'build', '--config', JSON.stringify({version}), ...process.argv.slice(2),
], {cwd: desktop, stdio: 'inherit'})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
