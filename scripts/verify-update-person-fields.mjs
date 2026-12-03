#!/usr/bin/env node
/**
 * CARD · `updatePersonFields` **显式清空通道 `clear`** 离线自检
 * ============================================================================
 * **本地、离线、零网络、零真实库**：注入**内存假 DB**（SDK 同形 `doc().get()` /
 * `doc().update()` ＋ 读写计数）直接驱动 `api/lib/ops.js::updatePersonFields` 本体。
 * 不 require `@cloudbase/node-sdk`、不发任何请求、不碰 `data/` 任何文件。
 *
 * 覆盖（逐条硬口）：
 *   ① **不传 `clear` ⇒ 空值仍被跳过（不得回归）**：`STRING_FIELDS` 空值进 `skipped`、
 *      不进 `update`、零写；且**非 STRING 字段空值照旧落库**（未传 `clear` 时行为**逐字不变**）。
 *   ② 传 `clear:['biography']` ⇒ 该键变空（`''`）；数组键 ⇒ `[]`；`STRING_FIELDS` 键 ⇒ `''`。
 *   ③ `clear` 含**非白名单键** ⇒ `INVALID_FIELD` **整单拒**且**零写**（同批的合法键也不清）。
 *   ④ **负对照**：白名单内键**未**列入 `clear` ⇒ **不被清**（其余字段一字不动）。
 *   ⑤ 多键 `clear` 单批 ⇒ **一次** `update` 同时落（不部分成功）；幂等重放 ⇒ 零写。
 *   ⑥ 形态门：`clear` 非数组 ⇒ `INVALID_ARG`；非字符串项 ⇒ `INVALID_FIELD`；
 *      不传 `clear` 时 `fields` 缺席 / 空对象 ⇒ 既有 `INVALID_ARG` 逐字保留。
 *   ⑦ **姓/名四键 ⇒ 同一份 `update` 内重算 `name`（`family_name_cht || family_name` ＋
 *      `given_name_cht || given_name`）**：只改 `family_name` ⇒ `name` 重算；只改
 *      `given_name_cht` ⇒ `name` 取 cht 值（简体 `given_name` 落选）；四键全不涉 ⇒
 *      `name` 一字不动（负对照：回包与 `update` 载荷都不得出现 `name`）；`clear:['given_name']`
 *      ⇒ `name` 只剩姓。恒为字符串（两侧皆空 ⇒ `''`，绝不 `undefined`），幂等不重复写。
 *   ⑧ **S4-C：`dynasty` / `dynasty_source` 移出键表** —— `fields:{dynasty}` 与
 *      `clear:[…,'dynasty']` 皆 `INVALID_FIELD` **整单拒**（零读零写、同单合法键不改）；
 *      `WRITABLE_FIELDS` / `MODEL_FIELDS` 不再含这两键；`getIndex` 行键面
 *      ＝ `INDEX_FIELDS` **恰 12 键**、**不含 `dynasty`**（别号面 16 键同样不含）。
 *   ⑨ **`renowned_name`（通称 / 享名，2026-12-03）** —— ① 写入成功且回读一致（且**不**触发
 *      `name` 重算）；② `clear:['renowned_name']` 可清空（置 `''`）；③ `getIndex` 行面含
 *      `renowned_name`（`INDEX_FIELDS` 恰 12 键 ＋ 2 枚 `_cht` ＝ 14 键、别号面 16 键，
 *      键序与 `INDEX_FIELDS` 逐字一致）；④ **负对照**：改 `family_name` ⇒ `name` 重算、
 *      `renowned_name` **一字不变**且**不在 `update` 载荷里**。
 *
 * 纪律：断言失败 ⇒ 退出码 1；不打印任何密钥（本套件根本不读密钥）。
 * 用法：node scripts/verify-update-person-fields.mjs
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ops = require(path.join(HERE, '..', 'api', 'lib', 'ops.js'));

/* ------------------------------------------------------------------ 断言骨架 */
let total = 0;
let passed = 0;
const failedIds = [];

function canon(value) {
  if (value === undefined) return '"__undefined__"';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canon(value[key])}`)
    .join(',')}}`;
}

function check(id, testCase, expected, actual) {
  total += 1;
  const pass = canon(expected) === canon(actual);
  if (pass) passed += 1;
  else failedIds.push(id);
  console.log(JSON.stringify({ id, case: testCase, pass, expected, actual }));
}

/* ------------------------------------------------------------------ 内存假 DB
   只提供被测件用到的面：`collection().doc().get()` / `.update()`（SDK 同形）。
   「零写」判据 ＝ `stats.updates.length`；「零读」＝ `stats.gets`。 */
const PERSON_ID = '100000531';

