"""
A-MEM dual-model benchmark — compares qwen2.5:1.5b vs qwen2.5:3b via Ollama.
Uses Ollama's OpenAI-compatible endpoint (/v1/chat/completions), no `ollama` py package needed.
Runs sequentially (Ollama single port), measures add/search/evolution time.
"""
import os, sys, time, json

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
    )
OpenAIController.__init__ = _patched_init

from agentic_memory.memory_system import AgenticMemorySystem

NOTES = [
    '用户偏好中文交流，反馈时优先用简体中文。',
    '用户使用 DSH 桌面端，CDP 端口 9439 在线。',
    '用户记忆系统用 kb.mjs v2，热卡 1.3k tok。',
    '用户要求轻量化，不安装 Ollama。',
    'A-MEM 基准用 workbuddy-ai/deepseek-v4.1-flash 828ms。',
    'magpie import-magpie 每周一三五 12:30 同步。',
    'DSH 记忆系统已完成轻量化与省 token 优化。',
    'kb.mjs v2 热卡 1.3k tok，facts 77，notes 75。',
    '方案 A distill 换 group/my-smart，关 dream。',
    'bili 瘦身 index.db 3.68→3.06 GB。',
]

def bench(model_name, notes):
    print(f'\n=== A-MEM Benchmark: {model_name} ===', flush=True)
    t0 = time.time()
    ms = AgenticMemorySystem(
        model_name='all-MiniLM-L6-v2',
        llm_backend='openai',
        llm_model=model_name,
        api_key='ollama',
    )
    t_init = time.time() - t0
    print(f'  init: {t_init:.1f}s', flush=True)

    # add
    t1 = time.time()
    ids = []
    for n in notes:
        mid = ms.add_note(content=n, tags=['benchmark'], category='test')
        ids.append(mid)
    t_add = time.time() - t1
    print(f'  add {len(notes)} notes: {t_add:.2f}s ({t_add/len(notes)*1000:.0f}ms/note)', flush=True)

    # search
    t2 = time.time()
    results = ms.search_agentic('用户偏好什么语言', k=3)
    t_search = time.time() - t2
    print(f'  search: {t_search:.2f}s, hits={len(results)}', flush=True)
    for r in results:
        print(f'    [{r.get("score",0):.3f}] {r.get("content","")[:40]}', flush=True)

    # evolution
    ms.evo_cnt = ms.evo_threshold - 1
    t3 = time.time()
    ms.add_note(content='新记忆：用户喜欢用 ego-lite 浏览器自动化任务。', tags=['benchmark'], category='test')
    t_evo = time.time() - t3
    print(f'  evolution trigger: {t_evo:.2f}s, evo_cnt={ms.evo_cnt}', flush=True)

    return {
        'model': model_name,
        'init_s': round(t_init, 1),
        'add_s': round(t_add, 2),
        'add_ms_per_note': round(t_add / len(notes) * 1000),
        'search_s': round(t_search, 2),
        'search_hits': len(results),
        'evo_s': round(t_evo, 2),
    }

def main():
    print('=== A-MEM Dual-Model Benchmark (1.5b vs 3b) ===', flush=True)
    results = []
    for m in ['qwen2.5:1.5b', 'qwen2.5:3b']:
        try:
            r = bench(m, NOTES)
            results.append(r)
        except Exception as e:
            print(f'  ❌ {m} failed: {e}', flush=True)
            results.append({'model': m, 'error': str(e)})
    print('\n=== Summary ===', flush=True)
    print(json.dumps(results, indent=2, ensure_ascii=False), flush=True)

if __name__ == '__main__':
    main()
