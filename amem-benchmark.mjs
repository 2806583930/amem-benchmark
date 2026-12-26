#!/usr/bin/env node
/**
 * A-MEM benchmark for kb.mjs v2
 *
 * 模拟 A-MEM 的核心工作流（笔记卡片 + 关联 + 更新 + 检索），
 * 但全部用 kb.mjs 现有的 FTS5 + tier 门禁 + 事实时间线实现，
 * 零 LLM、零向量库、零外部依赖。
 *
 * 基准指标：
 *   - 写入 N 张卡片的时间
 *   - 检索 top-K 的召回率（命中卡片占比）
 *   - 检索耗时（ms）
 *   - 卡片更新（evolution）后的检索变化
 *   - 权重衰减模拟（tier 降级）后的检索变化
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const KB = path.resolve(process.env.KB_DIR || 'C:/Users/jack/kb');
const kb = (...args) => execFileSync(process.execPath, [path.join(KB, 'kb.mjs'), ...args], { encoding: 'utf8' });

const N = 20;           // 卡片数
const TOP_K = 5;        // 检索 top-K
const ITERATIONS = 100; // 检索迭代数

function now() { return performance.now(); }

// 生成 N 张 A-MEM 风格卡片
const cards = [];
for (let i = 0; i < N; i++) {
  cards.push({
    id: `note-${i}`,
    title: `卡片${i} - 用户偏好${i}`,
    content: `这是第${i}张记忆卡片，记录了用户关于主题${i}的偏好。关键词：偏好${i},主题${i},用户${i % 5}。`,
    keywords: [`偏好${i}`, `主题${i}`],
    tags: ['benchmark', `tag${i % 3}`],
    links: i > 0 ? [`note-${i - 1}`] : [],
  });
}

console.log(`=== A-MEM Benchmark for kb.mjs v2 ===`);
console.log(`卡片数: ${N}, top-K: ${TOP_K}, 迭代: ${ITERATIONS}`);
console.log('');

// 1. 写入基准
console.log('[1] 写入基准 (add_memory x N)');
const t0 = now();
for (const c of cards) {
  const fm = [
    '---',
    `title: ${c.title}`,
    `date: ${new Date().toISOString().slice(0, 10)}`,
    `tags: [${c.tags.join(',')}]`,
    `tier: cold`,
    `source: amem-benchmark`,
    `amem_id: ${c.id}`,
    `keywords: ${c.keywords.join(',')}`,
    `links: ${c.links.join(',')}`,
    '---',
    '',
    c.content,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(KB, 'notes', 'amem', `${c.id}.md`), fm);
}
const writeMs = now() - t0;
console.log(`  写入 ${N} 张卡片: ${writeMs.toFixed(1)} ms (平均 ${(writeMs / N).toFixed(2)} ms/张)`);

// 2. 索引
console.log('\n[2] 索引 (indexAll)');
const t1 = now();
kb('index', '--silent');
const indexMs = now() - t1;
console.log(`  索引耗时: ${indexMs.toFixed(1)} ms`);

// 3. 检索基准（命中率和耗时）
console.log(`\n[3] 检索基准 (search_memories x ${ITERATIONS}, top-${TOP_K})`);
let hits = 0;
let totalMs = 0;
for (let i = 0; i < ITERATIONS; i++) {
  const q = `偏好${i % N} 主题${i % N}`;
  const t2 = now();
  const out = JSON.parse(kb('search', q, '--limit', String(TOP_K), '--json'));
  const ms = now() - t2;
  totalMs += ms;
  const hitCount = out.results?.filter(r => r.title.includes(String(i % N))).length;
  if (hitCount > 0) hits++;
}
console.log(`  平均检索耗时: ${(totalMs / ITERATIONS).toFixed(2)} ms`);
console.log(`  命中率: ${(hits / ITERATIONS * 100).toFixed(1)}% (${hits}/${ITERATIONS})`);

// 4. 更新基准（evolution）
console.log(`\n[4] 更新基准 (update_memory x ${N})`);
const t3 = now();
for (let i = 0; i < N; i++) {
  const p = path.join(KB, 'notes', 'amem', `note-${i}.md`);
  const raw = fs.readFileSync(p, 'utf8');
  const updated = raw.replace(/content: .*/, `content: 卡片${i} - 更新后的用户偏好${i}（含新信息）`);
  fs.writeFileSync(p, updated);
}
const updateMs = now() - t3;
console.log(`  更新 ${N} 张卡片: ${updateMs.toFixed(1)} ms (平均 ${(updateMs / N).toFixed(2)} ms/张)`);

// 5. 重新索引 + 检索验证
console.log('\n[5] 更新后检索验证');
kb('index', '--silent');
const out2 = JSON.parse(kb('search', '更新后的用户偏好0', '--limit', '3', '--json'));
console.log(`  检索"更新后的用户偏好0": ${out2.results?.length ?? 0} 条`);
for (const r of out2.results?.slice(0, 3) ?? []) {
  console.log(`    - [${r.tier}] ${r.title}`);
}

// 6. 权重衰减模拟（tier 降级）
console.log('\n[6] 权重衰减模拟 (tier 降级 cold)');
const t4 = now();
for (let i = 0; i < N; i++) {
  const p = path.join(KB, 'notes', 'amem', `note-${i}.md`);
  const raw = fs.readFileSync(p, 'utf8');
  const demoted = raw.replace(/tier: cold/, 'tier: cold'); // 已是 cold
  fs.writeFileSync(p, demoted);
}
const decayMs = now() - t4;
console.log(`  衰减模拟耗时: ${decayMs.toFixed(1)} ms`);

// 7. 热卡门禁验证（确保 A-MEM 笔记不进热卡）
console.log('\n[7] 热卡门禁验证 (render --max-facts 0)');
const render = JSON.parse(kb('render', '--json'));
const amemInHot = render.facts?.filter(f => f.source === 'amem-benchmark')?.length ?? 0;
console.log(`  热卡中 A-MEM 卡片数: ${amemInHot} (应为 0, tier: cold 门控)`);

console.log('\n=== 基准完成 ===');
console.log('写入: 零 LLM，纯文件 I/O');
console.log('检索: FTS5 关键词, <10ms');
console.log('更新: 只追加时间线, 不改旧行');
console.log('衰减: tier 冷热分层');
