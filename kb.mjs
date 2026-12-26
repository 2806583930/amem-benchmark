#!/usr/bin/env node
/**
 * kb.mjs v2 — 「所有 agent 共用的本地个人知识库」
 *
 * v1 的三个机制（保持不变）：
 *   1. 事实身份   每条事实 = subject + predicate + 值，有独立文件
 *   2. 时间有效期 旧值不删除，只写 valid_until；任何时刻可回答"当时是什么"
 *   3. 自动链接   从内容自动抽 subject 提及生成 backlink，不依赖人手动维护
 *
 * v2 新增（解决 INJECT.md 从 700 tok 膨胀到 13,677 tok 的血崩）：
 *   4. 分层门禁   tier: hot | warm | cold。热卡只渲染 hot；超长内容自动沉 warm/cold
 *   5. 冷索引     index/memory.sqlite（node:sqlite FTS5 trigram），<10ms 按需召回
 *   6. 零后台     所有写入都是确定性 CLI，零 LLM、零常驻进程
 *
 * 存储：纯 Markdown + 扁平 YAML frontmatter（Obsidian 能直接打开，任何 agent 能读）
 *       时间线写在正文表格里（无需嵌套 YAML）
 * 索引：全部派生、可重建
 *
 * 用法：
 *   node kb.mjs init
 *   node kb.mjs set <subject> <predicate> <value> [--source ..] [--conf high] [--tags a,b]
 *                [--tier hot|warm|cold] [--importance 0-4]
 *   node kb.mjs get <subject> [<predicate>]
 *   node kb.mjs history <subject>
 *   node kb.mjs query <text>
 *   node kb.mjs link
 *   node kb.mjs render [--max-facts 18] [--max-inline 140] [--max-chars 2400]
 *   node kb.mjs index [--rebuild] [--json]
 *   node kb.mjs search <text> [--limit 5] [--max-chars 2400] [--tier hot|warm|cold|all] [--json]
 *   node kb.mjs note <slug> [--title T] [--tags a,b] [--content C | --stdin]
 *   node kb.mjs stats [--json]
 *   node kb.mjs runtime [--json]
 *   node kb.mjs skills [--json]
 *   node kb.mjs skill <adopt|dismiss|revive|archive|extend|promote> <id> [--cost N] [--days N]
 *   node kb.mjs suggest <skill> <problem> [--from-session S] [--conf 0.6]
 *   node kb.mjs skills-audit [--apply] [--json]
 *
 * 设计红线：
 *   - 不删历史：旧值只写 valid_until
 *   - 不猜：value 缺失直接报错，绝不写成 undefined
 *   - 不静默截断：超限自动降 tier 并明示，不悄悄丢内容
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KB = process.env.KB_DIR || path.join(os.homedir(), 'kb');
const DIRS = {
  facts: path.join(KB, 'facts'),
  notes: path.join(KB, 'notes'),
  archive: path.join(KB, 'archive'),
  index: path.join(KB, 'index'),
};

// ---------------------------------------------------------------- 门禁默认值
const GATE_DEFAULTS = {
  maxFacts: 32,        // 热卡最多渲染多少条
  maxInlineChars: 140, // 单条 value 进入热卡的最大字符数
  maxTotalChars: 5000, // 热卡总字符硬上限
  // 未显式声明 tier 时的归类：短事实维持原行为（hot，仍在热卡里），
  // 超长事实自动 cold（不再污染热卡，但完整保留在 facts/ 且可 search 召回）
  defaultTier: 'hot',
};

/** 门禁参数可从 ~/kb/kb.json 覆盖（供 dsh-memory-ui 设置页读写） */
function loadGate() {
  const p = path.join(KB, 'kb.json');
  const g = { ...GATE_DEFAULTS };
  if (fs.existsSync(p)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
      for (const k of Object.keys(GATE_DEFAULTS)) {
        if (cfg[k] !== undefined && typeof cfg[k] === typeof GATE_DEFAULTS[k]) g[k] = cfg[k];
      }
    } catch { /* 坏配置回落默认值 */ }
  }
  return g;
}
const GATE = loadGate();

// ---------------------------------------------------------------- 工具
const nowIso = () => new Date().toISOString();
const today = () => nowIso().slice(0, 10);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '').slice(0, 80);
const ensure = (d) => fs.mkdirSync(d, { recursive: true });
const factFile = (subject, predicate) => path.join(DIRS.facts, `${slug(subject)}.${slug(predicate || 'value')}.md`);

/** 与 DSH token-meter 校准过的估算：CJK 0.75 tok/字，非 CJK 1/3.9 tok/字 */
function estTokens(str) {
  if (!str) return 0;
  let cjk = 0, other = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if ((c >= 0x4e00 && c <= 0x9fff) || (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef)) cjk++;
    else other++;
  }
  return Math.round(cjk * 0.75 + other / 3.9);
}

function out(obj, asJson) {
  if (asJson) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); return; }
  process.stdout.write((typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2)) + '\n');
}

function die(msg) { process.stderr.write('kb: ' + msg + '\n'); process.exit(1); }