const SEED = {
  _id: PERSON_ID,
  person_id: PERSON_ID,
  name: '黃士陵',
  courtesy_name: '牧甫',
  dynasty: '清',
  biography: '小傳原文。',
  gender: '男',
  art_name: '', /* 种子里就已为空的白名单键 —— 供幂等（清空已空键 ⇒ 零写）用 */
  cbdb_id: 'CBDB-1',
  tags: ['印人'],
  courtesy_alt_names: ['季廣'],
  birth_year: 1849,
  version: 3,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
  updated_by: 'seed'
};

function createDb(seedRows) {
  const docs = new Map();
  const stats = { gets: 0, updates: [] };
  const reset = (rows) => {
    docs.clear();
    (rows || []).forEach((row) => docs.set(row._id, structuredClone(row)));
    stats.gets = 0;
    stats.updates.length = 0;
  };
  reset(seedRows);
  const db = {
    command: {},
    collection() {
      return {
        doc(id) {
          return {
            async get() {
              stats.gets += 1;
              const row = docs.get(id);
              return { data: row ? [structuredClone(row)] : [] };
            },
            async update(patch) {
              const row = docs.get(id);
              if (!row) throw new Error('doc not found: ' + id);
              Object.assign(row, structuredClone(patch));
              stats.updates.push(structuredClone(patch));
              return { updated: 1 };
            }
          };
        },
        /* `getIndex`（`readAll` 主路）走 `collection().orderBy().limit().get()` —— 与 SDK 同形。
           只回内存行的克隆（本套件单行种子、单页即尽 ⇒ 无游标续读）。 */
        orderBy() {
          return {
            limit() {
              return {
                async get() {
                  stats.gets += 1;
                  return { data: [...docs.values()].map((row) => structuredClone(row)) };
                }
              };
            }
          };
        }
      };
    }
  };
  return { db, stats, reset, row: () => structuredClone(docs.get(PERSON_ID)) };
}

const store = createDb([SEED]);
const fresh = (rows) => store.reset(rows === undefined ? [SEED] : rows);

/** 一次场景的干净起点：重置行 ＋ 清零读写计数。 */
const update = (payload) => ops.updatePersonFields(store.db, payload);

/* ===========================================================================
   ① 不传 `clear` ⇒ 空值仍被跳过（**不得回归**；未传 `clear` 时行为逐字不变）
   =========================================================================== */
console.log(JSON.stringify({ section: '1', title: '不传 clear：空值仍被跳过（STRING_FIELDS），非 STRING 空值照旧落库' }));

fresh();
const r1 = await update({ person_id: PERSON_ID, fields: { gender: '', cbdb_id: null }, source: 'test' });
check('N1', '不传 `clear` ＋ STRING_FIELDS 空值 ⇒ `ok`、`skipped` 逐字列出两键、`changed:[]`、**零写**、行原封', {
  ok: true,
  skipped: ['gender', 'cbdb_id'],
  changed: [],
  updates: 0,
  rowUntouched: true
}, {
  ok: r1.ok,
  skipped: r1.skipped,
  changed: r1.changed,
  updates: store.stats.updates.length,
  rowUntouched: canon(store.row()) === canon(SEED)
});

fresh();
const r2 = await update({ person_id: PERSON_ID, fields: { biography: '' }, source: 'test' });
check('N2', '不传 `clear` ＋ **非 STRING** 字段空值 ⇒ 行为**逐字不变**（照旧写入空串 —— 本条是「未传 clear 不改既有语义」的反面钉）', {
  ok: true,
  changed: ['biography'],
  biography: '',
  updates: 1
}, {
  ok: r2.ok,
  changed: r2.changed,
  biography: store.row().biography,
  updates: store.stats.updates.length
});

fresh();
const r3 = await update({ person_id: PERSON_ID, fields: { courtesy_name: '新字' }, source: 'test' });
check('N3', '不传 `clear` ＋ 正常值 ⇒ 单键写入、`version` +1、`updated_by` 落 `source`', {
  ok: true,
  changed: ['courtesy_name'],
  version: 4,
  updated_by: 'test'
}, {
  ok: r3.ok,
  changed: r3.changed,
  version: store.row().version,
  updated_by: store.row().updated_by
});

fresh();
const r4 = await update({ person_id: PERSON_ID, source: 'test' });
check('N4', '不传 `clear` ＋ `fields` 缺席 ⇒ 既有 `INVALID_ARG` 逐字保留（回归钉）', { ok: false, code: 'INVALID_ARG' }, { ok: r4.ok, code: r4.code });

