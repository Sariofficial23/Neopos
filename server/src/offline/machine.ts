import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * Отпечаток компьютера: идентификатор установки Windows + серийный номер системного диска.
 * Если прочитать не удалось — ошибка, а не «пустой» отпечаток: иначе из-за случайного сбоя
 * код компьютера изменился бы, и действующая лицензия перестала бы подходить.
 */
export async function machineFingerprint(): Promise<string> {
  if (process.platform !== 'win32') return 'linux:' + readFileSync('/etc/machine-id', 'utf8').trim()
  const script =
    "$ErrorActionPreference='Stop';" +
    "$g=(Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography').MachineGuid;" +
    '$d=Get-Partition -DriveLetter $env:SystemDrive[0] | Get-Disk;' +
    'if(-not $g -or -not $d){exit 3};' +
    '[Console]::Out.Write($g.Trim().ToLower()+"|"+"$($d.SerialNumber)".Trim())'
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  const { stdout } = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 60_000 })
  if (!/^[0-9a-f-]{36}\|/.test(stdout)) throw new Error('machine_unreadable')
  return 'win:' + stdout
}