// ---------------------------------------------------------------- 扁平 frontmatter
function parseFrontmatter(text) {
  if (!text.startsWith('---')) return { fm: {}, body: text };
  const end = text.indexOf('\n---', 3);
  if (end < 0) return { fm: {}, body: text };
  const fm = {};
  for (const line of text.slice(3, end).split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const [, k, raw] = m;
    let v = raw.trim();
    if (v === 'true') v = true;
    else if (v === 'false') v = false;
    else if (v === 'null' || v === '~') v = null;
    else if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
    else if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    else v = v.replace(/^["']|["']$/g, '');
    fm[k] = v;
  }
  return { fm, body: text.slice(end + 4).replace(/^\r?\n/, '') };
}

function fmLine(v) {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  return /[:#\n]/.test(s) ? JSON.stringify(s) : s;
}

// ---------------------------------------------------------------- 时间线（markdown 表）
const TL_HEADER = '| value | valid_from | valid_until | confidence | source |';
const TL_SEP = '| :--- | :--- | :--- | :--- | :--- |';

function parseTimeline(body) {
  const lines = body.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === TL_HEADER);
  if (i < 0) return [];
  const rows = [];
  for (let j = i + 2; j < lines.length; j++) {
    const line = lines[j].trim();
    if (!line.startsWith('|')) break;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.length < 5) continue;
    const [value, valid_from, valid_until, confidence, source] = cells;
    rows.push({
      value: value.replace(/^`|`$/g, ''),
      valid_from,
      valid_until: valid_until === '现在' || valid_until === '' ? null : valid_until,
      confidence,
      source: source === '-' ? '' : source,
    });
  }
  return rows;
}

function renderTimeline(rows) {
  return [TL_HEADER, TL_SEP, ...rows.map((r) => `| ${r.value} | ${r.valid_from} | ${r.valid_until || '现在'} | ${r.confidence || 'high'} | ${r.source || '-'} |`)].join('\n');
}

function readFactFileByPath(p) {
  if (!fs.existsSync(p)) return null;
  const { fm, body } = parseFrontmatter(fs.readFileSync(p, 'utf8'));
  return { file: p, fm, body, timeline: parseTimeline(body) };
}

function readFactFile(subject, predicate) {
  return readFactFileByPath(factFile(subject, predicate));
}

function activeClaim(rows) {
  const open = rows.filter((r) => r.valid_until === null);
  return open.length ? open[open.length - 1] : rows[rows.length - 1] || null;
}

/** 脏事实判据：value 是字面 undefined/null/空，或 predicate 被错写成正文 */
function isCorruptFact(fm, claim) {
  const v = String(claim?.value ?? '').trim();
  if (v === '' || v === 'undefined' || v === 'null') return true;
  if (String(fm?.predicate ?? '').length > 80) return true;
  return false;
}

/** tier 归类：显式声明优先；未声明按 value 长度自动判 */
function resolveTier(fm, value) {
  const t = String(fm.tier || '').toLowerCase();
  if (t === 'hot' || t === 'warm' || t === 'cold') return t;
  return String(value || '').length <= GATE.maxInlineChars ? GATE.defaultTier : 'cold';
}

function allFactFiles() {
  if (!fs.existsSync(DIRS.facts)) return [];
  return fs.readdirSync(DIRS.facts).filter((f) => f.endsWith('.md')).map((f) => readFactFileByPath(path.join(DIRS.facts, f))).filter(Boolean);
}

// ---------------------------------------------------------------- 命令：init
function init() {
  ensure(KB);
  for (const d of Object.values(DIRS)) ensure(d);
  fs.writeFileSync(path.join(KB, 'README.md'), `# 个人知识库

唯一真相源。纯 Markdown + 扁平 frontmatter，任何 agent 可读写，Obsidian 可直接打开。

## 目录
- \`facts/\`   事实：一个 subject 一个文件，正文带时间线表
- \`notes/\`   长文笔记（证据层，不进热卡）
- \`archive/\` 被取代的内容（可追溯）
- \`index/\`   派生索引（memory.sqlite FTS5 + current.json + backlinks.json）
- \`INJECT.md\` 常驻注入摘要（自动生成，只含 tier: hot）

## 铁律
1. 一条事实一个文件，**只追加行，不改旧行**。
2. 每个 subject 同时只有一个 \`valid_until = 现在\` 的 claim —— 这就是当前真相。
3. 新值与当前值不同 → 旧行 \`valid_until\` 填上时间，新行追加在末尾。旧值不删。
4. 链接不手建，\`node kb.mjs link\` 从正文自动生成。
5. **热卡门禁**：\`tier: hot\` 且 value ≤ ${GATE.maxInlineChars} 字符才进 INJECT.md。
   长文写 \`notes/\`，用 \`node kb.mjs search\` 按需召回。
`);
  console.log('✓ 初始化:', KB);
  console.log(`  门禁: hot ≤ ${GATE.maxInlineChars} 字符 · 最多 ${GATE.maxFacts} 条 · 总长 ≤ ${GATE.maxTotalChars} 字符`);
}

// ---------------------------------------------------------------- 命令：set
function setFact(subject, predicate, value, opts = {}) {
  if (!subject) die('缺少 subject');
  if (value === undefined || value === null || String(value).trim() === '') {
    const shownPredicate = predicate || '(空)';
    die(`缺少 value（subject=${subject}, predicate=${shownPredicate}）—— 拒绝写入 undefined`);
  }
  predicate = predicate || 'value';
  value = String(value).trim();

  // 防错：predicate 里出现长句/空格，通常是把正文错传到第 2 参数
  if (predicate.length > 60 || /\s{2,}/.test(predicate)) {
    die(`predicate 疑似误传正文（length=${predicate.length}）：${predicate.slice(0, 80)}\n` +
        `正确用法：kb.mjs set <subject> <predicate> <value>\n` +
        `长文请用：kb.mjs note <slug> --content "..."`);
  }

  const existing = readFactFile(subject, predicate);
  const fm = existing?.fm || { subject, predicate, tags: [] };
  let rows = existing?.timeline || [];
  const now = opts.from || nowIso();

  const cur = activeClaim(rows);
  if (cur && String(cur.value) === String(value)) {
    console.log(`= ${subject}.${predicate}: 已是 ${value}，无变化`);
    return;
  }
  if (cur && cur.valid_until === null) cur.valid_until = now;
  rows.push({
    value,
    valid_from: now,
    valid_until: null,
    confidence: opts.conf || 'high',
    source: opts.source || 'manual',
  });

  fm.subject = subject;
  fm.predicate = predicate;
  if (opts.tags) fm.tags = [...new Set([...(fm.tags || []), ...String(opts.tags).split(',')])];

  // tier 门禁：显式声明优先；未声明按长度自动判；hot 超限自动降级（明示，不静默）
  const requested = String(opts.tier || '').toLowerCase();
  if (requested === 'hot' && value.length > GATE.maxInlineChars) {
    fm.tier = 'warm';
    console.log(`⚠ value ${value.length} 字符 > 热卡上限 ${GATE.maxInlineChars}，tier 自动 hot → warm（仍可 search 召回）`);
  } else if (requested === 'hot' || requested === 'warm' || requested === 'cold') {
    fm.tier = requested;
  } else if (fm.tier === undefined) {
    fm.tier = value.length <= GATE.maxInlineChars ? GATE.defaultTier : 'cold';
  }
  if (opts.importance !== undefined) fm.importance = Number(opts.importance);

  const head = ['---', ...Object.entries(fm).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => `${k}: ${fmLine(v)}`), '---'];
  const body = [
    '',
    `# ${subject}.${predicate}`,
    '',
    `当前值: \`${value}\``,
    ...(cur && cur.value !== value ? [`> 已取代：\`${String(cur.value).slice(0, 200)}\`（${cur.valid_from} → ${now}）`] : []),
    '',
    '## 时间线',
    '',
    renderTimeline(rows),
    '',
  ];
  fs.writeFileSync(factFile(subject, predicate), [...head, ...body].join('\n'));
  console.log(`✓ ${subject}.${predicate} [tier=${fm.tier}]: ${cur && cur.value !== value ? `${String(cur.value).slice(0, 40)} → ` : ''}${value.slice(0, 80)}`);
  render();
  // 索引是派生的，异步重建，失败不阻断写入
  indexAll({ silent: true }).catch(() => {});
}

// ---------------------------------------------------------------- 命令：get / history
function getFact(subject, predicate) {
  const out2 = [];
  for (const { fm, timeline } of allFactFiles()) {
    if (predicate && fm.predicate !== predicate) continue;
    if (subject && fm.subject !== subject && !String(fm.subject).includes(subject)) continue;
    const a = activeClaim(timeline);
    if (a) out2.push({ subject: fm.subject, predicate: fm.predicate, value: a.value, since: a.valid_from, source: a.source, confidence: a.confidence, tier: fm.tier ?? null });
  }
  return out2;
}

function history(subject) {
  const files = allFactFiles().filter((f) => f.fm.subject === subject || String(f.fm.subject).includes(subject));
  if (!files.length) { console.log('没有该 subject:', subject); return; }
  for (const f of files.sort((a, b) => String(a.fm.predicate).localeCompare(String(b.fm.predicate)))) {
    console.log(`\n${f.fm.subject}.${f.fm.predicate || 'value'}  [tier=${f.fm.tier ?? '(未声明)'}]`);
    for (const r of f.timeline) console.log(`  ${String(r.value).slice(0, 120).padEnd(40)} ${r.valid_from} → ${r.valid_until || '现在'}   ${r.confidence}  ${r.source}`);
  }
}

