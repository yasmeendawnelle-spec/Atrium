// Linux "launch at login" writes and removes an XDG autostart entry.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  applyLinuxAutostart,
  buildLinuxAutostartEntry,
  LINUX_AUTOSTART_FILE,
  linuxAutostartDir,
  linuxLaunchPath,
  quoteDesktopExecArg,
} from '../src/main/linuxAutostart.ts'

test('Exec arguments are quoted and escaped per the Desktop Entry spec', () => {
  assert.equal(quoteDesktopExecArg('/opt/Atrium/atrium'), '/opt/Atrium/atrium')
  assert.equal(quoteDesktopExecArg('/home/me/My Apps/Atrium.AppImage'), '"/home/me/My Apps/Atrium.AppImage"')
  assert.equal(quoteDesktopExecArg('a"b$c`d'), '"a\\"b\\$c\\`d"')
  assert.equal(quoteDesktopExecArg(''), '""')

  const entry = buildLinuxAutostartEntry('/home/me/My Apps/Atrium 100%.AppImage', ['--start-minimized'])
  assert.match(entry, /^\[Desktop Entry\]\n/)
  assert.match(entry, /\nType=Application\n/)
  assert.match(entry, /\nExec="\/home\/me\/My Apps\/Atrium 100%%\.AppImage" --start-minimized\n/)
  // A backslash inside a quoted argument is escaped for Exec, then again for the key-file string.
  assert.match(buildLinuxAutostartEntry('/tmp/a\\b', []), /\nExec="\/tmp\/a\\\\\\\\b"\n/)
})

test('the AppImage file is launched instead of its temporary mount path', () => {
  assert.equal(linuxLaunchPath({ APPIMAGE: '/home/me/Atrium.AppImage' }, '/tmp/.mount_abc/atrium'), '/home/me/Atrium.AppImage')
  assert.equal(linuxLaunchPath({}, '/opt/Atrium/atrium'), '/opt/Atrium/atrium')
  assert.equal(linuxAutostartDir({ XDG_CONFIG_HOME: '/cfg' }), join('/cfg', 'autostart'))
})

test('turning launch at login on and off writes and removes the entry', async (t) => {
  const dir = join(await mkdtemp(join(tmpdir(), 'atrium-autostart-')), 'autostart')
  t.after(() => rm(join(dir, '..'), { recursive: true, force: true }))
  const file = join(dir, LINUX_AUTOSTART_FILE)

  applyLinuxAutostart({ enabled: true, execPath: '/opt/Atrium/atrium', args: [], dir })
  assert.match(await readFile(file, 'utf8'), /\nExec=\/opt\/Atrium\/atrium\n/)
  applyLinuxAutostart({ enabled: true, execPath: '/opt/Atrium/atrium', args: ['--start-minimized'], dir })
  assert.match(await readFile(file, 'utf8'), /\nExec=\/opt\/Atrium\/atrium --start-minimized\n/)
  applyLinuxAutostart({ enabled: false, execPath: '/opt/Atrium/atrium', args: [], dir })
  assert.equal(existsSync(file), false)
  applyLinuxAutostart({ enabled: false, execPath: '/opt/Atrium/atrium', args: [], dir })
})