fresh();
const r5 = await update({ person_id: PERSON_ID, fields: {}, source: 'test' });
check('N5', '不传 `clear` ＋ `fields: {}` ⇒ 既有 `INVALID_ARG`「fields 不能为空」逐字保留（回归钉）', { ok: false, code: 'INVALID_ARG' }, { ok: r5.ok, code: r5.code });

/* ===========================================================================
   ② `clear` ⇒ 该键变空（标量 `''` / 数组 `[]`）
   =========================================================================== */
console.log(JSON.stringify({ section: '2', title: 'clear：白名单键被置空（标量 ＝ \'\'、数组 ＝ []）' }));

fresh();
const c1 = await update({ person_id: PERSON_ID, clear: ['biography'], source: 'test' });
check('C1', "`clear:['biography']` ⇒ 该键变空 `''`、`changed` 含它、`version` +1、**恰一次** `update`", {
  ok: true,
  changed: ['biography'],
  biography: '',
  version: 4,
  updates: 1
}, {
  ok: c1.ok,
  changed: c1.changed,
  biography: store.row().biography,
  version: store.row().version,
  updates: store.stats.updates.length
});

fresh();
const c2 = await update({ person_id: PERSON_ID, clear: ['tags', 'courtesy_alt_names'], source: 'test' });
check('C2', '数组型白名单键 ⇒ 置 `[]`（不是 `\'\'`、不是缺键）', {
  tags: [],
  courtesy_alt_names: [],
  updates: 1
}, {
  tags: store.row().tags,
  courtesy_alt_names: store.row().courtesy_alt_names,
  updates: store.stats.updates.length
});

fresh();
const c3 = await update({ person_id: PERSON_ID, clear: ['gender', 'cbdb_id'], source: 'test' });
check('C3', '`STRING_FIELDS` 键走 `clear` ⇒ 置空串（这半边正是「空值被跳过」过不去的那半）', {
  gender: '',
  cbdb_id: '',
  changed: ['gender', 'cbdb_id'],
  updates: 1
}, {
  gender: store.row().gender,
  cbdb_id: store.row().cbdb_id,
  changed: c3.changed,
  updates: store.stats.updates.length
});

fresh();
const c4 = await update({ person_id: PERSON_ID, clear: ['biography'], source: 'test' });
check('C4', '回读核验通过 ⇒ 回包 `ok:true` 且 `version` 取自回读行（`after.version`）', { ok: true, version: 4 }, { ok: c4.ok, version: c4.version });

fresh();
const c5 = await update({ person_id: PERSON_ID, clear: ['art_name'], source: 'test' });
check('C5', '**幂等**：该键本就是空值 ⇒ `changed:[]`、**零写**（无实质变更不落库）', {
  ok: true,
  changed: [],
  updates: 0
}, { ok: c5.ok, changed: c5.changed, updates: store.stats.updates.length });

/* ===========================================================================
   ③ `clear` 含非白名单键 ⇒ 整单拒且零写（同批合法键也不清 —— 不部分成功）
   =========================================================================== */
console.log(JSON.stringify({ section: '3', title: 'clear 越界：整单拒、零写、零部分成功' }));

fresh();
const x1 = await update({ person_id: PERSON_ID, clear: ['biography', 'created_at'], source: 'test' });
check('X1', "clear 含非白名单键 `created_at` ⇒ `INVALID_FIELD` **整单拒**、**零写**、`biography` 原封（同批合法键不被清）", {
  ok: false,
  code: 'INVALID_FIELD',
  updates: 0,
  biography: SEED.biography,
  rowUntouched: true
}, {
  ok: x1.ok,
  code: x1.code,
  updates: store.stats.updates.length,
  biography: store.row().biography,
  rowUntouched: canon(store.row()) === canon(SEED)
});

fresh();
const x2 = await update({ person_id: PERSON_ID, clear: ['version'], source: 'test' });
check('X2', 'clear 只含非白名单键 `version` ⇒ `INVALID_FIELD`、零写', { ok: false, code: 'INVALID_FIELD', updates: 0 }, {
  ok: x2.ok,
  code: x2.code,
  updates: store.stats.updates.length
});

fresh();
const x3 = await update({ person_id: PERSON_ID, clear: ['biography', 'not_a_field'], source: 'test' });
check('X3', 'clear 含未知键 ⇒ `INVALID_FIELD`、零写（白名单外一律拒，不静默丢）', { ok: false, code: 'INVALID_FIELD', updates: 0 }, {
  ok: x3.ok,
  code: x3.code,
  updates: store.stats.updates.length
});

