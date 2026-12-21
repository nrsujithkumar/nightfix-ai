import { bounded, maxTirionTimeoutSeconds, TirionError, type TirionAdapterOptions } from '../src/integrations/tirion.js';

export function sonarSmokeRepairOptions(rawTimeout: string | undefined): Pick<TirionAdapterOptions, 'limits' | 'ollamaContextTokens'> {
  if (rawTimeout !== undefined && !/^[0-9]+$/.test(rawTimeout.trim())) throw new TirionError('invalid_configuration');
  return {
    limits: { timeoutSeconds: bounded(rawTimeout === undefined ? 300 : Number(rawTimeout), maxTirionTimeoutSeconds) },
    ollamaContextTokens: 32_768,
  };
}
