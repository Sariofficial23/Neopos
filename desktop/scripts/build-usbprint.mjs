// Собирает помощника печати по USB: desktop/native/usbprint.cs → desktop/native/usbprint.exe.
// Компилятор — из .NET Framework, он есть в каждой Windows 10/11, скачивать ничего не нужно.
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const native = resolve(dirname(fileURLToPath(import.meta.url)), '../native')
const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
execFileSync(csc, ['/nologo', '/optimize+', '/unsafe', '/target:exe', '/platform:anycpu', '/out:' + join(native, 'usbprint.exe'), join(native, 'usbprint.cs')], { stdio: 'inherit' })
console.log('usb print helper ready: desktop/native/usbprint.exe')
