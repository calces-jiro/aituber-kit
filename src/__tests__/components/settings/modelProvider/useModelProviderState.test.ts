import { renderHook } from '@testing-library/react'
import settingsStore from '@/features/stores/settings'
import { useModelProviderState } from '@/components/settings/modelProvider/hooks/useModelProviderState'

// 設定画面のeffortセレクトが、APIが実際に送る値と同じ値を表示することを確認する
describe('useModelProviderState reasoningEffort表示', () => {
  const setState = (state: Record<string, unknown>) =>
    settingsStore.setState(state as never)

  it('Claude 5系で非対応の保存値(xhigh)はAPIと同じmediumを表示する', () => {
    setState({
      selectAIService: 'anthropic',
      selectAIModel: 'claude-haiku-5-5',
      customModel: false,
      reasoningEffort: 'xhigh',
    })
    const { result } = renderHook(() => useModelProviderState())
    expect(result.current.reasoningEffort).toBe('medium')
  })

  it('Claude 5系で対応済みの保存値はそのまま表示する', () => {
    setState({
      selectAIService: 'anthropic',
      selectAIModel: 'claude-haiku-5-5',
      customModel: false,
      reasoningEffort: 'high',
    })
    const { result } = renderHook(() => useModelProviderState())
    expect(result.current.reasoningEffort).toBe('high')
  })

  it('Claude 5系以外は保存値を変えない', () => {
    setState({
      selectAIService: 'openai',
      selectAIModel: 'gpt-5',
      customModel: false,
      reasoningEffort: 'xhigh',
    })
    const { result } = renderHook(() => useModelProviderState())
    expect(result.current.reasoningEffort).toBe('xhigh')
  })
})