fresh();
const x4 = await update({ person_id: PERSON_ID, clear: ['biography'], fields: { created_at: 'spoof' }, source: 'test' });
check('X4', '同单 `fields` 越界 ⇒ 仍 `INVALID_FIELD`、零写（`fields` 白名单门不因 `clear` 在场而松）', {
  ok: false,
  code: 'INVALID_FIELD',
  updates: 0
}, { ok: x4.ok, code: x4.code, updates: store.stats.updates.length });

/* ===========================================================================
   ④ 负对照：白名单内键未列入 `clear` ⇒ 不被清
   =========================================================================== */
console.log(JSON.stringify({ section: '4', title: '负对照：未列入 clear 的白名单键不被清' }));

fresh();
const n1 = await update({ person_id: PERSON_ID, clear: ['courtesy_name'], source: 'test' });
check('P1', "只 `clear:['courtesy_name']` ⇒ 它变空，而**同为白名单**的 `name` / `biography` / `tags` 与**已移出白名单的** `dynasty`（S4-C）皆一字不改", {
  courtesy_name: '',
  name: SEED.name,
  dynasty: SEED.dynasty,
  biography: SEED.biography,
  tags: SEED.tags
}, {
  courtesy_name: store.row().courtesy_name,
  name: store.row().name,
  dynasty: store.row().dynasty,
  biography: store.row().biography,
  tags: store.row().tags
});

fresh();
const n2 = await update({ person_id: PERSON_ID, fields: { biography: '新傳。' }, clear: ['courtesy_name'], source: 'test' });
check('P2', '**清空 ＋ 有值同单** ⇒ 一次 `update` 同时携带两者：`biography` 写新值、`courtesy_name` 置空、其余键原封（含已移出白名单的 `dynasty`）、**恰一次** `update`', {
  changed: ['biography', 'courtesy_name'],
  biography: '新傳。',
  courtesy_name: '',
  dynasty: SEED.dynasty,
  updates: 1
}, {
  changed: n2.changed,
  biography: store.row().biography,
  courtesy_name: store.row().courtesy_name,
  dynasty: store.row().dynasty,
  updates: store.stats.updates.length
});

fresh();
const n3 = await update({ person_id: PERSON_ID, fields: { courtesy_name: '同键' }, clear: ['courtesy_name'], source: 'test' });
check('P3', '同键既在 `fields` 又在 `clear` ⇒ **以 `clear` 为准**（后写覆盖，不报错不部分写）', {
  changed: ['courtesy_name'],
  courtesy_name: ''
}, { changed: n3.changed, courtesy_name: store.row().courtesy_name });

/* ===========================================================================
   ⑤ 多键单批原子 ＋ 形态门
   =========================================================================== */
console.log(JSON.stringify({ section: '5', title: '多键单批一次落；clear 形态门' }));

fresh();
/* **S4-C**：原三键之一是 `dynasty` —— 它已移出白名单（改由下方 D1 专门盯「传入即拒」），
   这里换成仍在白名单的 `gender`（`STRING_FIELDS` 标量 ⇒ `''`），三键单批原子这条**原样保留**：
   标量非 STRING（`biography`）＋ 标量 STRING（`gender`）＋ 数组（`tags`）三种形态一次落。 */
const m1 = await update({ person_id: PERSON_ID, clear: ['biography', 'gender', 'tags'], source: 'test' });
check('M1', '三键 `clear` 单批 ⇒ **恰一次** `update` 同时落三键（不逐键分次 ⇒ 不存在部分成功）', {
  ok: true,
  updates: 1,
  changedCount: 3,
  biography: '',
  gender: '',
  tags: []
}, {
  ok: m1.ok,
  updates: store.stats.updates.length,
  changedCount: m1.changed.length,
  biography: store.row().biography,
  gender: store.row().gender,
  tags: store.row().tags
});

fresh();
const m2 = await update({ person_id: PERSON_ID, clear: 'biography', source: 'test' });
check('M2', '`clear` 非数组 ⇒ `INVALID_ARG`、零写', { ok: false, code: 'INVALID_ARG', updates: 0 }, {
  ok: m2.ok,
  code: m2.code,
  updates: store.stats.updates.length
});

fresh();
const m3 = await update({ person_id: PERSON_ID, clear: ['biography', 42], source: 'test' });
check('M3', '`clear` 含非字符串项 ⇒ `INVALID_FIELD`、零写', { ok: false, code: 'INVALID_FIELD', updates: 0 }, {
  ok: m3.ok,
  code: m3.code,
  updates: store.stats.updates.length
});

fresh();
const m4 = await update({ person_id: PERSON_ID, clear: [], fields: { courtesy_name: '空清组' }, source: 'test' });
check('M4', '`clear: []`（空数组）≡ 未传 ⇒ 走字段路径（本单写入成功，`clear` 不挡路）', {
  ok: true,
  changed: ['courtesy_name'],
  courtesy_name: '空清组'
}, { ok: m4.ok, changed: m4.changed, courtesy_name: store.row().courtesy_name });

