import { logger } from '@/lib/logger'
import type { Talk } from './messages'
import type { CharacterRenderer, PlaybackObserver } from './characterRenderer'

/**
 * SRD ブリッジ用レンダラー。
 *
 * ブラウザ内でキャラクターを描画する代わりに、合成済み音声（PCM16 mono）と
 * 感情・テキストを WebSocket 中継サーバー経由で外部の描画クライアント
 * （Unity / Sony Spatial Reality Display 等）へ送る。
 * speak() は描画側から `speak.ended` が返るまで待つので、SpeakQueue の
 * 順序制御（1発話ずつ再生）はそのまま機能する。
 *
 * プロトコル仕様は srd-navi リポジトリの docs/bridge-protocol.md を正とする。
 */

/** 描画側が無応答でもキューを止めないための余裕時間（音声長に加算） */
const ENDED_TIMEOUT_MARGIN_MS = 5000
/** 再接続間隔 */
const RECONNECT_INTERVAL_MS = 3000
/** 圧縮音声をデコードせずに受け取った PCM16 の既定サンプルレート（model.speak と同じ） */
const DEFAULT_PCM_SAMPLE_RATE = 24000

export type BridgeOutgoingMessage =
  | {
      type: 'speak'
      id: string
      text: string
      emotion: string
      motion?: string
      sampleRate: number
      /** PCM16 little-endian mono を base64 化したもの */
      audio: string
    }
  | { type: 'stop' }
  | { type: 'emotion'; emotion: string }

type BridgeIncomingMessage =
  | { type: 'speak.started'; id: string }
  | { type: 'speak.ended'; id: string }
  | { type: string; id?: string }

export interface DecodedPcm {
  pcm16: Int16Array
  sampleRate: number
}

export interface RemoteRendererDeps {
  createSocket: (url: string) => WebSocket
  /** 圧縮音声（wav/mp3 等）を PCM16 mono に変換する */
  decodeToPcm16: (buffer: ArrayBuffer) => Promise<DecodedPcm>
}

interface PendingSpeech {
  observer?: PlaybackObserver
  started: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: () => void
}

/** Float32 [-1, 1] を PCM16 に変換（lipSync.ts の逆変換に合わせる） */
export const floatToPcm16 = (data: Float32Array): Int16Array => {
  const out = new Int16Array(data.length)
  for (let i = 0; i < data.length; i++) {
    const s = Math.max(-1, Math.min(1, data[i]))
    out[i] = s < 0 ? s * 32768 : s * 32767
  }
  return out
}

export const pcm16ToBase64 = (pcm: Int16Array): string => {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let binary = ''
  // 大きな配列で String.fromCharCode の引数上限を超えないよう分割する
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

let sharedAudioContext: AudioContext | null = null

/** ブラウザの AudioContext でデコードし、全チャンネルを平均して mono 化する */
const browserDecodeToPcm16 = async (
  buffer: ArrayBuffer
): Promise<DecodedPcm> => {
  sharedAudioContext ??= new AudioContext()
  // decodeAudioData は渡したバッファを detach するのでコピーを渡す
  const audioBuffer = await sharedAudioContext.decodeAudioData(buffer.slice(0))
  const length = audioBuffer.length
  const mono = new Float32Array(length)
  for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
    const data = audioBuffer.getChannelData(ch)
    for (let i = 0; i < length; i++) mono[i] += data[i]
  }
  if (audioBuffer.numberOfChannels > 1) {
    for (let i = 0; i < length; i++) mono[i] /= audioBuffer.numberOfChannels
  }
  return { pcm16: floatToPcm16(mono), sampleRate: audioBuffer.sampleRate }
}

const defaultDeps: RemoteRendererDeps = {
  createSocket: (url) => new WebSocket(url),
  decodeToPcm16: browserDecodeToPcm16,
}

export class RemoteRenderer implements CharacterRenderer {
  private socket: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pending = new Map<string, PendingSpeech>()
  private seq = 0

  constructor(
    private readonly url: string,
    private readonly deps: RemoteRendererDeps = defaultDeps
  ) {
    this.connect()
  }

