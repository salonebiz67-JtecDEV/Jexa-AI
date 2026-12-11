/**
 * Pure PCM16 / Float32 audio utilities for Gemini Live API
 * Input to Gemini Live: 16kHz, 16-bit little-endian mono PCM (audio/pcm;rate=16000)
 * Output from Gemini Live: 24kHz, 16-bit little-endian mono PCM (audio/pcm;rate=24000)
 */

export const LIVE_INPUT_SAMPLE_RATE = 16000;
export const LIVE_OUTPUT_SAMPLE_RATE = 24000;

/**
 * Computes Root Mean Square amplitude (0..1+) of a Float32 audio frame.
 */
export function computeRms(samples: Float32Array): number {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Resamples mono Float32 PCM audio between arbitrary hardware sample rates (e.g. 48000Hz -> 16000Hz)
 * using linear interpolation with anti-clipping clamping.
 */
export function resampleFloat32(
  input: Float32Array,
  fromSampleRate: number,
  toSampleRate: number = LIVE_INPUT_SAMPLE_RATE
): Float32Array {
  if (!input || input.length === 0) return new Float32Array(0);
  if (!Number.isFinite(fromSampleRate) || fromSampleRate <= 0 || fromSampleRate === toSampleRate) {
    return input;
  }

  const ratio = fromSampleRate / toSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  if (outputLength === 1) {
    output[0] = input[0];
    return output;
  }

  for (let i = 0; i < outputLength; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(idx0 + 1, input.length - 1);
    const frac = srcPos - idx0;
    const sample = input[idx0] * (1 - frac) + input[idx1] * frac;
    output[i] = sample > 1 ? 1 : sample < -1 ? -1 : sample;
  }

  return output;
}

/**
 * Converts normalized Float32 samples (-1..1) into signed 16-bit PCM.
 */
export function float32ToInt16Pcm(float32: Float32Array): Int16Array {
  const out = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

/**
 * Converts signed 16-bit PCM into normalized Float32 (-1..1) for Web Audio API AudioBuffer playback.
 */
export function int16ToFloat32(int16: Int16Array): Float32Array {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    const sample = int16[i];
    out[i] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
  }
  return out;
}

/**
 * Encodes Int16Array PCM16 samples (little-endian) to Base64 without spread/stack-overflow issues.
 */
export function int16ToBase64(int16: Int16Array): string {
  const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Decodes Base64 PCM16 little-endian audio bytes into an Int16Array.
 */
export function base64ToInt16Pcm(base64: string): Int16Array {
  const clean = (base64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!clean) return new Int16Array(0);

  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    const buf = Buffer.from(clean, 'base64');
    const alignedLen = buf.byteLength - (buf.byteLength % 2);
    const out = new Int16Array(alignedLen / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = buf.readInt16LE(i * 2);
    }
    return out;
  }

  const binary = atob(clean);
  const byteLen = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const out = new Int16Array(byteLen / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

/**
 * Computes approximate PCM16 audio duration in seconds from byte length.
 */
export function pcm16ByteLengthToSeconds(
  byteLength: number,
  sampleRate: number = LIVE_OUTPUT_SAMPLE_RATE
): number {
  if (!byteLength || byteLength <= 0 || sampleRate <= 0) return 0;
  return byteLength / (sampleRate * 2);
}

/**
 * Maps Jexa voice persona IDs to Gemini Live prebuilt voice names.
 */
export function resolveGeminiPrebuiltVoiceName(voiceId?: string): string {
  const voiceMap: Record<string, string> = {
    aura: 'Aoede',
    'aura-jexa-serene': 'Aoede',
    aoede: 'Aoede',
    atlas: 'Fenrir',
    fenrir: 'Fenrir',
    lyra: 'Kore',
    kore: 'Kore',
    puck: 'Puck',
    charon: 'Charon',
  };
  return voiceMap[(voiceId || 'aura').trim().toLowerCase()] || 'Aoede';
}