fresh();
const m5 = await update({ person_id: '999999999', clear: ['biography'], source: 'test' });
check('M5', '不存在的人 ＋ `clear` ⇒ `NOT_FOUND`、**零写**（先读行、不存在即拒，不建行不清空）', {
  ok: false,
  code: 'NOT_FOUND',
  updates: 0,
  reads: 1
}, {
  ok: m5.ok,
  code: m5.code,
  updates: store.stats.updates.length,
  reads: store.stats.gets
});

fresh();
const m6 = await update({ person_id: PERSON_ID, clear: ['biography'], fields: 'not-an-object', source: 'test' });
check('M6', '`clear` 在场但 `fields` 形态坏（非对象）⇒ `INVALID_ARG`、零写（形态门不因 clear 在场而跳过）', {
  ok: false,
  code: 'INVALID_ARG',
  updates: 0
}, { ok: m6.ok, code: m6.code, updates: store.stats.updates.length });

/* ===========================================================================
   ⑦ 姓/名四键 ⇒ 同一份 `update` 内重算 `name`（繁体优先）
   本组**自备两份种子行**（不动上方 `SEED`、不改任何既有条目）：
     · `NAME_SEED`     ＝ 无 `_cht`（简体两键决定 `name`）
     · `NAME_SEED_CHT` ＝ 繁简两套都在（证明 `_cht` 优先、简体落选）
   =========================================================================== */
console.log(JSON.stringify({ section: '6', title: '姓/名四键在本单 ⇒ name 同批重算（cht 优先；四键全不涉 ⇒ 一字不动）' }));

const NAME_SEED = {
  _id: PERSON_ID,
  person_id: PERSON_ID,
  name: '陳巨來',
  family_name: '陳',
  given_name: '巨來',
  family_name_cht: '',
  given_name_cht: '',
  courtesy_name: '巨齋',
  dynasty: '民國',
  biography: '小傳原文。',
  gender: '男',
  art_name: '',
  tags: ['印人'],
  courtesy_alt_names: [],
  birth_year: 1904,
  version: 7,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
  updated_by: 'seed'
};

const NAME_SEED_CHT = Object.assign({}, NAME_SEED, {
  name: '陳巨來',
  family_name: '陈',
  given_name: '巨来',
  family_name_cht: '陳',
  given_name_cht: '巨來'
});

/* ⑦-1 只改 `family_name` ⇒ `name` 重算（同批一次落） */
fresh([NAME_SEED]);
const a1 = await update({ person_id: PERSON_ID, fields: { family_name: '林' }, source: 'test' });
check('R1', '只改 `family_name` ⇒ 同一份 `update` 重算 `name`＝`林巨來`、`changed` 含 `family_name`+`name`、**恰一次** update、`name` 恒为字符串、其余键原封', {
  ok: true,
  changed: ['family_name', 'name'],
  name: '林巨來',
  given_name: '巨來',
  nameInPatch: '林巨來',
  nameIsString: true,
  updates: 1,
  version: 8
}, {
  ok: a1.ok,
  changed: a1.changed,
  name: store.row().name,
  given_name: store.row().given_name,
  nameInPatch: store.stats.updates[0].name,
  nameIsString: typeof store.row().name === 'string',
  updates: store.stats.updates.length,
  version: store.row().version
});

/* ⑦-2 只改 `given_name_cht` ⇒ `name` 取 cht 值（简体 `given_name` 落选） */
fresh([NAME_SEED_CHT]);
const a2 = await update({ person_id: PERSON_ID, fields: { given_name_cht: '又翁' }, source: 'test' });
check('R2', '只改 `given_name_cht` ⇒ `name`＝`family_name_cht`+新 cht ＝ `陳又翁`（简体 `巨来` 不参与）、`changed` 含 `given_name_cht`+`name`、简体键一字不改、**恰一次** update', {
  ok: true,
  changed: ['given_name_cht', 'name'],
  name: '陳又翁',
  given_name: '巨来',
  family_name_cht: '陳',
  updates: 1
}, {
  ok: a2.ok,
  changed: a2.changed,
  name: store.row().name,
  given_name: store.row().given_name,
  family_name_cht: store.row().family_name_cht,
  updates: store.stats.updates.length
});

