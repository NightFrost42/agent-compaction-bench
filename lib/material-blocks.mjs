import { parseChainTaskId } from './dataset-utils.mjs';
import { baseTask, groupsBy } from './quality-views.mjs';

function sourceKeys(bid, id, meta) {
  const ids = parseChainTaskId(baseTask(bid, id)).subTaskIds;
  return ids.map(t => meta?.materialGroups?.[t] ?? (
    ['B11', 'B14'].includes(bid) ? t.replace(/:q\d+$/, '')
      : bid === 'B12' ? t.split(/-(?:NEW|CASE)-/)[0]
      : bid === 'B09' ? t.replace(/_\d+$/, '')
      : bid === 'B08' ? t.replace(/^instance_/, '').replace(/-[a-f\d]{40}-.+$/, '')
      : ['B06', 'B07'].includes(bid) ? t.replace(/-\d+$/, '') : t));
}

// Chained tasks and shared sources form connected components. A trial or
// repeated source must never become an independent bootstrap observation.
export function assignBlocks(records, plan) {
  for (const [bid, rows] of groupsBy(records, r => r.benchId)) {
    const links = new Map();
    function root(k) {
      if (!links.has(k)) links.set(k, k);
      let parent = k;
      while (links.get(parent) !== parent) parent = links.get(parent);
      links.set(k, parent);
      return parent;
    }
    for (const row of rows) {
      const [first, ...rest] = sourceKeys(bid, row.taskId, plan?.[bid]);
      for (const key of rest) {
        const a = root(first), b = root(key);
        if (a !== b) links.set(a > b ? a : b, a > b ? b : a);
      }
    }
    for (const row of rows) row.studyBlock = root(sourceKeys(bid, row.taskId, plan?.[bid])[0]);
  }
}
