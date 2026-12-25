import { validateProfiles } from './capabilities.mjs';

export function validateRoutes(routes) {
  if (!Array.isArray(routes)) throw Error('Expected an array of routes');
  const ids = new Set();
  for (const { id, baseUrl, model, followLoaded, keyEnv, contextWindow, maxTokens, profiles } of routes) {
    validateProfiles(profiles);
    if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || ids.has(id)) throw Error('Invalid or duplicate route ID');
    ids.add(id);
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.search || url.hash || !baseUrl.endsWith('/v1') ||
        (followLoaded !== undefined && typeof followLoaded !== 'boolean') ||
        (followLoaded ? model !== undefined : typeof model !== 'string' || !model.trim()) ||
        typeof keyEnv !== 'string' || !/^[A-Za-z_]\w*$/.test(keyEnv) ||
        !Number.isSafeInteger(contextWindow) || !Number.isSafeInteger(maxTokens) ||
        maxTokens < 1 || contextWindow < maxTokens) throw Error('Invalid route ' + id);
  }
  return routes;
}
