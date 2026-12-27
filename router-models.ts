import { existsSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

interface RouterModel {
  id: string;
  loaded?: boolean;
  catalog?: boolean;
  available?: boolean;
  pricing?: { input: number; output: number };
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
  const lastFile = join(dir, 'router-last-model.json');
  let advertised: RouterModel[] = [];
  let restoring = false;
  function remember(provider: string, id: string) {
    const temp = lastFile + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify({ provider, id }) + '\n', { mode: 0o600, flag: 'wx' });
      renameSync(temp, lastFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  pi.on('model_select', (event, ctx) => {
    if (ctx.mode !== 'tui' || restoring || event.source === 'restore') return;
    try { remember(event.model.provider, event.model.id); }
    catch { ctx.ui.notify('Could not save your Pi model preference.', 'warning'); }
  });
  pi.on('session_start', async (event, ctx) => {
    if (event.reason !== 'startup' || ctx.mode !== 'tui') return;
    // Leave explicit CLI choices and session history to Pi.
    if (process.argv.slice(2).some(arg => /^(?:--(?:provider|model|models|resume|continue|session|fork)|-[cr])(?:=|$)/.test(arg)) ||
        ctx.sessionManager.getEntries().some(entry => entry.type === 'message')) return;
    const available = ctx.modelRegistry.getAvailable().filter(model =>
      (!ctx.scopedModels.length || ctx.scopedModels.some(s => s.model.provider === model.provider && s.model.id === model.id)) &&
      (model.provider !== 'router' || advertised.some(m => m.id === model.id && m.available !== false)));
    const activate = async (provider: string, id: string) => {
      const match = available.find(m => m.provider === provider && m.id === id);
      if (!match) return false;
      if (ctx.model?.provider === provider && ctx.model.id === id) return true;
      restoring = true;
      try { return await pi.setModel(match); }
      catch { return false; }
      finally { restoring = false; }
    };
    if (existsSync(lastFile)) {
      try {
        const saved = JSON.parse(readFileSync(lastFile, 'utf8'));
        if (await activate(saved.provider, saved.id)) return;
        ctx.ui.notify('Saved model unavailable. Keeping your preference for next time.', 'warning');
      } catch { ctx.ui.notify('Could not read the saved Pi model.', 'warning'); }
    }
    const loaded = advertised.filter(m => m.loaded && !m.catalog &&
      available.some(a => a.provider === 'router' && a.id === m.id));
    if (!loaded.length) return;
    if (loaded.length === 1) {
      if (await activate('router', loaded[0].id))
        ctx.ui.notify('Using loaded model: ' + loaded[0].id, 'info');
      return;
    }
    const id = await ctx.ui.select('Loaded models — which one to activate?', loaded.map(m => m.id));
    if (id && await activate('router', id)) {
      try { remember('router', id); }
      catch { ctx.ui.notify('Could not save your Pi model preference.', 'warning'); }
    }
  });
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
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
      });
      if (!response.ok) return [];
      const { data } = await response.json();
      advertised = Array.isArray(data) ? data : [];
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
          cost: { input: model.pricing?.input ?? 0, output: model.pricing?.output ?? 0, cacheRead: 0, cacheWrite: 0 },
          compat: settings, samplingParams,
          ...(model.thinking_format === 'qwen' && { thinkingLevelMap: { off: 'none', xhigh: 'xhigh' } })
        };
      });
    } catch { return []; }
  }
  pi.registerProvider('router', {
    baseUrl, apiKey, api: 'openai-completions',
    models: await discover(AbortSignal.timeout(10000)),
    refreshModels: ({ signal }) => discover(signal)
  });
}
