# dsh-memory

**Agentic Memory with local-first / remote-fallback LLM controller.**

A lightweight wrapper around [A-MEM](https://github.com/agiresearch/A-mem) that adds a robust LLM controller:

- **Local-first**: Ollama `qwen2.5:1.5b` via its OpenAI-compatible endpoint (zero token cost, runs on CPU).
- **Remote fallback**: any OpenAI-compatible endpoint (default: magpie gateway `workbuddy-ai/deepseek-v4.1-flash` at `http://127.0.0.1:3425/v1`).
- **Auto metadata**: `add_note()` auto-generates `keywords`/`context`/`tags` via LLM — upstream A-MEM defines `analyze_content()` but never calls it.
- **Tag sanitization**: dedupe, max 5 tags, ≤12 chars each, drop whole sentences, drop tags that duplicate keywords.

## Quick start

```bash
pip install dsh-memory
```

```python
from dsh_memory import HybridAgenticMemorySystem

ms = HybridAgenticMemorySystem(
    model_name="all-MiniLM-L6-v2",   # local embedding (sentence-transformers)
    llm_model="qwen2.5:1.5b",        # local LLM via Ollama
    remote_model="workbuddy-ai/deepseek-v4.1-flash",  # remote fallback
    api_key="dummy",                 # any non-empty string
)

# add_note auto-generates keywords/context/tags locally
mid = ms.add_note(content="用户偏好中文交流，反馈时优先用简体中文。")

# search
results = ms.search_agentic("用户偏好什么语言", k=3)

# health
print(ms.summary())
# {'local': {'local_ok': 2, ...}, 'memories': 1}
```

## Environment variables

| Var | Default | Meaning |
|-----|---------|---------|
| `OPENAI_BASE_URL` | `http://127.0.0.1:11434/v1` | local Ollama OpenAI-compatible endpoint |
| `REMOTE_BASE_URL` | `http://127.0.0.1:3425/v1` | remote fallback endpoint |
| `LOCAL_TIMEOUT` | `120` | seconds before falling back to remote |
| `HF_ENDPOINT` | `https://hf-mirror.com` | HuggingFace mirror for embedding model |

## Requirements

- Ollama running with `qwen2.5:1.5b` pulled:
  ```bash
  ollama pull qwen2.5:1.5b
  ```
- Remote endpoint reachable (magpie gateway or any OpenAI-compatible API).
- Python 3.8+

## Verified behavior

| Scenario | Local | Remote | Result |
|----------|-------|--------|--------|
| Normal | 3 OK | 0 | ✅ |
| Local down | 3 FAIL | 3 OK | ✅ |
| Local returns invalid JSON | 3 FAIL | 3 OK | ✅ |

## License

MIT
