# A-MEM 两处修复说明

日期：2026-12-27
目标文件：`agentic_memory/memory_system.py`

## 问题 1：analyze_content 是死代码，元数据永远为空

**现象**：`add_note()` 写入的笔记 `keywords=[]`、`context="General"`、`tags` 只有调用方传入的值。

**根因**：`AgenticMemorySystem.analyze_content()` 在官方源码中只被定义，**没有任何调用点**。
`add_note()` 直接 `MemoryNote(content=..., **kwargs)`，缺省字段走 `keywords or []` / `context or "General"`。

**修复**：`add_note()` 在 `keywords` 或 `context` 未提供时，自动调用 `analyze_content(content)` 补齐。

```python
if kwargs.get('keywords') is None or kwargs.get('context') is None:
    meta = self.analyze_content(content)
    if kwargs.get('keywords') is None:
        kwargs['keywords'] = meta.get('keywords') or []
    if kwargs.get('context') is None:
        kwargs['context'] = meta.get('context') or 'General'
    if not kwargs.get('tags'):
        kwargs['tags'] = meta.get('tags') or []
```

## 问题 2：tags 失控（数量膨胀、含整句、与 keywords 重复）

**现象**（qwen2.5:3b）：某条笔记 tags 变成
`['用户界面','网络连接','在线服务','语言文化','用户偏好','用户偏好中文交流']`
—— 6 个、跨主题串味、最后一项是整句。

**修复**：新增 `_normalize_meta()`，在解析 LLM 输出后统一清洗：

| 规则 | keywords | tags | context |
|------|----------|------|---------|
| 去重（小写比较） | ✅ | ✅ | — |
| 数量上限 | 6 | **5** | — |
| 单项长度上限 | 20 | **12** | 300 |
| 过滤与 keywords 重复 | — | ✅ | — |
| 过滤整句（含 `。！？；，,.!?;`） | — | ✅ | — |
| 去首尾标点 | ✅ | ✅ | — |

同时强化 prompt 中 tags 的约束描述：

```
// 3-5 broad category labels ONLY (short nouns, e.g. 语言/工具/性能)
// each tag max 8 characters
// never repeat a keyword, never a full sentence
```

## 备份与回滚

原始文件备份：`_audit/BACKUP-A-MEM-20261227/memory_system.py.orig-20261227`（32,697 字节）

回滚：

```powershell
Copy-Item "D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\memory_system.py.orig-20261227" `
          "D:\Tools\DSH optimize\_audit\BACKUP-A-MEM-20261227\agiresearch-A-mem-ceffb86\agentic_memory\memory_system.py" -Force
```

## 验证结果

### 修复前（qwen2.5:1.5b / 3b 同样）

```
keywords: []
context: "General"
tags: ["benchmark"]        ← 只有调用方传入的
```

### 修复后 - qwen2.5:1.5b（3 条，144.7s，48.2s/条）

| 笔记 | keywords | tags |
|------|----------|------|
| 中文交流偏好 | 中文交流, 简体中文, 反馈 | 语言, 文化, 交流（3） |
| DSH/CDP 端口 | 用户, DSH, 桌面端, CDP, 端口, 9439 | 关键词, 内存内容, 用户偏好, 反馈（4） |
| kb.mjs v2 热卡 | kb.mjs, v2, 热卡, tok | 工具, 性能, 主题, 用户（4） |

tags 数量已受控（≤5），无整句。

### 修复后 - qwen2.5:3b

见 `A-mem-fixed.py` 输出。

## 复现命令

```powershell
$env:OPENAI_API_KEY="ollama"
$env:OPENAI_BASE_URL="http://127.0.0.1:11434/v1"
$env:LITELLM_LOCAL_MODEL_COST_MAP="true"
$env:OLLAMA_CONTEXT_LENGTH="8192"

# 启动 Ollama（常驻）
& "C:\Users\jack\AppData\Local\Programs\Ollama\ollama.exe" serve

# 跑验证
python -u A-mem-fixed.py qwen2.5:1.5b qwen2.5:3b
```

## 环境注意

- Ollama 默认 context 为 4096，**3b 的 evolution prompt 会超限导致 llama-server 崩溃**
  （表现为 `Error in memory evolution: Connection error`）
- 必须设 `OLLAMA_CONTEXT_LENGTH=8192` 后再启动 `ollama serve`
- 本机无 GPU，纯 CPU 推理：3b 约 3.84 tokens/s，1.5b 约 2 倍于 3b