/* ⑦-3 负对照：四键全不涉 ⇒ `name` 一字不动（回包与 `update` 载荷都不得出现 `name`） */
fresh([NAME_SEED]);
const a3 = await update({ person_id: PERSON_ID, fields: { courtesy_name: '巨齋二', biography: '改傳。' }, source: 'test' });
check('R3', '四键全不涉（改 `courtesy_name`+`biography`）⇒ `name` 原封 `陳巨來`、`changed` 不含 `name`、**`update` 载荷里根本没有 `name` 键**（不揭盖重写）、恰一次 update', {
  ok: true,
  changed: ['courtesy_name', 'biography'],
  name: '陳巨來',
  nameInPatch: '__absent__',
  updates: 1
}, {
  ok: a3.ok,
  changed: a3.changed,
  name: store.row().name,
  nameInPatch: Object.prototype.hasOwnProperty.call(store.stats.updates[0], 'name') ? store.stats.updates[0].name : '__absent__',
  updates: store.stats.updates.length
});

/* ⑦-4 `clear:['given_name']` ⇒ `name` 只剩姓（清空通道与重算的交界） */
fresh([NAME_SEED]);
const a4 = await update({ person_id: PERSON_ID, clear: ['given_name'], source: 'test' });
check('R4', "`clear:['given_name']` ⇒ `given_name` 置 `''`、`name` 重算为**只剩姓** `陳`、`changed` 含 `given_name`+`name`、恰一次 update、`name` 是字符串不是 `undefined`", {
  ok: true,
  changed: ['given_name', 'name'],
  given_name: '',
  name: '陳',
  nameIsString: true,
  updates: 1
}, {
  ok: a4.ok,
  changed: a4.changed,
  given_name: store.row().given_name,
  name: store.row().name,
  nameIsString: typeof store.row().name === 'string',
  updates: store.stats.updates.length
});

/* ===========================================================================
   ⑧ S4-C：`dynasty` / `dynasty_source` 移出键表 —— 写面整单拒、索引面 12 键
   =========================================================================== */
console.log(JSON.stringify({ section: '7', title: 'S4-C：dynasty 移出键表（写面 INVALID_FIELD 整单拒 / getIndex 行键面 12 键）' }));

/* D1：`updatePersonFields` 传 `dynasty` ⇒ `INVALID_FIELD` **整单拒**（`fields` 与 `clear` 两条通道同一把白名单尺） */
fresh();
const d1a = await update({ person_id: PERSON_ID, fields: { dynasty: '民國', biography: '改傳。' }, source: 'test' });
const d1aSeen = {
  ok: d1a.ok,
  code: d1a.code,
  reads: store.stats.gets,
  updates: store.stats.updates.length,
  biography: store.row().biography,
  rowUntouched: canon(store.row()) === canon(SEED)
};
fresh();
const d1b = await update({ person_id: PERSON_ID, clear: ['biography', 'dynasty'], source: 'test' });
const d1bSeen = {
  ok: d1b.ok,
  code: d1b.code,
  reads: store.stats.gets,
  updates: store.stats.updates.length,
  biography: store.row().biography,
  rowUntouched: canon(store.row()) === canon(SEED)
};
const REJECTED = { ok: false, code: 'INVALID_FIELD', reads: 0, updates: 0, biography: SEED.biography, rowUntouched: true };
check('D1', '`dynasty` 已移出 `WRITABLE_FIELDS` ⇒ `fields:{dynasty}` 与 `clear:[…,\"dynasty\"]` 皆 `INVALID_FIELD` **整单拒**（**零读零写**、同单合法键 `biography` 一字不改）；`MODEL_FIELDS` 亦不再含 `dynasty` / `dynasty_source`', {
  fieldsLeg: REJECTED,
  clearLeg: REJECTED,
  writableHasDynasty: false,
  modelHasDynasty: false,
  modelHasDynastySource: false
}, {
  fieldsLeg: d1aSeen,
  clearLeg: d1bSeen,
  writableHasDynasty: ops.WRITABLE_FIELDS.indexOf('dynasty') !== -1,
  modelHasDynasty: ops.MODEL_FIELDS.indexOf('dynasty') !== -1,
  modelHasDynastySource: ops.MODEL_FIELDS.indexOf('dynasty_source') !== -1
});

/* D2：`getIndex` 行键面 —— `INDEX_FIELDS` 恰 12 键、两路行都**不含 `dynasty`** */
fresh();
const idx = await ops.getIndex(store.db, {});
const idxBiehao = await ops.getIndex(store.db, { include_biehao: true });
const idxKeys = Object.keys((idx.rows && idx.rows[0]) || {});
const biehaoKeys = Object.keys((idxBiehao.rows && idxBiehao.rows[0]) || {});
/* 投影行比 `INDEX_FIELDS` 多出 2 个 `_cht` 键（2026-11-15 起 `projectIndexRow` 就带着、
   `INDEX_FIELDS` 从未列过 —— 本单不动它们）⇒ 先滤掉再与 `INDEX_FIELDS` 逐字对拍。 */
