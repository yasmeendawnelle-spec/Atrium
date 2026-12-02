// Bundles extensions/vscode-atrium/src/extension.ts -> extensions/vscode-atrium/dist/extension.js
import { mkdir, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const input = resolve(rootDir, 'extensions/vscode-atrium/src/extension.ts')
const outFile = resolve(rootDir, 'extensions/vscode-atrium/dist/extension.js')

await mkdir(dirname(outFile), { recursive: true })

const bundle = await rolldown({
  input,
  platform: 'node',
  external: ['vscode'],
})

try {
  await bundle.write({
    file: outFile,
    format: 'cjs',
    codeSplitting: false,
  })
} finally {
  await bundle.close()
}

const info = await stat(outFile)
console.log(`Built VS Code companion extension -> ${outFile} (${(info.size / 1024).toFixed(1)} kB)`)
