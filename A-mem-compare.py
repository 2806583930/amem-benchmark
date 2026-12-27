"""
A-MEM model comparison — 1.5b vs 3b via Ollama (OpenAI-compatible endpoint).
Measures: init, add (includes LLM field extraction + evolution decision), search.
Counts evolution failures. Small scale (5 notes) to stay within CPU limits.
"""
import os, sys, time, json, logging

os.environ['OPENAI_API_KEY'] = 'ollama'
os.environ['OPENAI_BASE_URL'] = 'http://127.0.0.1:11434/v1'
os.environ['HF_ENDPOINT'] = 'https://hf-mirror.com'
os.environ['LITELLM_LOCAL_MODEL_COST_MAP'] = 'true'

sys.path.insert(0, r'D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\agiresearch-A-mem-ceffb86')

from agentic_memory.llm_controller import OpenAIController

_orig_init = OpenAIController.__init__
def _patched_init(self, model='gpt-4', api_key=None):
    from openai import OpenAI
    self.model = model
    self.client = OpenAI(
        api_key=api_key or os.getenv('OPENAI_API_KEY', 'ollama'),
        base_url=os.getenv('OPENAI_BASE_URL', 'http://127.0.0.1:11434/v1'),
        timeout=300.0,
    )
OpenAIController.__init__ = _patched_init

from agentic_memory.memory_system import AgenticMemorySystem

NOTES = [
    '用户偏好中文交流，反馈时优先用简体中文。',
    '用户使用 DSH 桌面端，CDP 端口 9439 在线。',
    '用户记忆系统用 kb.mjs v2，热卡 1.3k tok。',
    '用户要求轻量化，不安装 Ollama。',
    'magpie import-magpie 每周一三五 12:30 同步。',
]

class CountHandler(logging.Handler):
    def __init__(self):
        super().__init__()
        self.evo_fail = 0
        self.evo_other = 0
    def emit(self, record):
        msg = record.getMessage()
        if 'Error in memory evolution' in msg:
            self.evo_fail += 1
        elif 'Error in process_memory' in msg:
            self.evo_other += 1

def bench(model_name):
    logging.getLogger('agentic_memory.memory_system').handlers.clear()
    h = CountHandler()
    logging.getLogger('agentic_memory.memory_system').addHandler(h)
    logging.getLogger('agentic_memory.memory_system').setLevel(logging.ERROR)

    print(f'\n=== {model_name} ===', flush=True)
    t0 = time.time()
    ms = AgenticMemorySystem(model_name='all-MiniLM-L6-v2', llm_backend='openai', llm_model=model_name, api_key='ollama')
    t_init = time.time() - t0
    print(f'  init: {t_init:.1f}s', flush=True)

    t1 = time.time()
    for n in NOTES:
        ms.add_note(content=n, tags=['benchmark'], category='test')
    t_add = time.time() - t1
    print(f'  add {len(NOTES)} notes: {t_add:.1f}s ({t_add/len(NOTES)*1000:.0f}ms/note)  evo_fail={h.evo_fail} evo_other={h.evo_other}', flush=True)

    t2 = time.time()
    res = ms.search_agentic('用户偏好什么语言', k=3)
    t_s = time.time() - t2
    print(f'  search: {t_s:.2f}s hits={len(res)}', flush=True)
    for r in res:
        print(f'    [{r.get("score",0):.3f}] {r.get("content","")[:40]}', flush=True)

    return {
        'model': model_name,
        'init_s': round(t_init, 1),
        'add_s': round(t_add, 1),
        'add_ms_per_note': round(t_add / len(NOTES) * 1000),
        'evo_fail': h.evo_fail,
        'search_s': round(t_s, 2),
        'search_hits': len(res),
    }

def main():
    models = sys.argv[1:] or ['qwen2.5:1.5b', 'qwen2.5:3b']
    out = []
    for m in models:
        try:
            out.append(bench(m))
        except Exception as e:
            print(f'  FAILED {m}: {e}', flush=True)
            out.append({'model': m, 'error': str(e)})
    print('\n=== Summary ===', flush=True)
    print(json.dumps(out, indent=2, ensure_ascii=False), flush=True)

if __name__ == '__main__':
    main()