  private connect() {
    this.reconnectTimer = null
    let socket: WebSocket
    try {
      socket = this.deps.createSocket(this.url)
    } catch (error) {
      logger.error('[SRD bridge] failed to create socket:', error)
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      logger.log('[SRD bridge] connected:', this.url)
    }
    socket.onmessage = (event) => this.handleMessage(event.data)
    socket.onclose = () => {
      if (this.socket === socket) this.socket = null
      this.scheduleReconnect()
    }
    socket.onerror = () => {
      // close も続けて発火するので再接続はそちらに任せる
      logger.warn('[SRD bridge] socket error')
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) return
    this.reconnectTimer = setTimeout(
      () => this.connect(),
      RECONNECT_INTERVAL_MS
    )
  }

  private handleMessage(raw: unknown) {
    if (typeof raw !== 'string') return
    let msg: BridgeIncomingMessage
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (!msg.id) return
    const entry = this.pending.get(msg.id)
    if (!entry) return

    if (msg.type === 'speak.started') {
      this.markStarted(entry)
    } else if (msg.type === 'speak.ended') {
      this.finish(msg.id)
    }
  }

  private markStarted(entry: PendingSpeech) {
    if (entry.started) return
    entry.started = true
    entry.observer?.onPlaybackStart?.()
  }

  private finish(id: string) {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    // started を取りこぼしても発話中フラグ等が整合するよう、終了前に通知しておく
    this.markStarted(entry)
    entry.resolve()
  }

  private send(message: BridgeOutgoingMessage): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false
    this.socket.send(JSON.stringify(message))
    return true
  }

  async speak(
    buffer: ArrayBuffer,
    talk: Talk,
    isNeedDecode: boolean = true,
    observer?: PlaybackObserver
  ): Promise<void> {
    let decoded: DecodedPcm
    try {
      decoded = isNeedDecode
        ? await this.deps.decodeToPcm16(buffer)
        : {
            pcm16: new Int16Array(buffer.slice(0)),
            sampleRate: DEFAULT_PCM_SAMPLE_RATE,
          }
    } catch (error) {
      logger.error('[SRD bridge] failed to decode audio:', error)
      return
    }

    const id = `speak_${Date.now().toString(36)}_${++this.seq}`
    const durationMs = (decoded.pcm16.length / decoded.sampleRate) * 1000

    await new Promise<void>((resolve) => {
      // 描画側が切断・無応答でも SpeakQueue が止まらないようタイムアウトで解放する
      const timer = setTimeout(
        () => this.finish(id),
        durationMs + ENDED_TIMEOUT_MARGIN_MS
      )
      this.pending.set(id, { observer, started: false, timer, resolve })

      const sent = this.send({
        type: 'speak',
        id,
        text: talk.message,
        emotion: talk.emotion,
        motion: talk.motion,
        sampleRate: decoded.sampleRate,
        audio: pcm16ToBase64(decoded.pcm16),
      })
      if (!sent) {
        logger.warn('[SRD bridge] not connected; speech dropped')
        this.finish(id)
      }
    })
  }

  stopSpeaking(): void {
    this.send({ type: 'stop' })
    // 待機中の発話はすべて解放し、キューを先へ進める
    Array.from(this.pending.keys()).forEach((id) => this.finish(id))
  }

  resetToIdle(): void {
    this.send({ type: 'emotion', emotion: 'neutral' })
  }

  /** テスト・切替用 */
  dispose() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    const socket = this.socket
    this.socket = null
    if (socket) {
      socket.onclose = null
      socket.close()
    }
    Array.from(this.pending.keys()).forEach((id) => this.finish(id))
  }
}

let singleton: RemoteRenderer | null = null

/** URL ごとに1接続を使い回す（getCharacterRenderer は発話ごとに呼ばれるため） */
export const getRemoteRenderer = (url: string): RemoteRenderer => {
  if (!singleton) singleton = new RemoteRenderer(url)
  return singleton
}

/** テスト用 */
export const resetRemoteRendererForTest = () => {
  singleton?.dispose()
  singleton = null
}
