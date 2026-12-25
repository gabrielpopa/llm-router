import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

interface RouterModel {
  id: string;
  context_length: number;
  max_output_tokens: number;
  capabilities?: { vision?: boolean; reasoning?: boolean; tools?: boolean };
  thinking_format?: string;
  template?: { reasoning_effort?: boolean };
  preserve_thinking?: boolean;
  sampling_params?: {temperature?: number; top_p?: number};
}

export default async function (pi: ExtensionAPI) {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi/agent');
  const file = join(dir, 'models.json');
  if (!existsSync(file)) return;
  const config = JSON.parse(readFileSync(file, 'utf8')).providers?.router;
  if (!config?.baseUrl || !config.apiKey) return;
  const { baseUrl, apiKey, compat } = config;
  const token = apiKey.startsWith('$') ? process.env[apiKey.slice(1)] : apiKey;
  if (!token || token.startsWith('!')) return;
  const noTools = new Set<string>();
  pi.on('before_provider_request', (event, ctx) => {
    if (ctx.model?.provider !== 'router' || !noTools.has(ctx.model.id)) return;
    const payload = { ...(event.payload as Record<string, unknown>) };
    delete payload.tools;
    delete payload.tool_choice;
    delete payload.parallel_tool_calls;
    return payload;
  });
  async function discover(signal: AbortSignal) {
    try {
      const response = await fetch(baseUrl + '/models', {
        headers: { authorization: 'Bearer ' + token },
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)])
      });
      if (!response.ok) return [];
      const { data } = await response.json();
      noTools.clear();
      return data.map((model: RouterModel) => {
        if (model.capabilities?.tools === false) noTools.add(model.id);
        const settings = { ...compat };
        const samplingParams = { ...model.sampling_params };
        if (model.thinking_format) settings.thinkingFormat = model.thinking_format;
        if (model.thinking_format === 'chat-template') {
          settings.supportsReasoningEffort = false;
          settings.chatTemplateKwargs = {
            enable_thinking: { $var: 'thinking.enabled' },
            ...(model.template?.reasoning_effort && { reasoning_effort: { $var: 'thinking.effort' } }),
            ...(model.preserve_thinking !== undefined && { preserve_thinking: model.preserve_thinking })
          };
        } else if (model.preserve_thinking !== undefined) {
          Object.assign(samplingParams, { chat_template_kwargs: { preserve_thinking: model.preserve_thinking } });
        }
        return {
          id: model.id, name: model.id,
          input: model.capabilities?.vision ? ['text', 'image'] : ['text'],
          reasoning: model.capabilities?.reasoning === true,
          contextWindow: model.context_length, maxTokens: model.max_output_tokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: settings, samplingParams,
          ...(model.thinking_format === 'qwen' && { thinkingLevelMap: { off: 'none', xhigh: 'xhigh' } })
        };
      });
    } catch { return []; }
  }
  pi.registerProvider('router', {
    baseUrl, apiKey, api: 'openai-completions',
    models: await discover(AbortSignal.timeout(4000)),
    refreshModels: ({ signal }) => discover(signal)
  });
}