const CHT_KEYS = ['family_name_cht', 'given_name_cht'];
const rowBaseKeys = idxKeys.filter((key) => CHT_KEYS.indexOf(key) === -1);
const TWELVE = [
  'person_id', 'name', 'renowned_name', 'family_name', 'given_name', 'courtesy_name',
  'art_name', 'zhaihao', 'birth_year', 'mature_year', 'tags', 'cbdb_id'
];
check('D2', '`getIndex` 行键面：`INDEX_FIELDS` **恰 12 键**且不含 `dynasty`；投影行**不含 `dynasty`**（行面 ＝ `INDEX_FIELDS` ＋ 2 个 `_cht` 键 ⇒ 14 键；`include_biehao` ⇒ 16 键），键序与 `INDEX_FIELDS` 逐字一致', {
  indexFieldCount: 12,
  indexFields: TWELVE,
  indexHasDynasty: false,
  rowCount: 1,
  rowKeyCount: 14,
  rowHasDynasty: false,
  rowBaseKeys: TWELVE,
  biehaoRowKeyCount: 16,
  biehaoHasDynasty: false
}, {
  indexFieldCount: ops.INDEX_FIELDS.length,
  indexFields: ops.INDEX_FIELDS,
  indexHasDynasty: ops.INDEX_FIELDS.indexOf('dynasty') !== -1,
  rowCount: idx.count,
  rowKeyCount: idxKeys.length,
  rowHasDynasty: idxKeys.indexOf('dynasty') !== -1,
  rowBaseKeys,
  biehaoRowKeyCount: biehaoKeys.length,
  biehaoHasDynasty: biehaoKeys.indexOf('dynasty') !== -1
});

/* ===========================================================================
   ⑨ `renowned_name`（通称 / 享名，2026-12-03）
   写入 / 清空 / 索引行面 / 负对照（改姓不卷通称）。**只用内存假 DB**，不碰真库。
   =========================================================================== */
console.log(JSON.stringify({ section: '8', title: 'renowned_name：写入、clear 清空、getIndex 行面 12+2 键、改 family_name 不卷它' }));

/* 自备种子：在 `NAME_SEED` 上加一枚通称（**内存假行**，非真实人物数据） */
const RENOWNED_SEED = Object.assign({}, NAME_SEED, { renowned_name: '某通稱' });

/* W1：写入成功且回读一致；通称**不是** `name` 重算的输入（`update` 载荷里没有 `name`） */
fresh([RENOWNED_SEED]);
ops.invalidateIndexCache();
const w1 = await update({ person_id: PERSON_ID, fields: { renowned_name: '測試通稱' }, source: 'test' });
check('W1', '`fields:{renowned_name}` ⇒ `ok`、`changed:[\"renowned_name\"]`、回读值逐字一致、`version` +1、**恰一次** update；且 `name` 一字不动（载荷里**没有** `name` 键 —— 通称不进重算触发面）', {
  ok: true,
  changed: ['renowned_name'],
  value: '測試通稱',
  name: '陳巨來',
  nameInPatch: '__absent__',
  version: 8,
  updates: 1
}, {
  ok: w1.ok,
  changed: w1.changed,
  value: store.row().renowned_name,
  name: store.row().name,
  nameInPatch: Object.prototype.hasOwnProperty.call(store.stats.updates[0], 'name') ? store.stats.updates[0].name : '__absent__',
  version: store.row().version,
  updates: store.stats.updates.length
});

/* W1b：`STRING_FIELDS` 语义 —— 空值经 `fields` 一律跳过（清空只能走 `clear`） */
fresh([RENOWNED_SEED]);
const w1b = await update({ person_id: PERSON_ID, fields: { renowned_name: '' }, source: 'test' });
check('W1b', '`renowned_name` ∈ `STRING_FIELDS` ⇒ `fields:{renowned_name:\"\"}` 空值进 `skipped`、`changed:[]`、**零写**、行原封（清空必须走 `clear`）', {
  ok: true,
  skipped: ['renowned_name'],
  changed: [],
  updates: 0,
  value: '某通稱'
}, {
  ok: w1b.ok,
  skipped: w1b.skipped,
  changed: w1b.changed,
  updates: store.stats.updates.length,
  value: store.row().renowned_name
});

/* W2：`clear:['renowned_name']` 可清空（标量 ⇒ `''`） */
fresh([RENOWNED_SEED]);
const w2 = await update({ person_id: PERSON_ID, clear: ['renowned_name'], source: 'test' });
check('W2', "`clear:['renowned_name']` ⇒ 置 `''`、`changed` 含它、`version` +1、**恰一次** update、回读一致", {
  ok: true,
  changed: ['renowned_name'],
  value: '',
  version: 8,
  updates: 1
}, {
  ok: w2.ok,
  changed: w2.changed,
  value: store.row().renowned_name,
  version: store.row().version,
  updates: store.stats.updates.length
});

