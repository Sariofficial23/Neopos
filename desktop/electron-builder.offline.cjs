// Офлайн-версия: один установщик, в котором есть всё. Скачивать ничего не нужно — файл запускают с флешки.
// Отдельная программа (свой appId и папка данных): облачной NeoPos Kassa на том же компьютере не мешает.
const { build } = require('./package.json')

module.exports = {
  appId: 'uz.neopos.offline',
  productName: 'NeoPos Offline',
  extraMetadata: { name: 'neopos-offline', productName: 'NeoPos Offline', version: '1.12.0', edition: 'offline' },
  files: ['main.js', 'preload.js', 'preload-panel.js', 'usb-print.js', 'native/usbprint.exe', 'offline.html', 'build/icon.png', 'build/neopos.webp', 'offline-app/**', '!node_modules/electron-updater/**'],
  directories: { output: 'dist/offline', buildResources: 'build' },
  win: { target: 'nsis', icon: build.win.icon },
  nsis: {
    oneClick: true,
    perMachine: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'NeoPos Offline',
    runAfterFinish: true,
    // Удаление программы не трогает базу заведения.
    deleteAppDataOnUninstall: false,
    artifactName: 'NeoPos-Offline-Setup.${ext}',
  },
  publish: null,
  asar: false,
}
