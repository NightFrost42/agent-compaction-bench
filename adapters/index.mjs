import { DshBasicAdapter } from './dsh-basic.mjs';
import { DshPluginAdapter } from './dsh-plugin.mjs';
import { GenericFnAdapter } from './generic-fn.mjs';
import { HeadDropAdapter } from './head-drop.mjs';
import { UncompressedAdapter } from './uncompressed.mjs';

export function createCompactionAdapter(armSpec) {
  const spec = typeof armSpec === 'string' ? { id: armSpec, adapter: armSpec } : armSpec;
  if (!spec || typeof spec !== 'object') {
    throw new Error('createCompactionAdapter requires an arm specification object.');
  }
  switch (spec.adapter) {
    case 'uncompressed':
      return new UncompressedAdapter(spec);
    case 'dsh-basic':
      return new DshBasicAdapter(spec);
    case 'dsh-plugin':
      return new DshPluginAdapter(spec);
    case 'generic-fn':
      return new GenericFnAdapter(spec);
    case 'head-drop':
      return new HeadDropAdapter(spec);
    default:
      throw new Error(`Unknown compaction adapter "${spec.adapter}" for arm "${spec.id}".`);
  }
}

export { UncompressedAdapter, DshBasicAdapter, DshPluginAdapter, GenericFnAdapter, HeadDropAdapter };
