/** @fileoverview 音频 WAV 编码与基于能量阈值的语音分片工具（固定 16 kHz 单声道格式）。 */

/**
 * 将 16 kHz 单声道 Float32 PCM 采样编码为 16-bit PCM WAV 二进制缓冲区。
 *
 * @param samples 范围在 [-1, 1] 内的单声道 Float32 PCM 采样数组。
 * @returns 带有标准 44 字节 RIFF/WAVE 头部的二进制缓冲区。
 */
export function encodeWav(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buffer);
  const str = (p: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, buffer.byteLength - 8, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), true);
  return buffer;
}
/**
 * 基于 RMS 均方根能量的语音活动检测（VAD）分片器。
 *
 * 内部维护前置缓冲以保留句首辅音，并在静音超时或达到最大分片长度时输出 PCM 片段。
 */
export class SpeechSegmenter {
  private pre: number[] = []; private samples: number[] = []; private silence = 0;
  private voiced = 0;
  speaking = false;
  constructor(private emit: (pcm: Float32Array, ended: boolean) => void, private voice: () => void, private threshold = 0.012,
    private options: {maxChunkMs?: number; minSpeechMs?: number; silenceMs?: number; onEnd?: () => void} = {}) {}

  /**
   * 推入一帧 16 kHz PCM 采样数据并触发必要的分片回调。
   *
   * @param frame 单帧 Float32 PCM 采样数据。
   */
  push(frame: Float32Array) {
    let sum = 0; for (const x of frame) sum += x * x;
    const active = Math.sqrt(sum / Math.max(1, frame.length)) >= this.threshold;
    if (active) {
      this.voiced += frame.length;
      this.voice(); this.silence = 0;
      if (!this.speaking) { this.speaking = true; this.samples = this.pre; this.pre = []; }
    }
    // 未进入说话态时保留最近 300 ms（4800 采样点）的前置音频，避免吞掉句首音节。
    if (!this.speaking) { this.pre.push(...frame); this.pre = this.pre.slice(-4800); return; }
    this.samples.push(...frame);
    if (!active) this.silence += frame.length;
    const silenceSamples = Math.round((this.options.silenceMs ?? 600) * 16);
    if (this.silence >= silenceSamples) { this.finish(); return; }
    if (this.samples.length >= (this.options.maxChunkMs ?? 6000) * 16) {
      // 超长分片切分时保留 200 ms（3200 采样点）重叠并清零有声计数，防止后续纯静音将重叠残音重复发出。
      const pcm = Float32Array.from(this.samples); this.samples = this.samples.slice(-3200); this.voiced = 0; this.emit(pcm, false);
    }
  }

  /**
   * 强制结束当前语音段并重置缓冲；满足最小时长与有效语音时长时才会发出末片。
   */
  finish() {
    if (this.speaking && this.samples.length >= 1600 && this.voiced >= (this.options.minSpeechMs ?? 0) * 16) this.emit(Float32Array.from(this.samples), true);
    const ended = this.speaking;
    this.samples = []; this.pre = []; this.silence = 0; this.voiced = 0; this.speaking = false;
    if (ended) this.options.onEnd?.();
  }
}
