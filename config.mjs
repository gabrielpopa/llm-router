import { validateProfiles } from './capabilities.mjs';

export const defaults={mode:'off',idleMinutes:0,minRamGiB:0,minVramGiB:0,pinned:[]};
export function settings(target){
  return {...defaults,...target.automation};
}
export function validateAutomation(value){
  if (!value || !['off','empty','replace'].includes(value.mode) ||
      !Number.isSafeInteger(value.idleMinutes) || value.idleMinutes<0 || value.idleMinutes>525600 ||
      ![value.minRamGiB,value.minVramGiB].every(n=>Number.isFinite(n)&&n>=0&&n<=100000) ||
      !Array.isArray(value.pinned) || !value.pinned.every(id=>typeof id==='string' && /^[a-f0-9]{24}$/.test(id)))
    throw Error('Invalid automation settings');
}

export function validateRoutes(routes) {
  if (!Array.isArray(routes)) throw Error('Expected an array of routes');
  const ids = new Set();
  for(const route of routes) if(route.automation!==undefined){
    if(!route.followLoaded || !route.automation || typeof route.automation!=='object' || Array.isArray(route.automation))
      throw Error('Automation requires an automatic route');
    validateAutomation(settings(route));
  }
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
