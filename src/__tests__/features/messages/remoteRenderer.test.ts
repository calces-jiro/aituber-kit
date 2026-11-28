import {
  RemoteRenderer,
  floatToPcm16,
  pcm16ToBase64,
  type RemoteRendererDeps,
} from '@/features/messages/remoteRenderer'
import type { Talk } from '@/features/messages/messages'

jest.mock('@/lib/logger', () => ({
  logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

/** 送信内容を記録し、受信を任意に発火できる WebSocket のフェイク */
class FakeSocket {
  static OPEN = 1
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  receive(msg: object) {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }
  lastSent() {
    return JSON.parse(this.sent[this.sent.length - 1])
  }
}

describe('RemoteRenderer', () => {
  const talk: Talk = { emotion: 'happy', message: 'こんにちは' }
  let socket: FakeSocket
  let deps: RemoteRendererDeps
  let renderer: RemoteRenderer

  beforeAll(() => {
    // jsdom の WebSocket.OPEN を参照するため揃えておく
    ;(global as any).WebSocket = FakeSocket
  })

  beforeEach(() => {
    jest.useFakeTimers()
    socket = new FakeSocket()
    deps = {
      createSocket: () => socket as unknown as WebSocket,
      decodeToPcm16: jest.fn().mockResolvedValue({
        pcm16: new Int16Array(24000), // 1秒分
        sampleRate: 24000,
      }),
    }
    renderer = new RemoteRenderer('ws://test', deps)
  })

  afterEach(() => {
    renderer.dispose()
    jest.useRealTimers()
  })

  // decode の await を進めるためのヘルパー
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }

  it('音声・感情・テキストを speak メッセージとして送り、speak.ended で解決する', async () => {
    socket.open()
    const onPlaybackStart = jest.fn()
    let resolved = false
    const p = renderer
      .speak(new ArrayBuffer(4), talk, true, { onPlaybackStart })
      .then(() => {
        resolved = true
      })
    await flush()

    const msg = socket.lastSent()
    expect(msg).toMatchObject({
      type: 'speak',
      text: 'こんにちは',
      emotion: 'happy',
      sampleRate: 24000,
    })
    expect(typeof msg.audio).toBe('string')

    socket.receive({ type: 'speak.started', id: msg.id })
    expect(onPlaybackStart).toHaveBeenCalledTimes(1)
    expect(resolved).toBe(false)

    socket.receive({ type: 'speak.ended', id: msg.id })
    await p
    expect(resolved).toBe(true)
    expect(onPlaybackStart).toHaveBeenCalledTimes(1)
  })

  it('isNeedDecode=false の PCM16 はデコードせず 24kHz として送る', async () => {
    socket.open()
    const p = renderer.speak(new Int16Array([1, 2]).buffer, talk, false)
    await flush()
    expect(deps.decodeToPcm16).not.toHaveBeenCalled()
    const msg = socket.lastSent()
    expect(msg.sampleRate).toBe(24000)
    expect(msg.audio).toBe(pcm16ToBase64(new Int16Array([1, 2])))
    socket.receive({ type: 'speak.ended', id: msg.id })
    await p
  })

  it('未接続なら送らずに即解決する（キューを止めない）', async () => {
    await expect(
      renderer.speak(new ArrayBuffer(4), talk, true)
    ).resolves.toBeUndefined()
    expect(socket.sent).toHaveLength(0)
  })

  it('描画側が無応答でも音声長+余裕時間で解決し、onPlaybackStart も呼ぶ', async () => {
    socket.open()
    const onPlaybackStart = jest.fn()
    const p = renderer.speak(new ArrayBuffer(4), talk, true, {
      onPlaybackStart,
    })
    await flush()
    jest.advanceTimersByTime(1000 + 5000)
    await p
    expect(onPlaybackStart).toHaveBeenCalledTimes(1)
  })

  it('stopSpeaking は stop を送り、待機中の発話を解放する', async () => {
    socket.open()
    const p = renderer.speak(new ArrayBuffer(4), talk, true)
    await flush()
    renderer.stopSpeaking()
    await p
    expect(socket.lastSent()).toEqual({ type: 'stop' })
  })

  it('resetToIdle は neutral の emotion を送る', () => {
    socket.open()
    renderer.resetToIdle()
    expect(socket.lastSent()).toEqual({ type: 'emotion', emotion: 'neutral' })
  })

  it('切断後に再接続を試みる', () => {
    const createSocket = jest.fn(() => socket as unknown as WebSocket)
    const r = new RemoteRenderer('ws://test', { ...deps, createSocket })
    socket.onclose?.()
    jest.advanceTimersByTime(3000)
    expect(createSocket).toHaveBeenCalledTimes(2)
    r.dispose()
  })
})

describe('floatToPcm16', () => {
  it('[-1,1] を Int16 にクランプ変換する', () => {
    expect(Array.from(floatToPcm16(new Float32Array([-1, 0, 1, 2])))).toEqual([
      -32768, 0, 32767, 32767,
    ])
  })
})

describe('getCharacterRenderer の SRD ブリッジ分岐', () => {
  const original = process.env.NEXT_PUBLIC_SRD_BRIDGE_URL

  afterEach(() => {
    process.env.NEXT_PUBLIC_SRD_BRIDGE_URL = original
    jest.resetModules()
  })

  it('NEXT_PUBLIC_SRD_BRIDGE_URL が設定されていれば RemoteRenderer を返す', () => {
    process.env.NEXT_PUBLIC_SRD_BRIDGE_URL = 'ws://localhost:8765/brain'
    jest.isolateModules(() => {
      jest.doMock('@/features/stores/home', () => ({ getState: jest.fn() }))
      jest.doMock('@/features/stores/settings', () => ({
        getState: () => ({ modelType: 'vrm' }),
      }))
      const {
        getCharacterRenderer,
      } = require('@/features/messages/characterRenderer')
      const {
        RemoteRenderer: RR,
        resetRemoteRendererForTest,
      } = require('@/features/messages/remoteRenderer')
      expect(getCharacterRenderer()).toBeInstanceOf(RR)
      resetRemoteRendererForTest()
    })
  })
})
