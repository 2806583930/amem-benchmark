"""
Fair quality+speed comparison: explicitly call A-MEM's analyze_content()
(which official source never wires up), then pass metadata to add_note().
"""
import os, sys, time, json

os.environ['OPENAI_API_KEY'] = 'ollama'
os.environ['OPENAI_BASE_URL'] = 'http://127.0.0.1:11434/v1'
os.environ['HF_ENDPOINT'] = 'https://hf-mirror.com'
os.environ['LITELLM_LOCAL_MODEL_COST_MAP'] = 'true'

sys.path.insert(0, r'D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\agiresearch-A-mem-ceffb86')

from agentic_memory.llm_controller import OpenAIController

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
]

def run(model):
    ms = AgenticMemorySystem(model_name='all-MiniLM-L6-v2', llm_backend='openai', llm_model=model, api_key='ollama')
    t0 = time.time()
    rows = []
    for n in NOTES:
        # explicitly generate metadata (the missing wire-up in official source)
        meta = ms.analyze_content(n)
        t_meta = time.time() - t0
        mid = ms.add_note(content=n, keywords=meta.get('keywords'), context=meta.get('context'),
                          tags=meta.get('tags'), category='test')
        note = ms.memories[mid]
        rows.append({
            'content': n,
            'keywords': note.keywords,
            'context': note.context,
            'tags': note.tags,
            'cum_s': round(time.time() - t0, 1),
        })
    total = time.time() - t0
    return {'model': model, 'total_s': round(total, 1), 'per_note_s': round(total / len(NOTES), 1), 'notes': rows}

def main():
    models = sys.argv[1:] or ['qwen2.5:1.5b', 'qwen2.5:3b']
    out = []
    for m in models:
        print(f'\n=== {m} ===', flush=True)
        try:
            r = run(m)
            out.append(r)
            for row in r['notes']:
                print(f"  [{row['cum_s']}s] {row['content'][:20]}")
                print(f"     keywords={row['keywords']}")
                print(f"     context={row['context']}")
                print(f"     tags={row['tags']}", flush=True)
            print(f"  TOTAL: {r['total_s']}s ({r['per_note_s']}s/note)", flush=True)
        except Exception as e:
            print(f'  FAILED: {e}', flush=True)
            out.append({'model': m, 'error': str(e)})
    print('\n=== Summary ===', flush=True)
    print(json.dumps(out, indent=2, ensure_ascii=False), flush=True)

if __name__ == '__main__':
    main()
