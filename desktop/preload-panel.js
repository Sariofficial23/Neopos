// Бэк-офису из программы доступна только печать — тем же путём, что и чеки кассы.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('neoposDesktop', {
  print: (html) => ipcRenderer.invoke('neopos:print', html),
  printNet: (job) => ipcRenderer.invoke('neopos:print-net', job),
  usbPrinters: () => ipcRenderer.invoke('neopos:usb-printers'),
  usbPrint: (job) => ipcRenderer.invoke('neopos:usb-print', job),
})
