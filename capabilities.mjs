const formats = ['openai', 'chat-template', 'qwen', 'qwen-chat-template', 'deepseek', 'zai'];
const positive = value => Number.isSafeInteger(value) && value > 0;
const bool = (...values) => values.find(v => typeof v === 'boolean') ?? null;
const limits = { temperature: 2, top_p: 1 };

export function validateProfiles(profiles = {}) {
  const record = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!record(profiles)) throw Error('Expected model profiles');
  for (const [id, profile] of Object.entries(profiles)) {
    if (!id.trim() || !record(profile)) throw Error('Invalid model profile');
    for (const [key, value] of Object.entries(profile)) {
      if (['reasoning', 'vision', 'tools', 'preserve_thinking'].includes(key) && typeof value === 'boolean') continue;
      if (key === 'thinkingFormat' && formats.includes(value)) continue;
      if (['contextWindow', 'maxTokens'].includes(key) && positive(value)) continue;
      if (Object.hasOwn(limits, key) && Number.isFinite(value) && value >= 0 && value <= limits[key]) continue;
      throw Error('Invalid profile setting: ' + key);
    }
  }
}

// Never send a route credential outside the configured API prefix on a shared proxy.
// Only direct /v1 servers with automatic discovery use llama.cpp's sibling /props.
export async function serverProps(target, model) {
  const url = new URL(target.baseUrl);
  if (!target.followLoaded || url.pathname !== '/v1') return {};
  try {
    const res = await fetch(new URL('/props', url), {
      headers: { authorization: 'Bearer ' + target.token },
      redirect: 'error', signal: AbortSignal.timeout(900)
    });
    if (!res.ok) {
      await res.body?.cancel();
      return {};
    }
    const props = await res.json();
    return props?.model_alias === model ? props : {};
  } catch { return {}; }
}

// Only expose numeric utilization fields, never server paths or device identifiers.
function utilization(source) {
  const values = {};
  for (const key of ['gpu', 'vram', 'ram']) {
    const pct = source?.[key + '_percent'];
    const used = source?.[key + '_used_bytes'];
    const total = source?.[key + '_total_bytes'];
    const n = Number.isFinite(pct) ? pct :
      Number.isFinite(used) && Number.isFinite(total) && total > 0 ? 100*used/total : null;
    if (n != null && n >= 0 && n <= 100) values[key] = Math.round(n);
  }
  return Object.keys(values).length ? values : undefined;
}

export function capabilities(target, entry, props = {}) {
  const id = entry?.id ?? target.model;
  const profile = Object.hasOwn(target.profiles ?? {}, id) ? target.profiles[id] : {};
  const caps = entry?.capabilities;
  const modalities = entry?.architecture?.input_modalities ?? entry?.input_modalities;
  const template = typeof props.chat_template === 'string' ? props.chat_template : '';
  const toggle = /\benable_thinking\b/.test(template);
  const effort = /\breasoning_effort\b/.test(template);
  const params = props.default_generation_settings?.params;
  const context = [profile.contextWindow, entry?.context_length, entry?.meta?.n_ctx,
    props.default_generation_settings?.n_ctx, entry?.max_model_len, entry?.max_context_length].find(positive);
  const output = [profile.maxTokens ?? target.maxTokens, entry?.max_output_tokens,
    entry?.max_completion_tokens, context ?? target.contextWindow].filter(positive);
  const vision = bool(profile.vision, caps?.vision, entry?.is_vision,
    Array.isArray(modalities) ? modalities.includes('image') : undefined, props.modalities?.vision);
  const tools = bool(profile.tools, caps?.tools, caps?.tool_calling, entry?.supports_tools,
    props.chat_template_caps?.supports_tools, /\btools\b/.test(template) && /\btool_calls\b/.test(template) || undefined);
  const reasoning = bool(profile.reasoning, profile.thinkingFormat ? true : undefined,
    caps?.reasoning, entry?.reasoning, entry?.supports_reasoning, toggle || effort || undefined);
  const sampling = {}, defaults = {};
  for (const key of Object.keys(limits)) {
    if (Number.isFinite(params?.[key])) defaults[key] = params[key];
    if (profile[key] !== undefined) sampling[key] = profile[key];
  }
  return {
    context: context ?? null, max_output_tokens: Math.min(...output),
    capabilities: { vision, tools, reasoning },
    hardware: utilization(props.hardware ?? entry?.hardware),
    thinking_format: reasoning ? profile.thinkingFormat ?? (toggle ? 'chat-template' : 'openai') : null,
    template: { enable_thinking: toggle, reasoning_effort: effort },
    preserve_thinking: profile.preserve_thinking,
    sampling_defaults: defaults, sampling_params: sampling
  };
}
