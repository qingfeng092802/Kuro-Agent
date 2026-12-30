/**
 * #26 Web Audio 微音效（零依赖，规格 SPEC-UI-26）
 * - send  ：240 → 580Hz，sine，0.09s
 * - done  ：880 → 1320Hz，triangle，0.16s
 * - tick  ：660Hz，sine，0.045s
 * 全部惰性创建 AudioContext，用户首次交互后才可用；失败静默降级。
 */
type SoundName = "send" | "done" | "tick";

let ctx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!ctx) ctx = new Ctor();
  if (ctx.state === "suspended") void ctx.resume();
  return ctx;
}

export function playUiSound(name: SoundName): void {
  try {
    const ac = getCtx();
    if (!ac) return;
    const t0 = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();

    if (name === "send") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(240, t0);
      osc.frequency.exponentialRampToValueAtTime(580, t0 + 0.09);
      gain.gain.setValueAtTime(0.045, t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.09);
      osc.connect(gain).connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + 0.1);
      return;
    }

    if (name === "done") {
      osc.type = "triangle";
      osc.frequency.setValueAtTime(880, t0);
      osc.frequency.exponentialRampToValueAtTime(1320, t0 + 0.16);
      gain.gain.setValueAtTime(0.05, t0);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.16);
      osc.connect(gain).connect(ac.destination);
      osc.start(t0);
      osc.stop(t0 + 0.17);
      return;
    }

    /* tick */
    osc.type = "sine";
    osc.frequency.setValueAtTime(660, t0);
    gain.gain.setValueAtTime(0.025, t0);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.045);
    osc.connect(gain).connect(ac.destination);
    osc.start(t0);
    osc.stop(t0 + 0.05);
  } catch {
    /* 音效失败不影响主流程 */
  }
}
