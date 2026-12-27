"""
dsh-memory.hybrid — Agentic Memory with local-first / remote-fallback LLM controller.

Wraps A-MEM (agiresearch/A-mem) and adds:

1. **Local-first LLM**: Ollama `qwen2.5:1.5b` via its OpenAI-compatible endpoint
   (zero token cost, runs on CPU).
2. **Remote fallback**: any OpenAI-compatible endpoint (default: magpie gateway
   `workbuddy-ai/deepseek-v4.1-flash` at http://127.0.0.1:3425/v1).
   Kicks in when local times out / connection error / returns invalid JSON.
3. **Auto metadata**: `add_note()` auto-generates `keywords`/`context`/`tags`
   via `analyze_content()` — upstream A-MEM defines this but never calls it.
4. **Tag sanitization**: dedupe, max 5 tags, ≤12 chars each, drop whole sentences,
   drop tags that duplicate keywords.

Usage::

    from dsh_memory import HybridAgenticMemorySystem

    ms = HybridAgenticMemorySystem(
        model_name="all-MiniLM-L6-v2",   # local embedding
        llm_model="qwen2.5:1.5b",        # local LLM via Ollama
        remote_model="workbuddy-ai/deepseek-v4.1-flash",
        api_key="dummy",
    )
    mid = ms.add_note(content="用户偏好中文交流，反馈时优先用简体中文。")
    results = ms.search_agentic("用户偏好什么语言", k=3)

Environment variables:

    OPENAI_BASE_URL   local Ollama endpoint        (default http://127.0.0.1:11434/v1)
    REMOTE_BASE_URL   remote fallback endpoint     (default http://127.0.0.1:3425/v1)
    LOCAL_TIMEOUT     local timeout seconds        (default 120)
    HF_ENDPOINT       embedding model mirror       (default https://hf-mirror.com)
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from typing import Any, Dict, List, Optional, Tuple

# Avoid litellm's remote cost-map fetch (blocked/slow in CN networks) before importing A-MEM
os.environ.setdefault("LITELLM_LOCAL_MODEL_COST_MAP", "true")
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")

from openai import OpenAI

_AMEM_SRC = os.environ.get(
    "AMEM_SRC",
    r"D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\agiresearch-A-mem-ceffb86",
)
if _AMEM_SRC not in sys.path:
    sys.path.insert(0, _AMEM_SRC)

from agentic_memory.memory_system import AgenticMemorySystem  # noqa: E402

LOCAL_BASE = os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:11434/v1")
REMOTE_BASE = os.environ.get("REMOTE_BASE_URL", "http://127.0.0.1:3425/v1")
LOCAL_MODEL = os.environ.get("LOCAL_MODEL", "qwen2.5:1.5b")
REMOTE_MODEL = os.environ.get("REMOTE_MODEL", "workbuddy-ai/deepseek-v4.1-flash")
LOCAL_TIMEOUT = float(os.environ.get("LOCAL_TIMEOUT", "120"))
REMOTE_TIMEOUT = 240.0


class HybridController:
    """Local-first LLM controller with remote fallback.

    Mirrors the interface A-MEM expects from its LLM controller
    (``get_completion(prompt, response_format, temperature)``).
    """

    def __init__(
        self,
        model: str = LOCAL_MODEL,
        api_key: Optional[str] = None,
        force_local_garbage: bool = False,
    ):
        from openai import OpenAI

        self.model = model
        self.local = OpenAI(api_key="ollama", base_url=LOCAL_BASE, timeout=LOCAL_TIMEOUT)
        self.remote = OpenAI(api_key="dummy", base_url=REMOTE_BASE, timeout=REMOTE_TIMEOUT)
        self.force_local_garbage = force_local_garbage
        self.log: List[Dict[str, Any]] = []
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ #
    # internal
    # ------------------------------------------------------------------ #
    def _record(self, backend: str, ok: bool, ms: float, reason: str = "") -> None:
        with self._lock:
            self.log.append(
                {"backend": backend, "ok": ok, "ms": round(ms), "reason": reason}
            )

    def _call(
        self,
        client: OpenAI,
        model: str,
        messages: List[Dict[str, str]],
        response_format: Optional[Dict[str, Any]],
        temperature: float,
        backend: str,
    ) -> Optional[str]:
        t = time.time()
        try:
            r = client.chat.completions.create(
                model=model,
                messages=messages,
                response_format=response_format,
                temperature=temperature,
                max_tokens=1000,
            )
            content = r.choices[0].message.content
            json.loads(content)  # validate JSON
            self._record(backend, True, time.time() - t)
            return content
        except Exception as e:
            self._record(backend, False, time.time() - t, f"{type(e).__name__}: {e}")
            return None

    # ------------------------------------------------------------------ #
    # public
    # ------------------------------------------------------------------ #
    def get_completion(
        self,
        prompt: str,
        response_format: Optional[Dict[str, Any]] = None,
        temperature: float = 0.7,
    ) -> str:
        messages = [
            {"role": "system", "content": "You must respond with a JSON object."},
            {"role": "user", "content": prompt},
        ]
        # local first
        if not self.force_local_garbage:
            out = self._call(
                self.local,
                self.model,
                messages,
                response_format,
                temperature,
                "local",
            )
            if out is not None:
                return out
        # remote fallback
        out = self._call(
            self.remote,
            REMOTE_MODEL,
            messages,
            response_format,
            temperature,
            "remote",
        )
        if out is not None:
            return out
        raise RuntimeError("both local and remote backends failed")

    def summary(self) -> Dict[str, Any]:
        with self._lock:
            loc = [x for x in self.log if x["backend"] == "local"]
            rem = [x for x in self.log if x["backend"] == "remote"]
        loc_ok = sum(1 for x in loc if x["ok"])
        rem_ok = sum(1 for x in rem if x["ok"])
        return {
            "local_ok": loc_ok,
            "local_fail": sum(1 for x in loc if not x["ok"]),
            "remote_ok": rem_ok,
            "remote_fail": sum(1 for x in rem if not x["ok"]),
            "local_avg_ms": round(
                sum(x["ms"] for x in loc if x["ok"]) / max(1, loc_ok)
            ),
            "remote_avg_ms": round(
                sum(x["ms"] for x in rem if x["ok"]) / max(1, rem_ok)
            ),
        }


# ---------------------------------------------------------------------- #
# sanitization (fixes A-MEM upstream tag bloat bug)
# ---------------------------------------------------------------------- #
def _clean(items: List[str], max_n: int, max_len: int) -> List[str]:
    out: List[str] = []
    seen: set = set()
    for it in items or []:
        s = str(it).strip().strip(".,;:，。；：、")
        if not s or len(s) > max_len:
            continue
        key = s.lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(s)
        if len(out) >= max_n:
            break
    return out


def normalize_meta(meta: Dict[str, Any], content: str) -> Dict[str, Any]:
    """Sanitize LLM-generated metadata: dedupe, bound counts, drop runaway tags."""
    keywords = _clean(meta.get("keywords"), 6, 20)
    tags = _clean(meta.get("tags"), 5, 12)
    kw_lower = {k.lower() for k in keywords}
    tags = [
        t
        for t in tags
        if t.lower() not in kw_lower
        and not any(p in t for p in "。！？；，,.!?;")
    ]
    context = str(meta.get("context") or "").strip()
    if not context or len(context) > 300:
        context = content[:100]
    return {"keywords": keywords, "context": context, "tags": tags}


class HybridAgenticMemorySystem:
    """A-MEM with local-first / remote-fallback LLM and auto metadata generation.

    Same public API as ``agentic_memory.memory_system.AgenticMemorySystem``.
    """

    def __init__(
        self,
        model_name: str = "all-MiniLM-L6-v2",
        llm_backend: str = "openai",
        llm_model: str = LOCAL_MODEL,
        evo_threshold: int = 100,
        api_key: Optional[str] = None,
        remote_model: str = REMOTE_MODEL,
        local_timeout: float = LOCAL_TIMEOUT,
    ):
        from agentic_memory.llm_controller import OpenAIController

        # monkey-patch OpenAIController to honor OPENAI_BASE_URL / remote base
        _orig_init = OpenAIController.__init__

        def _patched_init(self2, model: str = "gpt-4", api_key2: Optional[str] = None):
            self2.model = model
            self2.client = OpenAI(
                api_key=api_key2 or os.environ.get("OPENAI_API_KEY", "dummy"),
                base_url=os.environ.get("OPENAI_BASE_URL", LOCAL_BASE),
                timeout=LOCAL_TIMEOUT,
            )

        OpenAIController.__init__ = _patched_init

        self.ms = AgenticMemorySystem(
            model_name=model_name,
            llm_backend=llm_backend,
            llm_model=llm_model,
            evo_threshold=evo_threshold,
            api_key=api_key,
        )
        # inject hybrid controller in place of OpenAIController
        self.llm = HybridController(model=llm_model)
        self.ms.llm_controller.llm = self.llm

    # ------------------------------------------------------------------ #
    # delegated API
    # ------------------------------------------------------------------ #
    def add_note(
        self,
        content: str,
        time: Optional[str] = None,
        **kwargs,
    ) -> str:
        """Add a note, auto-generating keywords/context/tags via LLM."""
        if time is not None:
            kwargs["timestamp"] = time
        if kwargs.get("keywords") is None or kwargs.get("context") is None:
            meta = self.ms.analyze_content(content)
            meta = normalize_meta(meta, content)
            if kwargs.get("keywords") is None:
                kwargs["keywords"] = meta.get("keywords") or []
            if kwargs.get("context") is None:
                kwargs["context"] = meta.get("context") or "General"
            if not kwargs.get("tags"):
                kwargs["tags"] = meta.get("tags") or []
        return self.ms.add_note(content=content, time=time, **kwargs)

    def add_notes(
        self,
        contents: List[str],
        time: Optional[str] = None,
        **kwargs,
    ) -> List[str]:
        return [self.add_note(c, time=time, **kwargs) for c in contents]

    def search_agentic(
        self,
        query: str,
        k: int = 5,
    ) -> List[Dict[str, Any]]:
        return self.ms.search_agentic(query, k=k)

    def search_memories(
        self,
        query: str,
        limit: int = 5,
    ) -> List[Dict[str, Any]]:
        return self.ms.search_memories(query, limit=limit)

    def update_memory(
        self,
        memory_id: str,
        content: str,
    ) -> None:
        self.ms.update_memory(memory_id, content)

    def delete_memory(self, memory_id: str) -> None:
        self.ms.delete_memory(memory_id)

    def get_memory(self, memory_id: str) -> Optional[Dict[str, Any]]:
        return self.ms.get_memory(memory_id)

    def list_memories(self) -> List[Dict[str, Any]]:
        return self.ms.list_memories()

    def consolidate(self) -> None:
        self.ms.consolidate_memories()

    def summary(self) -> Dict[str, Any]:
        return {
            "local": self.llm.summary(),
            "memories": len(self.ms.memories),
        }
