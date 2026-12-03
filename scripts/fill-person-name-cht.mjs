#!/usr/bin/env node
/**
 * 一次性数据脚本：补齐 `card_persons` 的姓名繁体面（`family_name_cht` / `given_name_cht`）
 * ============================================================================
 * 背景（2026-12-03 实测 579 行）：
 *   · `family_name_cht` 缺失 1 行；`given_name_cht` 缺失 1 行（同一行：100000579 潘磊）；
 *   · 其余行的 `_cht` 已经是繁体**原字**（plain 本身就是繁体），但仓内 `toTrad` 是
 *     **字符级** S2T 映射，对「咸 / 岩 / 台 / 里 / 游 / 余 / 䦆 / 准 / 啓」这类人名、
 *     姓氏用字会误判 ⇒ **绝不做全量字符级繁化**（转了会错）。
 *
 * 因此本脚本只做两件事：
 *   ① **唯一自动写入范围**：`family_name_cht` / `given_name_cht` 为空或缺失的行 ——
 *      写 `_cht = plain`（原字即繁体的口径；写前仍过一遍 `toTrad` 并打印前后值）。
 *      走 card-api 的 `updatePersonFields`（白名单、非空值），写后逐键回读断言；幂等。
 *   ② **只报告不写**：`_cht` 存在但与 `toTrad(plain)` 不同、或与 `plain` 不同的行，
 *      逐条落 `scripts/out/name-cht-review.json`（人号 / 姓名 / 字面 / toTrad / 建议）。
 *
 * 用法：
 *   node scripts/fill-person-name-cht.mjs            # 默认 dry-run：只读 + 出评审清单
 *   node scripts/fill-person-name-cht.mjs --apply    # 只写「_cht 缺失」的行
 *
 * 选项：`--api-url <url>` / `--key-file <path>` / `--out-dir <dir>`
 * 密钥只从 `~/.config/card/api.env` 的 `CARD_API_KEY` 读取（命令行不接受密钥），
 * 缺凭据/缺配置一律非零退出，绝不静默跳过。
 *
 * 红线：不直连 DB、不改 `variants.js`、不动 `card_persons` 的其它行与其它字段。
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { toTrad } = require(path.join(REPO_ROOT, 'api', 'lib', 'variants.js'));

const DEFAULT_API_URL =
  'https://liwu-cny1313-d1gb2fukyb7cb19bb-1463728495.ap-shanghai.app.tcloudbase.com/card-api';
const DEFAULT_KEY_FILE = path.join(homedir(), '.config', 'card', 'api.env');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'scripts', 'out');
const TIMEOUT_MS = 60_000;
const WRITE_SOURCE = 'fill-name-cht';
/** 本脚本允许触碰的字段（逐字固定，别的一律不写）。 */
const CHT_FIELDS = ['family_name_cht', 'given_name_cht'];
/** 参与「其它行/其它字段没被动过」指纹的字段：整行去掉这些易变/目标字段。 */
const VOLATILE_KEYS = new Set(['family_name_cht', 'given_name_cht', 'version', 'updated_at', 'updated_by']);
/** 已知「字符级 toTrad 不宜用于人名」的映射（只用于给出评审建议，不改变任何写入）。 */
const RISKY_MAP = {
  咸: '鹹', 岩: '巖', 台: '臺', 里: '裡', 游: '遊', 余: '餘',
  䦆: '钁', 准: '準', 啓: '啟', 黄: '黃',
};

function parseArgs(argv) {
  const out = {
    apply: false,
    apiUrl: process.env.CARD_API_URL || DEFAULT_API_URL,
    keyFile: DEFAULT_KEY_FILE,
    outDir: DEFAULT_OUT_DIR,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--dry-run') out.apply = false;
    else if (a === '--api-url') out.apiUrl = argv[++i];
    else if (a === '--key-file') out.keyFile = argv[++i];
    else if (a === '--out-dir') out.outDir = argv[++i];
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`未知参数：${a}`);
  }
  return out;
}

