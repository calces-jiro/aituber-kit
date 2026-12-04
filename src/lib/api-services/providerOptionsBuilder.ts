import { getReasoningEfforts } from '@/features/constants/aiModels'

/**
 * 推論モードのproviderOptionsを組み立てるビルダー
 *
 * 各AIプロバイダーのreasoning関連providerOptionsの構造が異なるため、
 * プロバイダーごとに適切なオブジェクトを生成する。
 */
export function buildReasoningProviderOptions(
  service: string,
  model: string,
  reasoningMode: boolean,
  reasoningEffort: string,
  reasoningTokenBudget: number,
  customModel: boolean = false
): Record<string, Record<string, unknown>> | undefined {
  // Claude 5系は推論モードOFFでもeffortを送る。
  // 何も送らないとadaptive thinkingが既定effortで動き、会話の応答が遅くなるため
  if (service === 'anthropic' && isClaude5Model(model)) {
    return {
      anthropic: buildClaude5Options(reasoningMode, reasoningEffort),
    }
  }

  if (!reasoningMode) return undefined

  switch (service) {
    case 'openai': {
      const supportedEfforts = getReasoningEfforts('openai', model, customModel)
      const normalizedEffort =
        supportedEfforts.length > 0 &&
        !(supportedEfforts as readonly string[]).includes(reasoningEffort)
          ? supportedEfforts.includes('medium')
            ? 'medium'
            : supportedEfforts[0]
          : reasoningEffort

      return {
        openai: {
          reasoningEffort: normalizedEffort,
          reasoningSummary: 'detailed',
        },
      }
    }

    case 'azure':
      return { azure: { reasoningEffort } }

    case 'xai':
      return { xai: { reasoningEffort } }

    case 'groq':
      // GroqはcreateOpenAI互換のため、providerOptionsキーはopenai
      // qwen3系はeffort値として'default'を送信
      if (model.includes('qwen3')) {
        return { openai: { reasoningEffort: 'default' } }
      }
      return { openai: { reasoningEffort } }

    case 'anthropic': {
      const anthropicOptions: Record<string, unknown> = {
        thinking: { type: 'enabled', budgetTokens: reasoningTokenBudget },
      }
      // effort parameter is only supported by Claude Opus 4.5
      if (model.includes('opus-4-5')) {
        anthropicOptions.effort = reasoningEffort
      }
      return { anthropic: anthropicOptions }
    }

    case 'cohere':
      return {
        cohere: {
          thinking: { type: 'enabled', tokenBudget: reasoningTokenBudget },
        },
      }

    case 'fireworks':
      return {
        fireworks: {
          thinking: {
            type: 'enabled',
            budgetTokens: reasoningTokenBudget,
          },
          reasoningHistory: 'interleaved',
        },
      }

    case 'google': {
      const isGoogle3Series = model.startsWith('gemini-3')
      if (isGoogle3Series) {
        return {
          google: {
            thinkingConfig: {
              thinkingLevel: reasoningEffort,
              includeThoughts: true,
            },
          },
        }
      }
      return {
        google: {
          thinkingConfig: {
            thinkingBudget: reasoningTokenBudget,
            includeThoughts: true,
          },
        },
      }
    }

    case 'ollama':
      return { ollama: { reasoningEffort } }

    default:
      return undefined
  }
}

/** Claude 5系(claude-fable-5 / claude-sonnet-5 / claude-sonnet-5-5 / claude-haiku-5-5 等)か */
export function isClaude5Model(model: string): boolean {
  return /^claude-[a-z]+-5(?:$|[-.])/.test(model)
}

const CLAUDE_5_EFFORTS = ['low', 'medium', 'high'] as const

/**
 * Claude 5系のproviderOptions。
 * budget_tokensは400になるため送らない。
 * - 推論モードOFF: effort=low（会話向けに最速）
 * - 推論モードON : adaptive thinking + 指定effort（非対応値はmediumに丸める）
 */
function buildClaude5Options(
  reasoningMode: boolean,
  reasoningEffort: string
): Record<string, unknown> {
  if (!reasoningMode) return { effort: 'low' }
  const effort = (CLAUDE_5_EFFORTS as readonly string[]).includes(
    reasoningEffort
  )
    ? reasoningEffort
    : 'medium'
  return { thinking: { type: 'adaptive' }, effort }
}
