// Звуки рабочего места (ТЗ 5.1). Звук даёт приложение по результату
// проверки, а не сканер по факту считывания: сигналы сканера выключаются.
// Каждый сигнал различим без экрана — так процесс понятен и без чтения
// текста (ТЗ 8.5).
//
// WebAudio без файлов: тоны синтезируются, поэтому работают офлайн и не
// зависят от CSP. Ограничение autoplay (WebView2) снимается первым жестом —
// вход оператора; до него AudioContext ждёт resume().

const PATTERNS = {
  accepted: [{ f: 1760, d: 0.06, type: 'square', g: 0.12 }],
  done: [{ f: 988, d: 0.1 }, { f: 1319, d: 0.16, gap: 0.03 }],
  wrong: [{ f: 220, d: 0.12, type: 'sawtooth', g: 0.22 }, { f: 220, d: 0.12, type: 'sawtooth', g: 0.22, gap: 0.06 }, { f: 220, d: 0.12, type: 'sawtooth', g: 0.22, gap: 0.06 }],
  supervisor: [{ f: 660, d: 0.18 }, { f: 880, d: 0.18, gap: 0.08 }, { f: 660, d: 0.18, gap: 0.08 }, { f: 880, d: 0.18, gap: 0.08 }],
  error: [{ f: 523, d: 0.2, type: 'triangle' }, { f: 392, d: 0.3, type: 'triangle', gap: 0.05 }],
  device: [{ f: 1047, d: 0.08, type: 'triangle' }, { f: 784, d: 0.08, type: 'triangle', gap: 0.04 }, { f: 523, d: 0.2, type: 'triangle', gap: 0.04 }],
};

export function createSound() {
  let ctx = null;
  let volume = 0.8;
  let repeatTimer = null;
  let keepAlive = null;
  const ensure = () => {
    if (!ctx) {
      const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (!AC) return null;
      ctx = new AC({ latencyHint: 'interactive' });
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    // WebKit (Pier на macOS, Safari) останавливает аудиовыход, когда в контексте
    // ничего не играет, и следующий сигнал ждёт его запуска 300–400 мс — упаковщик
    // слышит «принято» уже после того, как потянулся за следующим товаром.
    // Неслышимый непрерывный источник держит выход включённым: сигнал звучит сразу.
    if (!keepAlive && ctx.state !== 'closed') {
      try {
        const source = ctx.createConstantSource ? ctx.createConstantSource() : ctx.createOscillator();
        const silent = ctx.createGain();
        // Не ноль: нулевой поток WebKit может счесть тишиной и всё равно усыпить выход.
        // 1e-4 (около −80 дБ, единицы младшего бита 16-битного звука) на слух не слышно.
        silent.gain.value = 1e-4;
        source.connect(silent).connect(ctx.destination);
        source.start();
        keepAlive = source;
      } catch { /* без поддержки — звук просто как раньше */ }
    }
    return ctx;
  };
  function play(name) {
    const pattern = PATTERNS[name];
    const ac = ensure();
    if (!pattern || !ac || volume <= 0) return;
    // Начало — сразу: выход уже работает, запас нужен лишь на один квант рендеринга.
    let t = ac.currentTime + 0.003;
    for (const note of pattern) {
      t += note.gap || 0;
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = note.type || 'sine';
      osc.frequency.value = note.f;
      const peak = (note.g ?? 0.18) * volume;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(peak, t + 0.005);
      gain.gain.setValueAtTime(peak, t + note.d - 0.02);
      gain.gain.linearRampToValueAtTime(0, t + note.d);
      osc.connect(gain).connect(ac.destination);
      osc.start(t);
      osc.stop(t + note.d + 0.02);
      t += note.d;
    }
  }
  return {
    unlock: ensure,
    play,
    /** «Нужен старший» — повторяется, пока не снят. */
    repeat(name, everyMs = 4000) {
      this.stopRepeat();
      play(name);
      repeatTimer = setInterval(() => play(name), everyMs);
    },
    stopRepeat() { if (repeatTimer) { clearInterval(repeatTimer); repeatTimer = null; } },
    setVolume(v) { volume = Math.max(0, Math.min(1, v)); },
    get volume() { return volume; },
  };
}