// ---------------------------------------------------------------- 命令：link
function autoLink() {
  const subjects = allFactFiles().map((f) => f.fm.subject).filter(Boolean);
  const notesDir = DIRS.notes;
  const notes = fs.existsSync(notesDir) ? fs.readdirSync(notesDir).filter((x) => x.endsWith('.md')) : [];
  const titles = notes.map((f) => ({ file: f, title: parseFrontmatter(fs.readFileSync(path.join(notesDir, f), 'utf8')).fm.title || f.replace(/\.md$/, '') }));

  const bySubject = {}, byNote = {};
  const add = (o, k, v) => { (o[k] ||= new Set()).add(v); };
  for (const n of titles) {
    const text = fs.readFileSync(path.join(notesDir, n.file), 'utf8');
    for (const s of subjects) if (s.length >= 3 && text.includes(s)) { add(bySubject, s, n.file); add(byNote, n.file, s); }
  }
  for (const a of titles) {
    const text = fs.readFileSync(path.join(notesDir, a.file), 'utf8');
    for (const b of titles) if (a.file !== b.file && b.title.length >= 4 && text.includes(b.title)) add(byNote, a.file, b.file);
  }
  const norm = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v]]));
  const res = { bySubject: norm(bySubject), byNote: norm(byNote) };
  ensure(DIRS.index);
  fs.writeFileSync(path.join(DIRS.index, 'backlinks.json'), JSON.stringify(res, null, 2));
  const edges = Object.values(res.bySubject).reduce((a, v) => a + v.length, 0);
  console.log(`✓ backlink: ${Object.keys(res.bySubject).length} 个 subject 被笔记引用，共 ${edges} 条边`);
  return res;
}

// ---------------------------------------------------------------- 命令：repair（脏事实无损迁移）
/**
 * 早期 `kb.mjs set <subject> <整段正文>` 误把正文传进 predicate，导致 value=undefined、
 * predicate 长达数百字符。这里把它们**无损**迁到 notes/archive-mnemon/（仍是可检索的
 * Markdown 笔记），再删掉 facts/ 里的脏条目，让热卡恢复干净。
 */
function repair(opts = {}) {
  const apply = !!opts.apply;
  const facts = collectActiveFacts().filter((f) => f.corrupt);
  const targetDir = path.join(DIRS.notes, 'archive-mnemon');
  const plan = [];
  const used = new Set();
  for (const f of facts) {
    const base = `corrupt-${slug(f.subject) || 'fact'}`;
    let name = base + '.md';
    let n = 2;
    while (used.has(name) || fs.existsSync(path.join(targetDir, name))) { name = `${base}-${n}.md`; n++; }
    used.add(name);
    plan.push({ subject: f.subject, predicateLen: String(f.predicate).length, from: f.filePath, to: path.join(targetDir, name) });
  }
  if (!apply) return { apply: false, count: plan.length, plan: plan.map(({ from, to, subject, predicateLen }) => ({ subject, predicateLen, from, to })) };

  ensure(targetDir);
  for (const p of plan) {
    const raw = fs.readFileSync(p.from, 'utf8');
    const { fm } = parseFrontmatter(raw);
    const note = [
      '---',
      `title: ${fmLine(String(fm.subject || p.subject))}`,
      `date: ${today()}`,
      'tags: [migrated, corrupt-fact]',
      'tier: cold',
      'source: kb.mjs repair',
      '---',
      '',
      `# ${fm.subject || p.subject}`,
      '',
      `> 迁移自 facts/${p.from.split(/[\\/]/).pop()}（${today()}）：原始 predicate 被误写成正文，value 为 undefined。内容完整保留，可用 kb.mjs search 召回。`,
      '',
      raw,
      '',
    ].join('\n');
    fs.writeFileSync(p.to, note);
    fs.unlinkSync(p.from);
  }
  render();
  indexAll({ silent: true }).catch(() => {});
  return { apply: true, moved: plan.length, items: plan.map((p) => ({ subject: p.subject, to: p.to })) };
}

// ---------------------------------------------------------------- 命令：render（热卡门禁）
function collectActiveFacts() {
  const facts = [];
  for (const f of allFactFiles()) {
    const a = activeClaim(f.timeline);
    if (!a) continue;
    const tier = resolveTier(f.fm, a.value);
    facts.push({
      subject: f.fm.subject,
      predicate: f.fm.predicate || 'value',
      value: a.value,
      since: a.valid_from,
      source: a.source || null,
      confidence: a.confidence || 'high',
      tier,
      importance: Number(f.fm.importance ?? 0),
      tags: f.fm.tags || [],
      historyCount: f.timeline.length,
      file: path.basename(f.file),
      filePath: f.file,
      chars: String(a.value).length,
      corrupt: isCorruptFact(f.fm, a),
    });
  }
  return facts;
}