function usage() {
  return [
    'usage: node scripts/fill-person-name-cht.mjs [--apply] [--api-url <url>] [--key-file <path>] [--out-dir <dir>]',
    '',
    '  默认 dry-run（只读、出评审清单）；--apply 只写 family_name_cht / given_name_cht 为空的行走。',
    `  密钥取自 ${DEFAULT_KEY_FILE} 的 CARD_API_KEY（命令行不接受密钥）。`,
  ].join('\n');
}

async function loadKey(keyFile) {
  let text;
  try {
    text = await readFile(keyFile, 'utf8');
  } catch (err) {
    throw new Error(`读取密钥文件失败（${keyFile}）：${err.code || err.message}（缺凭据 ⇒ 不执行）`);
  }
  const line = text.split('\n').find((l) => /^\s*(export\s+)?CARD_API_KEY\s*=/.test(l));
  if (!line) throw new Error(`密钥文件里没有 CARD_API_KEY（${keyFile}）`);
  const value = line.replace(/^\s*(export\s+)?CARD_API_KEY\s*=\s*/, '').trim().replace(/^["']|["']$/g, '');
  if (!value) throw new Error('CARD_API_KEY 为空（缺凭据 ⇒ 不执行）');
  return value;
}

async function callApi(apiUrl, key, op, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, key, payload: payload || {} }),
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new Error(`调用 ${op} 失败：${err.name === 'AbortError' ? '超时' : err.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`调用 ${op} 失败：HTTP ${res.status}`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`调用 ${op} 失败：回包不是 JSON`);
  }
  if (!body || body.ok !== true) {
    throw new Error(`调用 ${op} 失败：${(body && body.code) || 'UNKNOWN'} ${(body && body.msg) || ''}`.trim());
  }
  return body;
}

function text(v) {
  return v === undefined || v === null ? '' : String(v);
}

function isBlank(v) {
  return v === undefined || v === null || text(v).trim() === '';
}

/** 单值差异描述：返回 [{plain, trad}] 中 plain !== trad 的字符对。 */
function diffChars(plain, trad) {
  const pairs = [];
  const a = Array.from(text(plain));
  const b = Array.from(text(trad));
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) pairs.push({ index: i, plain: a[i] || '', trad: b[i] || '' });
  }
  return pairs;
}

/** 评审建议（只影响清单文字，不影响写面）。 */
function suggestionOf(plain, cht, tradP) {
  if (cht === tradP) {
    const pairs = diffChars(plain, tradP).filter((p) => RISKY_MAP[p.plain] === p.trad);
    if (pairs.length > 0) {
      const why = pairs.map((p) => `${p.plain}→${p.trad}`).join('、');
      return `现值＝toTrad 结果，但其中 ${why} 属人名/正字场景的字符级误判风险，建议人工复核是否回改为原字`;
    }
    return '现值与 toTrad 结果一致；如原文即是繁体，保留现值';
  }
  if (cht === plain) {
    const pairs = diffChars(plain, tradP).filter((p) => RISKY_MAP[p.plain] === p.trad);
    if (pairs.length > 0) {
      const why = pairs.map((p) => `${p.plain}→${p.trad}`).join('、');
      return `现值＝原字；toTrad 的 ${why} 在姓氏/人名中不可替换，保留现值（不建议机械繁化）`;
    }
    return '现值＝原字；字符级 toTrad 与人名用字不一致，建议保留现值';
  }
  return '现值与 plain、toTrad 三者互不相同，建议人工复核（不自动改）';
}

/** 整表指纹：去掉目标字段与易变字段后的稳定 JSON 的 sha256。 */
function fingerprint(rows) {
  const canon = rows
    .map((row) => {
      const out = {};
      for (const k of Object.keys(row).sort()) {
        if (VOLATILE_KEYS.has(k)) continue;
        out[k] = row[k];
      }
      return { _id: row._id, doc: out };
    })
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  return crypto.createHash('sha256').update(JSON.stringify(canon), 'utf8').digest('hex');
}

function rowLabel(row) {
  return text(row.name) || `${text(row.family_name)}${text(row.given_name)}`;
}

function collect(rows) {
  const plan = [];
  const reviewRows = [];
  const totals = {
    rows: rows.length,
    family_nonempty: 0,
    given_nonempty: 0,
    family_cht_missing: 0,
    given_cht_missing: 0,
    family_empty_plain: 0,
    given_empty_plain: 0,
    family_cht_same: 0,
    given_cht_same: 0,
    family_cht_diff: 0,
    given_cht_diff: 0,
  };

  for (const row of rows) {
    const personId = text(row._id || row.person_id);
    const name = rowLabel(row);
    const plainOf = { family_name: row.family_name, given_name: row.given_name };
    const chtOf = { family_name: row.family_name_cht, given_name: row.given_name_cht };

    for (const base of ['family_name', 'given_name']) {
      const plain = text(plainOf[base]);
      const cht = chtOf[base];
      if (plain.trim() === '') {
        // 没有原字 ⇒ 无从填、不写空值；也不计入「_cht 缺失」（缺失统计只针对有原字的行）
        if (isBlank(cht)) totals[`${base === 'family_name' ? 'family' : 'given'}_empty_plain`] += 1;
        continue;
      }
      totals[`${base === 'family_name' ? 'family' : 'given'}_nonempty`] += 1;

      if (isBlank(cht)) {
        totals[`${base === 'family_name' ? 'family' : 'given'}_cht_missing`] += 1;
        const tradP = toTrad(plain);
        plan.push({
          person_id: personId,
          name,
          field: `${base}_cht`,
          plain,
          toTrad: tradP,
          value: plain, // 口径：plain 即繁体原字；不做字符级替换
        });
        continue;
      }

      const chtText = text(cht);
      const tradP = toTrad(plain);
      const sameAsPlain = chtText === plain;
      if (sameAsPlain) totals[`${base === 'family_name' ? 'family' : 'given'}_cht_same`] += 1;
      else totals[`${base === 'family_name' ? 'family' : 'given'}_cht_diff`] += 1;

      const differsFromPlain = !sameAsPlain;
      const differsFromTrad = chtText !== tradP;
      if (!differsFromPlain && !differsFromTrad) continue;

      const categories = [];
      if (differsFromPlain) categories.push('cht≠plain');
      if (differsFromTrad) categories.push('cht≠toTrad(plain)');
      reviewRows.push({
        person_id: personId,
        name,
        field: `${base}_cht`,
        plain,
        cht: chtText,
        toTrad: tradP,
        categories,
        toTradDiffersFromPlain: tradP !== plain,
        suggestion: suggestionOf(plain, chtText, tradP),
      });
    }
  }

  // 去重（同一行同一字段只会出现一次；这里防御性保留顺序去重）
  const seen = new Set();
  const review = reviewRows.filter((r) => {
    const k = `${r.person_id}|${r.field}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  return { plan, review, totals };
}

function printSummary(mode, rows, { plan, review, totals }) {
  console.log(`CARD 姓名繁体面（${mode === 'apply' ? '--apply' : 'dry-run'}）`);
  console.log(`  总行数：${totals.rows}`);
  console.log(
    `  family_name 非空 ${totals.family_nonempty} 行；_cht 缺失 ${totals.family_cht_missing} 行；` +
      `与 plain 同值 ${totals.family_cht_same} 行；与 plain 异值 ${totals.family_cht_diff} 行`
  );
  console.log(
    `  given_name  非空 ${totals.given_nonempty} 行；_cht 缺失 ${totals.given_cht_missing} 行；` +
      `与 plain 同值 ${totals.given_cht_same} 行；与 plain 异值 ${totals.given_cht_diff} 行`
  );
  console.log('');
  const planRows = new Set(plan.map((p) => p.person_id)).size;
  console.log(`待写行（唯一自动写入范围）：${planRows} 行 / ${plan.length} 个字段`);
  for (const p of plan) {
    const warn = p.toTrad !== p.plain ? `  ⚠ toTrad(plain)=${p.toTrad} ≠ plain（仍按原字写入，请复核）` : '';
    console.log(`  ${p.person_id} ${p.name}  ${p.field}: (空) → ${p.value}  [toTrad: ${p.plain} → ${p.toTrad}]${warn}`);
  }
  console.log('');
  console.log(`异值评审（只报告不写）：${review.length} 条`);
  for (const r of review) {
    console.log(
      `  ${r.person_id} ${r.name}  ${r.field}: plain=${r.plain} / cht=${r.cht} / toTrad=${r.toTrad}` +
        `  [${r.categories.join('、')}]  ${r.suggestion}`
    );
  }
  console.log('');
  console.log(`  will_write（字段数）：${mode === 'apply' ? plan.length : 0}${mode === 'apply' ? '' : '（dry-run，零写入）'}`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(usage());
    process.exit(2);
  }
  if (args.help) {
    console.log(usage());
    return;
  }

  const key = await loadKey(args.keyFile);
  const mode = args.apply ? 'apply' : 'dry-run';

  // 只读阶段：一次全量导出（exportPersons），后面所有判定都基于这一份快照。
  const exported = await callApi(args.apiUrl, key, 'exportPersons');
  const rows = Array.isArray(exported.rows) ? exported.rows : [];
  if (rows.length === 0) throw new Error('exportPersons 返回 0 行（拒绝在空表上作业）');
  const beforeFingerprint = fingerprint(rows);

  const analysis = collect(rows);
  printSummary(mode, rows, analysis);

  await mkdir(args.outDir, { recursive: true });
  const reportPath = path.join(args.outDir, 'name-cht-review.json');
  const report = {
    generated_at: new Date().toISOString(),
    mode,
    totals: analysis.totals,
    auto_fill_plan: analysis.plan.map((p) => ({
      person_id: p.person_id,
      name: p.name,
      field: p.field,
      before: '',
      value: p.value,
      toTrad: p.toTrad,
      toTrad_differs_from_plain: p.toTrad !== p.plain,
    })),
    review: { count: analysis.review.length, rows: analysis.review },
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`评审清单：${reportPath}`);

  if (!args.apply) {
    console.log('dry-run 完成：未调用任何写接口。');
    return;
  }

  // ---- 写面：只写计划内的字段（_cht 缺失行）----
  const written = [];
  for (const p of analysis.plan) {
    const personId = p.person_id;
    const res = await callApi(args.apiUrl, key, 'updatePersonFields', {
      person_id: personId,
      fields: { [p.field]: p.value },
      source: WRITE_SOURCE,
    });
    const changed = Array.isArray(res.changed) ? res.changed : [];
    if (changed.length !== 1 || changed[0] !== p.field) {
      throw new Error(`写入异常：${personId} ${p.field} changed=${JSON.stringify(changed)}（期望恰为该字段）`);
    }
    // 逐键回读断言（服务端也会回读，但这里以独立 getPerson 再核一遍）
    const got = await callApi(args.apiUrl, key, 'getPerson', { person_id: personId });
    const person = got.person || {};
    const actual = text(person[p.field]);
    if (actual !== p.value) {
      throw new Error(`回读不一致：${personId} ${p.field} 期望 ${p.value} 实际 ${actual}`);
    }
    written.push({ person_id: personId, field: p.field, value: actual, version: person.version });
    console.log(`  写入并回读通过：${personId} ${p.name} ${p.field}=${actual}`);
  }

  // ---- 全表复验：目标字段以外的内容必须一字未动 ----
  const reExported = await callApi(args.apiUrl, key, 'exportPersons');
  const afterRows = Array.isArray(reExported.rows) ? reExported.rows : [];
  const afterFingerprint = fingerprint(afterRows);
  if (afterFingerprint !== beforeFingerprint) {
    throw new Error('全表指纹变化：目标字段以外的内容被改动（拒绝收尾，请人工核查）');
  }
  if (afterRows.length !== rows.length) {
    throw new Error(`行数变化：${rows.length} → ${afterRows.length}`);
  }
  for (const w of written) {
    const row = afterRows.find((r) => text(r._id || r.person_id) === w.person_id);
    if (!row || text(row[w.field]) !== w.value) throw new Error(`复验失败：${w.person_id} ${w.field}`);
  }

  console.log('');
  console.log(`--apply 完成：写入 ${written.length} 个字段；全表指纹未变（其它行/其它字段零改动）。`);
  console.log('  下一步：重跑 dry-run 应得 will_write:0；再用 xiai getPersonCard 只读复核。');
}

main().catch((err) => {
  console.error(`失败：${err.message}`);
  process.exit(1);
});
