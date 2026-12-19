import { createHash } from 'node:crypto';
import type { CapabilityConfig, Route } from './types';

/** Stable 0-99 bucket for a key. The same account always lands in the same bucket. */
export const bucketOf = (key: string): number => createHash('sha1').update(key).digest().readUInt32BE(0) % 100;

export interface Decision {
  primary: Route;
  /** Mirror the call to the other system and diff (never affects the client response). */
  shadow: boolean;
}

export const decide = (cfg: CapabilityConfig, key: string): Decision => {
  switch (cfg.mode) {
    case 'LEGACY_ONLY':
      return { primary: 'legacy', shadow: false };
    case 'SHADOW_MODE':
      return { primary: 'legacy', shadow: true };
    case 'CANARY_SPLIT':
      return { primary: bucketOf(key) < cfg.canaryPercent ? 'modern' : 'legacy', shadow: false };
    case 'MODERN_ONLY':
      return { primary: 'modern', shadow: false };
  }
};
