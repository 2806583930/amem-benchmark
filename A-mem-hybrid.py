"""
A-MEM fallback controller: local qwen2.5:1.5b first, remote API (magpie gateway)
as fallback on timeout / connection error / invalid JSON.

Drops into A-MEM without touching its source: after building AgenticMemorySystem,
replace ms.llm_controller.llm with a HybridController.

Scenarios tested:
  A. normal       -> local 1.5b answers
  B. local dead   -> ollama stopped mid-run, remote takes over
  C. local garbage-> model returns invalid JSON, remote takes over
"""
import os, sys, time, json, threading, subprocess

os.environ['HF_ENDPOINT'] = 'https://hf-mirror.com'
os.environ['LITELLM_LOCAL_MODEL_COST_MAP'] = 'true'

sys.path.insert(0, r'D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\agiresearch-A-mem-ceffb86')

from agentic_memory.memory_system import AgenticMemorySystem

LOCAL_BASE = 'http://127.0.0.1:11434/v1'
REMOTE_BASE = 'http://127.0.0.1:3425/v1'
LOCAL_MODEL = 'qwen2.5:1.5b'
REMOTE_MODEL = 'workbuddy-ai/deepseek-v4.1-flash'
LOCAL_TIMEOUT = float(os.environ.get('LOCAL_TIMEOUT', '120'))
REMOTE_TIMEOUT = 240.0

OLLAMA_EXE = r'C:\Users\jack\AppData\Local\Programs\Ollama\ollama.exe'


class HybridController:
    """local-first, remote-fallback. Records which backend answered each call."""

    def __init__(self, model=LOCAL_MODEL, api_key=None, force_local_garbage=False):
        from openai import OpenAI
        self.model = model
        self.local = OpenAI(api_key='ollama', base_url=LOCAL_BASE, timeout=LOCAL_TIMEOUT)
        self.remote = OpenAI(api_key='dummy', base_url=REMOTE_BASE, timeout=REMOTE_TIMEOUT)
        self.force_local_garbage = force_local_garbage
        self.log = []          # list of {backend, ok, ms, reason}
        self._lock = threading.Lock()

    def _record(self, backend, ok, ms, reason=''):
        with self._lock:
            self.log.append({'backend': backend, 'ok': ok, 'ms': round(ms), 'reason': reason})

    def _call(self, client, model, messages, response_format, temperature, backend):
        t = time.time()
        try:
            r = client.chat.completions.create(
                model=model, messages=messages, response_format=response_format,
                temperature=temperature, max_tokens=1000)
            content = r.choices[0].message.content
            json.loads(content)                    # validate JSON
            self._record(backend, True, time.time() - t)
            return content
        except Exception as e:
            self._record(backend, False, time.time() - t, f'{type(e).__name__}: {str(e)[:80]}')
            return None

    def get_completion(self, prompt, response_format=None, temperature=0.7):
        messages = [
            {"role": "system", "content": "You must respond with a JSON object."},
            {"role": "user", "content": prompt},
        ]
        # --- local first -------------------------------------------------
        if self.force_local_garbage:
            self._record('local', False, 0, 'forced garbage (simulated)')
        else:
            out = self._call(self.local, self.model, messages, response_format, temperature, 'local')
            if out is not None:
                return out
        # --- remote fallback ---------------------------------------------
        out = self._call(self.remote, REMOTE_MODEL, messages, response_format, temperature, 'remote')
        if out is not None:
            return out
        raise RuntimeError('both local and remote backends failed')

    def summary(self):
        with self._lock:
            loc = [x for x in self.log if x['backend'] == 'local']
            rem = [x for x in self.log if x['backend'] == 'remote']
        loc_ok = sum(1 for x in loc if x['ok'])
        rem_ok = sum(1 for x in rem if x['ok'])
        return {
            'local_ok': loc_ok,
            'local_fail': sum(1 for x in loc if not x['ok']),
            'remote_ok': rem_ok,
            'remote_fail': sum(1 for x in rem if not x['ok']),
            'local_avg_ms': round(sum(x['ms'] for x in loc if x['ok']) / max(1, loc_ok)),
            'remote_avg_ms': round(sum(x['ms'] for x in rem if x['ok']) / max(1, rem_ok)),
        }


def ollama_up():
    import urllib.request
    try:
        urllib.request.urlopen('http://127.0.0.1:11434/v1/models', timeout=3)
        return True
    except Exception:
        return False


def ollama_stop():
    subprocess.run([OLLAMA_EXE, 'stop', LOCAL_MODEL], capture_output=True, timeout=60)
    subprocess.run(['taskkill', '/F', '/IM', 'ollama.exe'], capture_output=True)
    subprocess.run(['taskkill', '/F', '/IM', 'ollama app.exe'], capture_output=True)
    time.sleep(2)


def ollama_start():
    subprocess.Popen([OLLAMA_EXE, 'serve'], creationflags=0x00000008,  # DETACHED_PROCESS
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(40):
        if ollama_up():
            return True
        time.sleep(1)
    return False


NOTES = ['用户偏好中文交流，反馈时优先用简体中文。',
         '用户使用 DSH 桌面端，CDP 端口 9439 在线。']


def run_scenario(name, force_local_garbage=False):
    print(f'\n=== 场景 {name} ===', flush=True)
    ms = AgenticMemorySystem(model_name='all-MiniLM-L6-v2', llm_backend='openai',
                             llm_model=LOCAL_MODEL, api_key='ollama')
    h = HybridController(model=LOCAL_MODEL, force_local_garbage=force_local_garbage)
    ms.llm_controller.llm = h          # <--- injection: replace OpenAIController with HybridController
    t0 = time.time()
    ids = [ms.add_note(content=n) for n in NOTES]
    total = time.time() - t0
    print(f'  写入 {len(NOTES)} 条: {total:.1f}s', flush=True)
    for i in ids:
        n = ms.memories[i]
        print(f'    keywords={n.keywords}  tags={n.tags}', flush=True)
    print(f'  调用统计: {json.dumps(h.summary(), ensure_ascii=False)}', flush=True)
    for x in h.log:
        print(f'    [{x["backend"]:6}] {"OK  " if x["ok"] else "FAIL"} {x["ms"]:>6}ms  {x["reason"]}', flush=True)
    return {'scenario': name, 'total_s': round(total, 1), **h.summary()}


def main():
    results = []
    scenarios = sys.argv[1:] or ['A']
    if 'A' in scenarios:
        if not ollama_up():
            print('starting ollama...', flush=True); ollama_start()
        results.append(run_scenario('A 正常：本地 1.5b 优先'))
    if 'B' in scenarios:
        print('stopping ollama to simulate local outage...', flush=True)
        ollama_stop()
        results.append(run_scenario('B 本地宕机：远程兜底'))
        print('restarting ollama...', flush=True); ollama_start()
    if 'C' in scenarios:
        results.append(run_scenario('C 本地返回垃圾 JSON：远程兜底', force_local_garbage=True))
    print('\n=== 总结 ===', flush=True)
    print(json.dumps(results, indent=2, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
