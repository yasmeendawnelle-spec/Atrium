// API keys and MCP tokens, encrypted with the OS key store (DPAPI on Windows,
// Keychain on macOS, libsecret on Linux) and kept in one file in userData.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

function loadElectronSafeStorage(): SafeStorageLike {
  const req = createRequire(import.meta.url)
  const mod = req('electron') as { safeStorage?: SafeStorageLike }
  if (!mod?.safeStorage) {
    throw new Error('Electron safeStorage is not available in this runtime.')
  }
  return mod.safeStorage
}

export class SecretStore {
  private values = new Map<string, string>()
  private loaded = false
  private loadPromise: Promise<void> | null = null
  private writing: Promise<void> = Promise.resolve()
  private readonly file: string
  private storage?: SafeStorageLike
  private readonly readFileImpl: typeof readFile

  constructor(
    file: string,
    storage?: SafeStorageLike,
    opts?: { readFile?: typeof readFile },
  ) {
    this.file = file
    this.storage = storage
    this.readFileImpl = opts?.readFile ?? readFile
  }

  private getStorage(): SafeStorageLike {
    if (!this.storage) this.storage = loadElectronSafeStorage()
    return this.storage
  }

  available(): boolean {
    return this.getStorage().isEncryptionAvailable()
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const text = await this.readFileImpl(this.file, 'utf8')
          const raw = JSON.parse(text) as Record<string, unknown>
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [key, value] of Object.entries(raw)) {
              if (typeof value === 'string') this.values.set(key, value)
            }
          }
          this.loaded = true
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | null)?.code
          if (code === 'ENOENT' || err instanceof SyntaxError) {
            // First run or corrupt JSON: start empty and consider loaded.
            this.loaded = true
          } else {
            // Transient I/O failure: clear in-flight promise so callers can retry
            // and never allow set() to overwrite existing secrets with an empty map.
            this.loadPromise = null
            throw err
          }
        }
      })()
    }
    await this.loadPromise
  }

  async get(key: string): Promise<string | null> {
    try {
      await this.load()
    } catch {
      return null
    }
    const stored = this.values.get(key)
    if (!stored) return null
    try {
      return this.getStorage().decryptString(Buffer.from(stored, 'base64'))
    } catch {
      // Encrypted under another OS account or a reset key store.
      return null
    }
  }

  async set(key: string, value: string | null): Promise<void> {
    await this.load()
    if (value !== null && value !== '' && !this.available()) {
      throw new Error('This computer has no secure key store, so Atrium cannot save keys.')
    }
    if (value === null || value === '') {
      this.values.delete(key)
    } else {
      this.values.set(key, this.getStorage().encryptString(value).toString('base64'))
    }
    const writeOp = this.writing.catch(() => undefined).then(async () => {
      const snapshot = JSON.stringify(Object.fromEntries(this.values), null, 2)
      await mkdir(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      await writeFile(tmp, snapshot, 'utf8')
      await rename(tmp, this.file)
    })
    this.writing = writeOp
    await writeOp
  }
}
