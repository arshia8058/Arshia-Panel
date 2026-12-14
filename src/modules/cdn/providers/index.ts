import { arvancloud } from './arvancloud.js';
import { cloudflare } from './cloudflare.js';
import type { CdnProvider, ProviderId } from './types.js';

export const PROVIDERS: Record<ProviderId, CdnProvider> = {
  cloudflare,
  arvancloud
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

export function getProvider(id: string): CdnProvider {
  const p = PROVIDERS[id as ProviderId];
  if (!p) throw new Error(`Unknown CDN provider: ${id}`);
  return p;
}

/** The public shape the UI uses to build its provider picker — no secrets, no functions. */
export function providerCatalog() {
  return PROVIDER_IDS.map((id) => {
    const p = PROVIDERS[id];
    return {
      id: p.id,
      label: p.label,
      docsUrl: p.docsUrl,
      tokenHint: p.tokenHint,
      capabilities: p.capabilities
    };
  });
}

export * from './types.js';
