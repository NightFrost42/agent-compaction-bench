export const DATASET_CANDIDATES = {
  B01: { files: ['b01_longmemeval.json', 'longmemeval_s_cleaned.json'], idField: 'question_id' },
  B02: { files: ['b02_complexif.json', 'sorted_dialogue450.json'], idField: 'main_id' },
  B03: { files: ['b03_compact_bench.json', 'compact_bench_sessions.jsonl', 'compact-bench/e2/sessions.jsonl'], idField: 'sample_id' },
  B05: { files: ['b05_terminal_bench.json', 'terminal_bench.json'], idField: 'task_id' },
  B06: { files: ['b06_swebench_verified.json', 'swebench_verified.json'], idField: 'instance_id' },
  B07: { files: ['b07_multi_swebench_mini.json', 'multi_swebench_mini.json'], idField: 'instance_id' },
  B08: { files: ['b08_swebench_pro.json', 'swebench_pro.json'], idField: 'instance_id' },
  B11: { files: ['b11_locomo.json'], idField: 'id' },
  B12: { files: ['b12_ornn8_rp.json'], idField: 'id' },
  B13: { files: ['b13_mrcr.json'], idField: 'id' },
  B14: { files: ['b14_memory_agent_bench.json'], idField: 'id' },
};