/* W3：`getIndex` 行面含 `renowned_name`（键序紧随 `name`）＋ 三张键表逐个核对 */
fresh([RENOWNED_SEED]);
ops.invalidateIndexCache();
const w3 = await ops.getIndex(store.db, {});
const w3b = await ops.getIndex(store.db, { include_biehao: true });
const w3Row = (w3.rows && w3.rows[0]) || {};
const w3bRow = (w3b.rows && w3b.rows[0]) || {};
const w3Keys = Object.keys(w3Row);
const w3bKeys = Object.keys(w3bRow);
check('W3', '`getIndex` 两路行面都含 `renowned_name`（值 `某通稱`）；`INDEX_FIELDS` 恰 12 键、紧随 `name`（位 2）；行面 14 键（12＋2 枚 `_cht`）、别号面 16 键；`WRITABLE_FIELDS` / `STRING_FIELDS` / `MODEL_FIELDS` 三表皆含且**只出现一次**', {
  rowHasKey: true,
  rowValue: '某通稱',
  biehaoHasKey: true,
  indexFieldCount: 12,
  indexPos: 2,
  rowKeyCount: 14,
  biehaoRowKeyCount: 16,
  writableCount: 1,
  stringHas: true,
  modelHas: true
}, {
  rowHasKey: w3Keys.indexOf('renowned_name') !== -1,
  rowValue: w3Row.renowned_name,
  biehaoHasKey: w3bKeys.indexOf('renowned_name') !== -1,
  indexFieldCount: ops.INDEX_FIELDS.length,
  indexPos: ops.INDEX_FIELDS.indexOf('renowned_name'),
  rowKeyCount: w3Keys.length,
  biehaoRowKeyCount: w3bKeys.length,
  writableCount: ops.WRITABLE_FIELDS.filter((k) => k === 'renowned_name').length,
  stringHas: ops.STRING_FIELDS.indexOf('renowned_name') !== -1,
  modelHas: ops.MODEL_FIELDS.indexOf('renowned_name') !== -1
});

/* W4：负对照 —— 改 `family_name` ⇒ `name` 重算，`renowned_name` **一字不变**且不进载荷 */
fresh([RENOWNED_SEED]);
const w4 = await update({ person_id: PERSON_ID, fields: { family_name: '林' }, source: 'test' });
check('W4', '改 `family_name` ⇒ `name` 重算 `林巨來`（`changed` 含 `family_name`+`name`、恰一次 update），而 `renowned_name` 保持 `某通稱`、**不在 `update` 载荷里**（重算只看 `family_name`/`given_name`/`*_cht`，绝不卷通称）', {
  ok: true,
  changed: ['family_name', 'name'],
  name: '林巨來',
  renownedName: '某通稱',
  renownedInPatch: '__absent__',
  updates: 1
}, {
  ok: w4.ok,
  changed: w4.changed,
  name: store.row().name,
  renownedName: store.row().renowned_name,
  renownedInPatch: Object.prototype.hasOwnProperty.call(store.stats.updates[0], 'renowned_name') ? store.stats.updates[0].renowned_name : '__absent__',
  updates: store.stats.updates.length
});

/* W5：`UPSERT_WRITABLE_FIELDS` / `MODEL_FIELDS` 是 `WRITABLE_FIELDS` 的**派生**（不是另抄一份）
   —— 钉住源码里的 `concat(['sources'])` 形态，白名单加键即自动生效。 */
const opsSrc = await readFile(path.join(HERE, '..', 'api', 'lib', 'ops.js'), 'utf8');
check('W5', '源码钉：`UPSERT_WRITABLE_FIELDS` 与 `MODEL_FIELDS` 皆由 `WRITABLE_FIELDS.concat(...)` 派生（白名单加 `renowned_name` ⇒ 两表自动含它）', {
  upsertDerived: true,
  modelDerived: true
}, {
  upsertDerived: /const UPSERT_WRITABLE_FIELDS = WRITABLE_FIELDS\.concat\(\['sources'\]\);/.test(opsSrc),
  modelDerived: /const MODEL_FIELDS = WRITABLE_FIELDS\.concat\(\['person_id', 'sources'\]\);/.test(opsSrc)
});

/* ------------------------------------------------------------------ 汇总 */
console.log(JSON.stringify({ summary: { total, passed, failed: total - passed, failed_ids: failedIds } }));
if (failedIds.length > 0) process.exit(1);
