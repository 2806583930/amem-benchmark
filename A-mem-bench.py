"""
A-MEM benchmark runner — uses workbuddy-ai deepseek-v4.1-flash via magpie gateway
(no Ollama needed), with all-MiniLM-L6-v2 embeddings via sentence-transformers.
Zero modification to A-MEM source; monkey-patches OpenAI client base_url.
"""
import os, sys

os.environ['OPENAI_API_KEY'] = 'dummy'
os.environ['OPENAI_BASE_URL'] = 'http://127.0.0.1:3425/v1'
os.environ['HF_ENDPOINT'] = 'https://hf-mirror.com'
os.environ['LITELLM_LOCAL_MODEL_COST_MAP'] = 'true'

sys.path.insert(0, r'D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\agiresearch-A-mem-ceffb86')

from agentic_memory.llm_controller import OpenAIController, BaseLLMController

# Monkey-patch: OpenAIController should honor OPENAI_BASE_URL
_orig_init = OpenAIController.__init__
def _patched_init(self, model='gpt-4', api_key=None):
    from openai import OpenAI
    self.model = model
    self.client = OpenAI(
        api_key=api_key or os.getenv('OPENAI_API_KEY', 'dummy'),
        base_url=os.getenv('OPENAI_BASE_URL', 'http://127.0.0.1:3425/v1'),
    )
OpenAIController.__init__ = _patched_init

from agentic_memory.memory_system import AgenticMemorySystem

def main():
    print('=== A-MEM Benchmark (workbuddy-ai + magpie gateway) ===', flush=True)
    ms = AgenticMemorySystem(
        model_name='all-MiniLM-L6-v2',
        llm_backend='openai',
        llm_model='workbuddy-ai/deepseek-v4.1-flash',
        api_key='dummy',
    )
    print('✅ System initialized.', flush=True)

    # Add notes
    notes = [
        '用户偏好中文交流，反馈时优先用简体中文。',
        '用户使用 DSH 桌面端，CDP 端口 9439 在线。',
        '用户记忆系统用 kb.mjs v2，热卡 1.3k tok。',
        '用户要求轻量化，不安装 Ollama。',
        'A-MEM 基准用 workbuddy-ai/deepseek-v4.1-flash 828ms。',
        ' magpie import-magpie 每周一三五 12:30 同步。',
    ]
    ids = []
    for n in notes:
        mid = ms.add_note(content=n, tags=['benchmark'], category='test')
        ids.append(mid)
        print(f'  + note {mid}: {n[:30]}...', flush=True)

    # Search
    print('\n--- search ---', flush=True)
    results = ms.search_agentic('用户偏好什么语言', k=3)
    for r in results:
        print(f'  [{r.get("score",0):.3f}] {r.get("content","")[:60]}', flush=True)

    # Evolution (add more to trigger)
    print('\n--- evolution ---', flush=True)
    ms.evo_cnt = ms.evo_threshold - 1
    ms.add_note(content='新记忆：用户喜欢用 ego-lite 浏览器自动化任务。', tags=['benchmark'], category='test')
    print(f'  evo_cnt={ms.evo_cnt}, history={len(ms.evolution_history)}', flush=True)

if __name__ == '__main__':
    main()
