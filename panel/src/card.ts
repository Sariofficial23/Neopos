import { useLayoutEffect, useRef } from 'react'

/**
 * Считыватель карт для компьютера — это клавиатура: он «печатает» номер карты за доли секунды и чаще всего жмёт Enter.
 * От пальцев его отличает только скорость. Тот же файл лежит в terminal/src/card.ts — правьте оба.
 */
const GAP = 80
const MIN = 6

/** Физическая клавиша, а не буква: при русской раскладке считыватель печатал бы «Ф» вместо «A». */
const charOf = (e: KeyboardEvent) => /^(?:Key([A-Z])|(?:Digit|Numpad)([0-9]))$/.exec(e.code)?.slice(1).find(Boolean) ?? (/^[0-9a-z]$/i.test(e.key) ? e.key.toUpperCase() : '')

/**
 * onCard — приложили карту. onBegin — началась новая серия нажатий: можно запомнить поле,
 * в которое считыватель сейчас напечатает номер, и потом вернуть его как было.
 * mute — экран ждёт только карту: ничего из напечатанного не должно попасть в поля.
 */
export function useCardScan(enabled: boolean, onCard: (card: string) => void, onBegin?: () => void, mute = false) {
  const cb = useRef({ onCard, onBegin })
  cb.current = { onCard, onBegin }
  // Layout: слушаем с той же секунды, что виден экран, иначе первые знаки карты потеряются.
  useLayoutEffect(() => {
    if (!enabled) return
    let buf = ''
    let last = -Infinity
    let timer = 0
    const isCard = () => buf.length >= MIN && buf.length <= 64 && /[0-9]/.test(buf)
    const finish = () => {
      window.clearTimeout(timer)
      const card = buf
      buf = ''
      last = -Infinity
      cb.current.onCard(card)
    }
    const onKey = (e: KeyboardEvent) => {
      if (['Shift', 'CapsLock', 'NumLock'].includes(e.key)) return
      window.clearTimeout(timer)
      // Время самого нажатия, а не обработки: занятый компьютер не «растянет» карту.
      const quick = e.timeStamp - last <= GAP && !e.repeat
      last = e.timeStamp
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (!quick || !isCard()) return void (buf = '')
        e.preventDefault()
        e.stopImmediatePropagation()
        return finish()
      }
      if (!quick) {
        buf = ''
        cb.current.onBegin?.()
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return void (buf = '')
      if (mute && e.key.length === 1) e.preventDefault()
      buf += charOf(e)
      // Считыватель без Enter: номер закончился, когда нажатия прекратились.
      if (isCard()) timer = window.setTimeout(finish, GAP + 40)
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [enabled, mute])
}