function render(opts = {}) {
  ensure(DIRS.index);
  const maxFacts = Number(opts['max-facts'] ?? opts.maxFacts ?? GATE.maxFacts);
  const maxInline = Number(opts['max-inline'] ?? opts.maxInline ?? GATE.maxInlineChars);
  const maxChars = Number(opts['max-chars'] ?? opts.maxChars ?? GATE.maxTotalChars);

  const facts = collectActiveFacts();
  const byTier = { hot: [], warm: [], cold: [] };
  for (const f of facts) byTier[f.tier].push(f);

  // 派生 current.json（全量，供 query/search 用）
  const all = [...facts].sort((a, b) => String(a.subject).localeCompare(String(b.subject)));
  fs.writeFileSync(path.join(DIRS.index, 'current.json'), JSON.stringify({ generatedAt: nowIso(), count: all.length, byTier: { hot: byTier.hot.length, warm: byTier.warm.length, cold: byTier.cold.length }, facts: all }, null, 2));

  // 热卡候选：hot 且 value ≤ maxInline 且非脏数据，按 importance desc → since desc 排序
  const corruptFacts = facts.filter((f) => f.corrupt);
  let hotPool = byTier.hot.filter((f) => !f.corrupt && f.chars <= maxInline);
  const demotedLong = byTier.hot.filter((f) => !f.corrupt).length - hotPool.length;
  hotPool.sort((a, b) => (b.importance - a.importance) || String(b.since).localeCompare(String(a.since)));

  const picked = [];
  const overflow = [];
  let used = 0;
  for (const f of hotPool) {
    const lineBytes = `| \`${f.subject}\` | ${f.predicate} | \`${f.value}\` | ${String(f.since).slice(0, 10)} | ${f.confidence} | ${f.source || '-'} |`.length;
    if (picked.length >= maxFacts || used + lineBytes > maxChars) { overflow.push(f); continue; }
    picked.push(f); used += lineBytes;
  }

  const L = ['# 当前事实（自动生成，勿手改）', ''];
  L.push(`生成: ${nowIso()}`);
  L.push(`全库: hot ${byTier.hot.length} · warm ${byTier.warm.length} · cold ${byTier.cold.length} · 合计 ${facts.length} 条`);
  if (overflow.length || demotedLong) {
    L.push(`> ⚠ ${overflow.length} 条 hot 因超出上限未渲染${demotedLong ? `，${demotedLong} 条 hot 因 value > ${maxInline} 字符被排除` : ''}。`);
    L.push(`> 用 \`node ~/kb/kb.mjs search <关键词>\` 召回全文。`);
  }
  if (corruptFacts.length) {
    L.push(`> ⚠ ${corruptFacts.length} 条脏事实（value=undefined 或 predicate 过长）已排除出热卡。`);
    L.push(`> 跑 \`node ~/kb/kb.mjs repair --apply\` 无损迁移到 notes/archive-mnemon/。`);
  }
  L.push('');
  L.push('| subject | predicate | 值 | 自 | 置信 | 来源 |', '| :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const f of picked) L.push(`| \`${f.subject}\` | ${f.predicate} | \`${f.value}\` | ${String(f.since).slice(0, 10)} | ${f.confidence} | ${f.source || '-'} |`);
  L.push('', '> 完整时间线：`node ~/kb/kb.mjs history <subject>` · 冷库检索：`node ~/kb/kb.mjs search <关键词>`');

  // 插入精确的规模行（在全部行拼好之后才知道真实体量）
  const bodyText = L.join('\n');
  const bodyTok = estTokens(bodyText);
  L[2] = `生成: ${nowIso()} · 热卡 ${picked.length} 条 / ${used} 字符 · 全文 ${bodyTok} tok`;

  const inject = L.join('\n');
  fs.writeFileSync(path.join(KB, 'INJECT.md'), inject);

  fs.writeFileSync(path.join(DIRS.index, 'overflow.json'), JSON.stringify({
    generatedAt: nowIso(), maxFacts, maxInline, maxChars,
    rendered: picked.map((f) => `${f.subject}.${f.predicate}`),
    overflow: overflow.map((f) => ({ id: `${f.subject}.${f.predicate}`, chars: f.chars, importance: f.importance })),
    demotedLong,
  }, null, 2));
  if (corruptFacts.length) {
    fs.writeFileSync(path.join(DIRS.index, 'corrupt.json'), JSON.stringify({
      generatedAt: nowIso(),
      count: corruptFacts.length,
      items: corruptFacts.map((f) => ({ subject: f.subject, value: String(f.value).slice(0, 20), predicateLen: String(f.predicate).length, file: f.file })),
    }, null, 2));
  }

  const bytes = Buffer.byteLength(inject);
  const tok = estTokens(inject);
  console.log(`✓ 渲染: 热卡 ${picked.length} 条 → INJECT.md（${bytes} 字节 / ${inject.length} 字符 ≈ ${tok} tok）`);
  if (overflow.length) console.log(`  ⚠ ${overflow.length} 条 hot 未渲染（超上限），见 index/overflow.json`);
  if (demotedLong) console.log(`  ⚠ ${demotedLong} 条 hot 因 value > ${maxInline} 字符被排除`);
  if (corruptFacts.length) console.log(`  ⚠ ${corruptFacts.length} 条脏事实已排除（见 index/corrupt.json），跑 kb.mjs repair --apply 无损迁移`);
  return { picked: picked.length, bytes, chars: inject.length, estTokens: tok, overflow: overflow.length, demotedLong, corrupt: corruptFacts.length };
}

// ---------------------------------------------------------------- 命令：query（兼容 v1，走 current.json）
function query(q) {
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const res = [];
  const curPath = path.join(DIRS.index, 'current.json');
  if (fs.existsSync(curPath)) {
    const cur = JSON.parse(fs.readFileSync(curPath, 'utf8')).facts;
    for (const f of cur) {
      const hay = `${f.subject} ${f.predicate} ${f.value} ${(f.tags || []).join(' ')}`.toLowerCase();
      if (terms.every((t) => hay.includes(t))) res.push({ kind: 'fact', ...f });
    }
  }
  if (fs.existsSync(DIRS.notes)) {
    for (const f of fs.readdirSync(DIRS.notes).filter((x) => x.endsWith('.md'))) {
      const t = fs.readFileSync(path.join(DIRS.notes, f), 'utf8');
      if (terms.every((x) => t.toLowerCase().includes(x))) res.push({ kind: 'note', file: f, title: parseFrontmatter(t).fm.title || f });
    }
  }
  return res;
}

// ---------------------------------------------------------------- 索引：memory.sqlite (FTS5 trigram)
let _sqlite = null;
async function loadSqlite() {
  if (_sqlite) return _sqlite;
  _sqlite = await import('node:sqlite');
  return _sqlite;
}

const DB_PATH = () => path.join(DIRS.index, 'memory.sqlite');
const SCHEMA_VERSION = '1';

function ftsQuote(term) {
  // FTS5 特殊字符（. - / : 等）在 MATCH 里需整体加双引号
  return '"' + String(term).replace(/"/g, '""') + '"';
}

/** 把巨型笔记按 `## ` 标题切片：1.15MB 的 journal 如果整篇当一个文档，BM25 永远霸榜且无法定位。 */
function chunkNote(fm, body, filePath, name, kind) {
  const baseTitle = fm.title || name.replace(/\.md$/, '');
  const CHUNK_MIN = 4000;
  if (body.length <= CHUNK_MIN || !/^##\s+/m.test(body)) {
    return [{ title: baseTitle, body, path: filePath }];
  }
  const lines = body.split(/\r?\n/);
  const chunks = [];
  let cur = { head: baseTitle + ' (开头)', lines: [] };
  const flush = () => {
    const text = cur.lines.join('\n').trim();
    if (text.length >= 60) chunks.push({ title: cur.head, body: text, path: `${filePath}#${chunks.length}` });
  };
  for (const line of lines) {
    const m = line.match(/^##\s+(.+)$/);
    if (m) {
      flush();
      cur = { head: `${baseTitle} › ${m[1].trim().slice(0, 60)}`, lines: [line] };
    } else cur.lines.push(line);
  }
  flush();
  return chunks.length ? chunks : [{ title: baseTitle, body, path: filePath }];
}

/** 采集全部可索引文档：facts + notes + 归档 mnemon 文档 */
function collectDocs() {
  const docs = [];
  for (const f of allFactFiles()) {
    const a = activeClaim(f.timeline);
    if (!a) continue;
    const body = [
      String(a.value),
      ...f.timeline.slice(0, -1).map((r) => `[历史 ${r.valid_from}→${r.valid_until || '现在'}] ${r.value}`),
    ].join('\n');
    docs.push({
      kind: 'fact',
      subject: f.fm.subject || '',
      predicate: f.fm.predicate || 'value',
      title: `${f.fm.subject}.${f.fm.predicate || 'value'}`,
      body,
      tier: resolveTier(f.fm, a.value),
      importance: Number(f.fm.importance ?? 0),
      chars: body.length,
      validFrom: a.valid_from,
      validUntil: null,
      confidence: a.confidence || 'high',
      source: a.source || '',
      tags: Array.isArray(f.fm.tags) ? f.fm.tags.join(',') : String(f.fm.tags || ''),
      path: f.file,
      updatedAt: a.valid_from,
    });
  }
  const noteDirs = [[DIRS.notes, 'note'], [path.join(DIRS.notes, 'archive-mnemon'), 'mnemon-doc'], [path.join(DIRS.notes, 'auto-captured'), 'magpie-memory']];
  for (const [dir, kind] of noteDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      const p = path.join(dir, name);
      const { fm, body } = parseFrontmatter(fs.readFileSync(p, 'utf8'));
      const chunks = chunkNote(fm, body, p, name, kind);
      for (const c of chunks) {
        docs.push({
          kind,
          subject: fm.subject || '',
          predicate: '',
          title: c.title,
          body: c.body,
          tier: String(fm.tier || 'cold').toLowerCase(),
          importance: Number(fm.importance ?? 0),
          chars: c.body.length,
          validFrom: fm.date || fm.createdAt || '',
          validUntil: null,
          confidence: 'high',
          source: '',
          tags: Array.isArray(fm.tags) ? fm.tags.join(',') : String(fm.tags || ''),
          path: c.path,
          updatedAt: fs.statSync(p).mtime.toISOString(),
        });
      }
    }
  }
  return docs;
}

async function indexAll(opts = {}) {
  const { DatabaseSync } = await loadSqlite();
  ensure(DIRS.index);
  const dbPath = DB_PATH();
  const existed = fs.existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS docs (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL, subject TEXT, predicate TEXT, title TEXT,
      body TEXT NOT NULL, tier TEXT, importance INTEGER DEFAULT 0,
      chars INTEGER DEFAULT 0, valid_from TEXT, valid_until TEXT,
      confidence TEXT, source TEXT, tags TEXT, path TEXT, updated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS docs_path ON docs(path);
    CREATE INDEX IF NOT EXISTS docs_tier ON docs(tier);
  `);
  const hasFts = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='docs_fts'").get();
  if (!hasFts) {
    db.exec(`CREATE VIRTUAL TABLE docs_fts USING fts5(doc_id UNINDEXED, subject, title, body, tokenize='trigram')`);
  }

  const docs = collectDocs();
  const rebuild = opts.rebuild || !hasFts;
  db.exec('BEGIN');
  try {
    if (rebuild) {
      db.exec('DELETE FROM docs');
      db.exec(`DELETE FROM docs_fts`);
    }
    const upsert = db.prepare(`
      INSERT INTO docs (kind,subject,predicate,title,body,tier,importance,chars,valid_from,valid_until,confidence,source,tags,path,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET
        kind=excluded.kind, subject=excluded.subject, predicate=excluded.predicate, title=excluded.title,
        body=excluded.body, tier=excluded.tier, importance=excluded.importance, chars=excluded.chars,
        valid_from=excluded.valid_from, valid_until=excluded.valid_until, confidence=excluded.confidence,
        source=excluded.source, tags=excluded.tags, updated_at=excluded.updated_at
    `);
    const delFts = db.prepare('DELETE FROM docs_fts WHERE doc_id = ?');
    const insFts = db.prepare('INSERT INTO docs_fts (doc_id, subject, title, body) VALUES (?,?,?,?)');
    const getId = db.prepare('SELECT id FROM docs WHERE path = ?');
    const seen = new Set();
    for (const d of docs) {
      upsert.run(d.kind, d.subject, d.predicate, d.title, d.body, d.tier, d.importance, d.chars, d.validFrom, d.validUntil, d.confidence, d.source, d.tags, d.path, d.updatedAt);
      const row = getId.get(d.path);
      const id = row.id;
      seen.add(id);
      delFts.run(id);
      insFts.run(id, d.subject, d.title, d.body);
    }
    // 清理已消失的文档
    if (!rebuild) {
      const stale = db.prepare('SELECT id, path FROM docs').all().filter((r) => !seen.has(r.id));
      for (const r of stale) { db.prepare('DELETE FROM docs WHERE id = ?').run(r.id); delFts.run(r.id); }
    }
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('schema', SCHEMA_VERSION);
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('built_at', nowIso());
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('doc_count', String(docs.length));
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    db.close();
    throw e;
  }
  const stats = db.prepare('SELECT COUNT(*) AS n, SUM(chars) AS chars FROM docs').get();
  db.close();
  const res = { ok: true, db: dbPath, docs: stats.n, chars: stats.chars || 0, sizeKB: Math.round(fs.statSync(dbPath).size / 1024), rebuilt: rebuild || !existed };
  if (!opts.silent) console.log(`✓ 索引: ${res.docs} 篇 / ${res.chars} 字符 / ${res.sizeKB} KB → ${dbPath}`);
  return res;
}

async function searchIndex(q, opts = {}) {
  const limit = Number(opts.limit ?? 5);
  const maxChars = Number(opts['max-chars'] ?? opts.maxChars ?? 2400);
  const tierFilter = String(opts.tier ?? opts['tier'] ?? 'all').toLowerCase();
  const dbPath = DB_PATH();
  if (!fs.existsSync(dbPath)) await indexAll({ silent: true });
  const { DatabaseSync } = await loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });

  const raw = String(q || '').trim();
  const terms = raw.split(/\s+/).filter(Boolean);
  let rows = [];
  try {
    if (terms.length && raw.length >= 3) {
      const match = terms.map(ftsQuote).join(' AND ');
      const tierSql = tierFilter === 'all' ? '' : ' AND d.tier = ?';
      const params = tierFilter === 'all' ? [match, limit] : [match, tierFilter, limit];
      rows = db.prepare(`
        SELECT d.*, bm25(docs_fts) * CASE d.kind WHEN 'fact' THEN 1.8 WHEN 'mnemon-doc' THEN 1.3 ELSE 1.0 END AS score
        FROM docs_fts JOIN docs d ON d.id = docs_fts.doc_id
        WHERE docs_fts MATCH ?${tierSql}
        ORDER BY score LIMIT ?
      `).all(...params);
    }
  } catch (e) {
    rows = [];
  }
  // 短查询 / FTS 失败兜底：LIKE 扫描（本机总量小，<10ms）
  if (!rows.length && terms.length) {
    const likes = terms.map(() => 'd.body LIKE ? OR d.title LIKE ? OR d.subject LIKE ?').join(' AND ');
    const tierSql = tierFilter === 'all' ? '' : ' AND d.tier = ?';
    const p = [];
    for (const t of terms) { const w = `%${t}%`; p.push(w, w, w); }
    if (tierFilter !== 'all') p.push(tierFilter);
    p.push(limit);
    try {
      rows = db.prepare(`SELECT d.*, 0 AS score FROM docs d WHERE (${likes})${tierSql} ORDER BY d.importance DESC, d.updated_at DESC LIMIT ?`).all(...p);
    } catch { rows = []; }
  }
  db.close();

  let budget = maxChars;
  const results = [];
  for (const r of rows) {
    if (budget <= 0) break;
    const full = String(r.body || '');
    const cap = Math.min(budget, 900);
    // snippet 必须居中在命中词附近，否则看不到命中上下文（且 1.15MB 的 journal 永远只展示开头）
    let snippet;
    if (full.length <= cap) snippet = full;
    else {
      const lower = full.toLowerCase();
      let hitAt = -1;
      for (const t of terms) {
        const i = lower.indexOf(String(t).toLowerCase());
        if (i >= 0 && (hitAt < 0 || i < hitAt)) hitAt = i;
      }
      if (hitAt < 0) snippet = full.slice(0, cap);
      else {
        const start = Math.max(0, hitAt - Math.floor(cap * 0.3));
        snippet = (start > 0 ? '…' : '') + full.slice(start, start + cap) + (start + cap < full.length ? '…' : '');
      }
    }
    budget -= Math.min(cap, snippet.length);
    results.push({
      kind: r.kind, subject: r.subject, predicate: r.predicate, title: r.title,
      tier: r.tier, importance: r.importance, chars: r.chars,
      since: r.valid_from, source: r.source, path: r.path,
      score: r.score === 0 ? null : Number(r.score.toFixed(3)),
      snippet,
    });
  }
  return { query: raw, count: results.length, totalMatches: rows.length, showedChars: maxChars - budget, results };
}

// ---------------------------------------------------------------- 命令：note
function writeNote(slugArg, opts = {}) {
  if (!slugArg) die('缺少 note slug');
  const s = slug(slugArg);
  const content = opts.content !== undefined ? String(opts.content) : (opts._stdin || '');
  if (!content.trim()) die('缺少 content（--content 或 --stdin）');
  ensure(DIRS.notes);
  const p = path.join(DIRS.notes, `${s}.md`);
  const fm = { title: opts.title || slugArg, date: today(), tags: opts.tags ? String(opts.tags).split(',') : [] };
  const head = ['---', ...Object.entries(fm).map(([k, v]) => `${k}: ${fmLine(v)}`), '---'];
  fs.writeFileSync(p, [...head, '', content, ''].join('\n'));
  console.log(`✓ note: ${p} (${Buffer.byteLength(content)} 字节)`);
  indexAll({ silent: true }).catch(() => {});
  return p;
}

// ---------------------------------------------------------------- 命令：import-magpie（方案 A：偏好捕获器单向沉淀）
/**
 * magpie memory 的 103 篇 notes 里，preference/rule 是 LLM 从对话里自动推断的（带 quote 溯源），
 * kb 没有这种自动捕获能力；而 kb 有 FTS5 + git + 显式身份。
 * 这里做**单向**沉淀：把 magpie 的 active preference/rule 写成 ~/kb/notes/auto-captured/ 的 Markdown，
 * 进 FTS5 让 DSH 也能搜到；不改 magpie 那边、不双写事实。
 *
 * 幂等：靠 frontmatter 里的 magpie_updated 判定，内容没变就不重写。
 */
function importMagpie(opts = {}) {
  const apply = !!opts.apply;
  const kinds = String(opts.kinds || 'preference,rule').split(',').map((s) => s.trim()).filter(Boolean);
  const srcDir = path.join(os.homedir(), '.config', 'magpie', 'memory');
  const dstDir = path.join(DIRS.notes, 'auto-captured');
  if (!fs.existsSync(srcDir)) return { apply, source: srcDir, scanned: 0, imported: 0, skipped: 0, note: 'magpie memory 目录不存在' };

  const files = fs.readdirSync(srcDir).filter((f) => /^m_.*\.md$/.test(f));
  const plan = [];
  let skipped = 0;
  for (const f of files) {
    const raw = fs.readFileSync(path.join(srcDir, f), 'utf8');
    const { fm, body } = parseFrontmatter(raw);
    if (String(fm.status || '') !== 'active') { skipped++; continue; }
    if (!kinds.includes(String(fm.kind || ''))) { skipped++; continue; }
    const id = f.replace(/\.md$/, '');
    const outPath = path.join(dstDir, `${id}.md`);
    const updated = String(fm.updated || fm.created || '');
    // 幂等：目标已存在且 magpie_updated 一致 → 跳过
    if (fs.existsSync(outPath)) {
      const cur = parseFrontmatter(fs.readFileSync(outPath, 'utf8')).fm;
      if (String(cur.magpie_updated || '') === updated) { skipped++; continue; }
    }
    plan.push({ id, kind: fm.kind, scope: fm.scope || '', updated, outPath, body: body.trim(), why: String(fm.why || '').trim() });
  }

  if (!apply) return { apply: false, source: srcDir, target: dstDir, scanned: files.length, toImport: plan.length, skipped, kinds, items: plan.slice(0, 10).map((p) => ({ id: p.id, kind: p.kind, updated: p.updated, chars: p.body.length })) };

  ensure(dstDir);
  for (const p of plan) {
    const lines = [
      '---',
      `title: ${fmLine(p.body.slice(0, 60).replace(/\s+/g, ' '))}`,
      `date: ${String(p.updated || today()).slice(0, 10)}`,
      `tags: [magpie-memory, ${p.kind}]`,
      'tier: cold',
      'source: magpie-memory',
      `magpie_id: ${p.id}`,
      `magpie_kind: ${p.kind}`,
      `magpie_scope: ${fmLine(p.scope)}`,
      `magpie_updated: ${fmLine(p.updated)}`,
      '---',
      '',
      p.body,
      '',
      ...(p.why ? [`> 捕获原因：${p.why}`] : []),
      '',
    ];
    fs.writeFileSync(p.outPath, lines.join('\n'));
  }
  // 同步清单
  const manifest = path.join(DIRS.index, 'magpie-sync.json');
  ensure(DIRS.index);
  fs.writeFileSync(manifest, JSON.stringify({ syncedAt: nowIso(), source: srcDir, target: dstDir, kinds, imported: plan.length, skipped }, null, 2));
  if (plan.length) indexAll({ silent: true }).catch(() => {});
  return { apply: true, source: srcDir, target: dstDir, scanned: files.length, imported: plan.length, skipped, kinds, manifest };
}

// ---------------------------------------------------------------- 命令：notes（列出笔记）
function listNotes() {
  const out2 = [];
  const scan = (dir, kind) => {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
      const p = path.join(dir, name);
      try {
        const st = fs.statSync(p);
        const { fm, body } = parseFrontmatter(fs.readFileSync(p, 'utf8'));
        out2.push({
          kind,
          name,
          path: p,
          title: fm.title || name.replace(/\.md$/, ''),
          date: fm.date || '',
          tags: Array.isArray(fm.tags) ? fm.tags : (fm.tags ? String(fm.tags).split(',') : []),
          bytes: st.size,
          chars: body.length,
          mtime: st.mtime.toISOString(),
          preview: body.replace(/\s+/g, ' ').trim().slice(0, 140),
        });
      } catch { /* 单个文件坏不阻断列表 */ }
    }
  };
  scan(DIRS.notes, 'note');
  scan(path.join(DIRS.notes, 'archive-mnemon'), 'mnemon-doc');
  scan(path.join(DIRS.notes, 'auto-captured'), 'magpie-memory');
  out2.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  return { count: out2.length, items: out2 };
}

// ---------------------------------------------------------------- 命令：runtime
function readRuntime() {
  const rt = path.join(os.homedir(), '.mnemon', 'runtime');
  const readIf = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
  const parseSections = (text) => (text ? text.split(/\r?\n§\r?\n/).map((s) => s.trim()).filter(Boolean) : []);
  const memory = readIf(path.join(rt, 'MEMORY.md'));
  const user = readIf(path.join(rt, 'USER.md'));
  const st = (p) => { try { const s = fs.statSync(p); return { size: s.size, mtime: s.mtime.toISOString() }; } catch { return null; } };
  return {
    dir: rt,
    memory: { path: path.join(rt, 'MEMORY.md'), ...(st(path.join(rt, 'MEMORY.md')) || {}), entries: parseSections(memory), raw: memory },
    user: { path: path.join(rt, 'USER.md'), ...(st(path.join(rt, 'USER.md')) || {}), entries: parseSections(user), raw: user },
  };
}

// ---------------------------------------------------------------- 命令：skills（半自动状态机）
const SKILL_DEFAULTS = { S: 10000, recoveryFactor: 2.0, decayDays: 90 };

function ledgerPath() { return path.join(os.homedir(), '.mnemon', 'skills', 'ledger.json'); }

function readLedger() {
  const p = ledgerPath();
  if (!fs.existsSync(p)) return { version: 1, suggestions: [], drafts: [], reviews: [], versions: [], trajectories: [], installs: [] };
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { die('ledger.json 解析失败: ' + e.message); }
}

function writeLedger(led) {
  const p = ledgerPath();
  ensure(path.dirname(p));
  const tmp = p + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(led, null, 2));
  JSON.parse(fs.readFileSync(tmp, 'utf8')); // 写前校验
  if (fs.existsSync(p)) {
    try { fs.copyFileSync(p, p + '.bak-' + Date.now()); } catch { /* 备份失败不阻断 */ }
  }
  fs.renameSync(tmp, p);
}

/** 门槛 = ceil(adoptionCostTok * recoveryFactor / S) */
function callThreshold(costTok) {
  const c = Number(costTok) || 0;
  if (c <= 0) return 1; // 手动建议免费 → 被调用 1 次即转正
  return Math.max(1, Math.ceil((c * SKILL_DEFAULTS.recoveryFactor) / SKILL_DEFAULTS.S));
}

/** 按召回计数 + 窗口计算建议的新状态 */
function evaluateSuggestion(s, nowMs = Date.now()) {
  const status = s.status || 'pending';
  if (status !== 'adopted' && status !== 'recovering') return status;
  const threshold = s.adoptionCallThreshold ?? callThreshold(s.adoptionCostTok);
  const calls = Number(s.adoptionCallCount ?? 0);
  const decayDays = Number(s.adoptionCallDecayDays ?? SKILL_DEFAULTS.decayDays);
  const adoptedAt = s.adoptedAt ? Date.parse(s.adoptedAt) : nowMs;
  const deadline = adoptedAt + decayDays * 86400000;
  if (calls >= threshold) return 'positive';
  if (nowMs > deadline) return 'expired';
  return 'recovering';
}

function skillsReport() {
  const led = readLedger();
  const nowMs = Date.now();
  const items = (led.suggestions || []).map((s) => {
    const threshold = s.adoptionCallThreshold ?? callThreshold(s.adoptionCostTok);
    const calls = Number(s.adoptionCallCount ?? 0);
    const computed = evaluateSuggestion(s, nowMs);
    const adoptedAt = s.adoptedAt ? Date.parse(s.adoptedAt) : null;
    const decayDays = Number(s.adoptionCallDecayDays ?? SKILL_DEFAULTS.decayDays);
    return {
      id: s.id,
      skill: s.skillName || s.skill || s.targetSkill || '(未命名)',
      status: s.status || 'pending',
      effectiveStatus: computed,
      confidence: s.confidence ?? null,
      kind: s.kind ?? null,
      createdAt: s.createdAt ?? null,
      updatedAt: s.updatedAt ?? null,
      adoptedAt: s.adoptedAt ?? null,
      adoptionCostTok: Number(s.adoptionCostTok ?? 0),
      adoptionCallCount: calls,
      adoptionCallThreshold: threshold,
      progressPct: threshold > 0 ? Math.min(100, Math.round((calls / threshold) * 100)) : 0,
      adoptionCallDecayDays: decayDays,
      deadlineAt: adoptedAt ? new Date(adoptedAt + decayDays * 86400000).toISOString() : null,
      reviewVerdict: s.reviewVerdict ?? null,
      note: s.note ?? null,
    };
  });
  const byStatus = {};
  const byEffective = {};
  for (const it of items) {
    byStatus[it.status] = (byStatus[it.status] || 0) + 1;
    byEffective[it.effectiveStatus] = (byEffective[it.effectiveStatus] || 0) + 1;
  }
  return {
    ledgerPath: ledgerPath(),
    exists: fs.existsSync(ledgerPath()),
    total: items.length,
    byStatus, byEffective,
    params: { ...SKILL_DEFAULTS },
    items,
  };
}

function skillAction(action, id, opts = {}) {
  if (!action || !id) die('用法: kb.mjs skill <adopt|dismiss|revive|archive|extend|promote> <id>');
  const led = readLedger();
  const s = (led.suggestions || []).find((x) => x.id === id);
  if (!s) die('找不到建议 id=' + id);
  const now = nowIso();
  switch (action) {
    case 'adopt': {
      const cost = Number(opts.cost ?? s.reviewCostTok ?? 0);
      s.status = 'adopted';
      s.adoptedAt = now;
      s.adoptionCostTok = cost;
      s.adoptionCallThreshold = callThreshold(cost);
      s.adoptionCallCount = Number(s.adoptionCallCount ?? 0);
      s.adoptionCallDecayDays = Number(opts.days ?? SKILL_DEFAULTS.decayDays);
      s.reviewVerdict = null;
      console.log(`✓ adopted: ${s.skillName || id} · 成本 ${cost} tok · 门槛 ${s.adoptionCallThreshold} 次召回 · 窗口 ${s.adoptionCallDecayDays}d`);
      break;
    }
    case 'dismiss':
      s.status = 'archived';
      s.reviewVerdict = 'dismissed';
      s.note = opts.note || s.note || null;
      console.log(`✓ dismissed → archived: ${s.skillName || id}`);
      break;
    case 'revive':
      s.status = 'pending';
      s.reviewVerdict = null;
      console.log(`✓ revived → pending: ${s.skillName || id}`);
      break;
    case 'archive':
      s.status = 'archived';
      s.reviewVerdict = 'archived';
      console.log(`✓ archived: ${s.skillName || id}`);
      break;
    case 'extend': {
      const days = Number(opts.days ?? SKILL_DEFAULTS.decayDays);
      s.adoptionCallDecayDays = Number(s.adoptionCallDecayDays ?? SKILL_DEFAULTS.decayDays) + days;
      s.status = 'adopted';
      s.reviewVerdict = null;
      console.log(`✓ 窗口延长 +${days}d → 共 ${s.adoptionCallDecayDays}d: ${s.skillName || id}`);
      break;
    }
    case 'promote':
      s.status = 'positive';
      s.reviewVerdict = 'positive';
      s.promotedAt = now;
      console.log(`✓ 手动转正 → positive: ${s.skillName || id}`);
      break;
    default:
      die('未知 action: ' + action);
  }
  s.updatedAt = now;
  writeLedger(led);
  return s;
}

function suggestSkill(skillName, problem, opts = {}) {
  if (!skillName) die('用法: kb.mjs suggest <skill> <problem>');
  const led = readLedger();
  const id = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const item = {
    id,
    skillName: String(skillName),
    kind: 'manual',
    status: 'pending',
    confidence: Number(opts.conf ?? 0.6),
    problem: problem ? String(problem) : '',
    fromSession: opts['from-session'] || null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    adoptionCostTok: 0,
    adoptionCallCount: 0,
    adoptionCallThreshold: 1,
    adoptionCallDecayDays: SKILL_DEFAULTS.decayDays,
    note: '手动建议（零 LLM 成本）',
  };
  led.suggestions = led.suggestions || [];
  led.suggestions.push(item);
  writeLedger(led);
  console.log(`✓ 新建手动建议: ${id} · skill=${skillName} · 门槛 1 次调用即转正`);
  return item;
}

function skillsAudit(opts = {}) {
  const led = readLedger();
  const apply = !!opts.apply;
  const nowMs = Date.now();
  const changes = [];
  for (const s of led.suggestions || []) {
    const before = s.status || 'pending';
    const after = evaluateSuggestion(s, nowMs);
    if (after !== before) {
      changes.push({ id: s.id, skill: s.skillName || s.skill || '(未命名)', from: before, to: after, calls: Number(s.adoptionCallCount ?? 0), threshold: s.adoptionCallThreshold ?? callThreshold(s.adoptionCostTok) });
      if (apply) {
        s.status = after;
        s.reviewVerdict = after === 'positive' ? 'positive' : after === 'expired' ? 'expired' : null;
        s.updatedAt = nowIso();
      }
    }
  }
  if (apply && changes.length) writeLedger(led);
  return { apply, changeCount: changes.length, changes, params: { ...SKILL_DEFAULTS } };
}

// ---------------------------------------------------------------- 命令：stats（仪表盘聚合）
function statsReport() {
  const facts = collectActiveFacts();
  const byTier = { hot: 0, warm: 0, cold: 0 };
  let factBytes = 0;
  for (const f of facts) byTier[f.tier] = (byTier[f.tier] || 0) + 1;
  if (fs.existsSync(DIRS.facts)) for (const n of fs.readdirSync(DIRS.facts)) { try { factBytes += fs.statSync(path.join(DIRS.facts, n)).size; } catch {} }

  const injectPath = path.join(KB, 'INJECT.md');
  let injectTok = 0, injectChars = 0, injectBytes = 0, injectMtime = null;
  if (fs.existsSync(injectPath)) {
    const t = fs.readFileSync(injectPath, 'utf8');
    injectChars = t.length; injectBytes = Buffer.byteLength(t); injectTok = estTokens(t);
    injectMtime = fs.statSync(injectPath).mtime.toISOString();
  }
  const dbPath = DB_PATH();
  let index = { exists: false };
  if (fs.existsSync(dbPath)) {
    index = { exists: true, sizeKB: Math.round(fs.statSync(dbPath).size / 1024), mtime: fs.statSync(dbPath).mtime.toISOString() };
  }

  const notesDir = DIRS.notes;
  let noteCount = 0, noteBytes = 0;
  if (fs.existsSync(notesDir)) {
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { if (e.name !== 'archive-mnemon') walk(p); }
        else if (e.name.endsWith('.md')) { noteCount++; try { noteBytes += fs.statSync(p).size; } catch {} }
      }
    };
    walk(notesDir);
    const arch = path.join(notesDir, 'archive-mnemon');
    if (fs.existsSync(arch)) for (const n of fs.readdirSync(arch).filter((x) => x.endsWith('.md'))) { noteCount++; try { noteBytes += fs.statSync(path.join(arch, n)).size; } catch {} }
  }

  const rt = readRuntime();
  const skills = skillsReport();
  const overflowPath = path.join(DIRS.index, 'overflow.json');
  let overflow = null;
  if (fs.existsSync(overflowPath)) { try { const o = JSON.parse(fs.readFileSync(overflowPath, 'utf8')); overflow = { count: o.overflow?.length ?? 0, demotedLong: o.demotedLong ?? 0, maxFacts: o.maxFacts, rendered: o.rendered?.length ?? 0 }; } catch {} }

  return {
    kbDir: KB,
    gate: { ...GATE },
    facts: { total: facts.length, byTier, bytes: factBytes },
    inject: { path: injectPath, exists: fs.existsSync(injectPath), chars: injectChars, bytes: injectBytes, estTokens: injectTok, mtime: injectMtime, overflow },
    notes: { count: noteCount, bytes: noteBytes },
    index,
    runtime: { memoryEntries: rt.memory.entries?.length ?? 0, userEntries: rt.user.entries?.length ?? 0, mtime: rt.memory.mtime ?? null },
    skills: { total: skills.total, byStatus: skills.byStatus, byEffective: skills.byEffective, params: skills.params },
    generatedAt: nowIso(),
  };
}

// ---------------------------------------------------------------- CLI
const [cmd, ...args] = process.argv.slice(2);
const flags = {}; const pos = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) {
    const v = args[i + 1];
    if (v !== undefined && !v.startsWith('--')) { flags[args[i].slice(2)] = v; i++; }
    else flags[args[i].slice(2)] = true;
  } else pos.push(args[i]);
}
const asJson = !!flags.json;
// --json 模式下：人类可读的 console.log 一律改道 stderr，保证 stdout 是纯 JSON（out() 直接写 stdout）
if (asJson) {
  console.log = (...a) => { process.stderr.write(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n'); };
}

try {
  switch (cmd) {
    case 'init': init(); break;
    case 'set': setFact(pos[0], pos[1], pos[2], flags); break;
    case 'get': out(getFact(pos[0], pos[1]), asJson); break;
    case 'history': history(pos[0]); break;
    case 'render': {
      const r = render(flags);
      if (asJson) out(r, true);
      break;
    }
    case 'repair': {
      const r = repair(flags);
      if (asJson) out(r, true);
      else if (r.apply) console.log(`✓ repair: 迁移 ${r.moved} 条脏事实 → notes/archive-mnemon/`);
      else console.log(`repair 预演（未改盘）: ${r.count} 条脏事实待迁移\n` + r.plan.map((p) => `  - ${p.subject} (predicate ${p.predicateLen} 字符)`).join('\n') + '\n  加 --apply 执行');
      break;
    }
    case 'link': out(autoLink(), asJson); break;
    case 'query': out(query(pos.join(' ')), asJson); break;
    case 'index': {
      const r = await indexAll({ rebuild: !!flags.rebuild, silent: asJson });
      if (asJson) out(r, true);
      break;
    }
    case 'search': {
      const q = pos.join(' ');
      if (!q) die('用法: kb.mjs search <text> [--limit 5] [--tier all|hot|warm|cold]');
      const r = await searchIndex(q, flags);
      if (asJson) { out(r, true); break; }
      if (!r.results.length) { console.log(`无结果: ${q}`); break; }
      console.log(`${q}  →  ${r.count}/${r.totalMatches} 条  (${r.showedChars} 字)\n`);
      for (const x of r.results) {
        console.log(`[${x.tier}] ${x.title}   ${x.since ? x.since.slice(0, 10) : ''}  ${x.chars}字`);
        console.log(`  ${x.snippet.split('\n')[0].slice(0, 180)}`);
        console.log(`  → ${x.path}`);
        console.log('');
      }
      break;
    }
    case 'note': {
      if (flags.stdin) flags._stdin = fs.readFileSync(0, 'utf8');
      writeNote(pos[0], flags);
      break;
    }
    case 'runtime': out(readRuntime(), asJson); break;
    case 'notes': out(listNotes(), asJson); break;
    case 'import-magpie': out(importMagpie(flags), asJson); break;
    case 'skills': out(skillsReport(), asJson); break;
    case 'skill': out(skillAction(pos[0], pos[1], flags), asJson); break;
    case 'suggest': out(suggestSkill(pos[0], pos.slice(1).join(' '), flags), asJson); break;
    case 'skills-audit': out(skillsAudit(flags), asJson); break;
    case 'stats': out(statsReport(), asJson); break;
    default:
      console.log(`kb.mjs v2 — 本地知识库 + FTS5 冷索引

基础:   init | set <s> <p> <v> [--tier hot|warm|cold] [--source ..] [--conf ..] [--tags a,b]
        get <s> [p] | history <s> | query <text> | link | render [--max-facts N] [--max-inline N]
检索:   index [--rebuild] | search <text> [--limit N] [--tier all|hot|warm|cold] [--max-chars N]
修复:   repair [--apply]   （脏事实无损迁移到 notes/archive-mnemon/）
笔记:   note <slug> [--title T] [--tags a,b] [--content C | --stdin] | notes
同步:   import-magpie [--apply] [--kinds preference,rule]
记忆:   runtime | stats
技能:   skills | skill <adopt|dismiss|revive|archive|extend|promote> <id> [--cost N] [--days N]
        suggest <skill> <problem> | skills-audit [--apply]

所有命令加 --json 输出结构化结果（供 dsh-memory-ui 消费）`);
  }
} catch (e) {
  die(e?.stack || String(e));
}
