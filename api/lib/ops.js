'use strict';

const { PERSONS } = require('./auth');
const { toTrad, toSimp } = require('./variants');

const MAX_LIMIT = 1000;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 50;

// getIndex：轻量索引（只读投影）。字段逐字固定，消费方（xiai 广场/名录）按此契约解析。
const INDEX_FIELDS = [
  'person_id',
  'name',
  // 2026-12-03：**通称 / 享名**（如「陳巨來」）。有值 ⇒ 详情页当主名显示、`name` 小字附后；
  // 无值（`''`）⇒ 一切照旧。索引键面 11 → 12（`projectIndexRow` 同步产出，紧随 `name`）。
  'renowned_name',
  'family_name',
  'given_name',
  'courtesy_name',
  'art_name',
  'zhaihao',
  // v1.155：加两个年份以供前端派生朝代（成熟年代优先、否则出生年）。
  // **S4-C**：`dynasty` 已从索引键面删除（12 → 11）—— 前端 S4-D 已不再读人物 `dynasty`，
  // 朝代一律由 `mature_year`（缺则 `birth_year`）派生。
  'birth_year',
  'mature_year',
  'tags',
  'cbdb_id',
];
// include_biehao===true 时追加的两个字段（搜索用，别号最占体积）
const INDEX_EXTRA_FIELDS = ['biehao_text', 'zhaihao_alts'];
// 进程内缓存：同一容器 60s 内复用一次扫描结果，响应头另带 ETag/max-age=60
const INDEX_TTL_MS = 60 * 1000;
// 单次读上限：整表单页 1000 行（当前 573 行即一页）
const INDEX_PAGE_SIZE = 1000;

// 允许通过 updatePersonFields 写入的字段（白名单，逐字固定）
// **S4-C**：`dynasty` 已移出白名单 —— 传入 `dynasty` ⇒ `INVALID_FIELD` 整单拒（人物朝代
// 由 `mature_year` / `birth_year` 派生，不再接受手写）。
const WRITABLE_FIELDS = [
  'name',
  'family_name',
  'given_name',
  'courtesy_name',
  'courtesy_alt_names',
  'art_name',
  'biehao_text',
  'zhaihao',
  'zhaihao_alts',
  // 通称 / 享名（2026-12-03）：**只写本人通称**，与 `name` 无关 —— 姓/名四键重算 `name`
  // 的触发面（`NAME_SOURCE_KEYS`）不含它，改它**不**重算 `name`。
  'renowned_name',
  'birth_year',
  // 成熟年代（年份数字）；xiai 新增字段 v1.154。与 birth_year 同一条值域路径：
  // 不在 STRING_FIELDS ⇒ 不做字符串化，原样落库（无额外类型门，与 birth_year 逐字一致）
  'mature_year',
  'death_year',
  'native_place',
  'biography',
  'tags',
];

// 2026-11-13 扩字段（数据源 xiai_persons，回填用）：一律按字符串落库，空值不写。
// 空值不写 = 传 ''/null/纯空白 视为“不改动”，绝不把已有值冲掉。
const STRING_FIELDS = [
  'gender',
  'cbdb_id',
  'years_lived',
  'birth_era_text',
  'death_era_text',
  'native_place_chs',
  'biography_chs',
  /* **2026-11-15 新增（xiai 专用辨识面）**：繁体【姓】【名】。
     与 `_chs`（简体族）对称命名。语义分工：
       · `family_name` / `given_name` ＝ **简体标识面**，供 jiapu 等其它项目辨识用（今后可能被写成简体）；
       · `family_name_cht` / `given_name_cht` ＝ **繁体面**，**xiai 唯一辨识 / 展示来源**。
     空值不写（与 STRING_FIELDS 同规则），绝不冲掉已有值。 */
  'family_name_cht',
  'given_name_cht',
  /* 2026-12-03：**通称 / 享名** `renowned_name`（如「陳巨來」）。
     进 `STRING_FIELDS` 的理由逐字同上族：一律按字符串落库、空值不写（`fields:''` ⇒ `skipped`、
     零写，绝不冲掉已有值）；清空**必须**走 `clear:['renowned_name']` 显式通道 ⇒ 置 `''`。
     它**不在** `NAME_SOURCE_KEYS` ⇒ 不参与 `name` 重算。 */
  'renowned_name',
];
// `clear`（显式清空通道）置空时按**数组形态**落 `[]` 的白名单键；其余白名单键一律落 `''`。
// 三键与 `personSearchText` / `projectIndexRow` 认定的数组面逐字同集（`tags` /
// `courtesy_alt_names` / `zhaihao_alts`），不另抄第二份数组清单。
const CLEAR_ARRAY_FIELDS = new Set(['tags', 'courtesy_alt_names', 'zhaihao_alts']);
const STRING_FIELD_SET = new Set(STRING_FIELDS);
/* 逐键追加：**已出现在上方白名单里的键不再重复入表** —— `renowned_name`（2026-12-03）在
   `WRITABLE_FIELDS` 与 `STRING_FIELDS` **两处显式各列一次**（白名单面 / 字符串面分开可核对），
   此处按“缺席才追加”⇒ `WRITABLE_FIELDS` 里每键**只出现一次**（既有键今日两表零重叠，顺序与
   行为逐字不变；重叠键的语义本就等同，去重只去掉重复项）。 */
for (const k of STRING_FIELDS) {
  if (WRITABLE_FIELDS.indexOf(k) === -1) WRITABLE_FIELDS.push(k);
}
const WRITABLE = new Set(WRITABLE_FIELDS);

// upsertPerson 可写字段 = 白名单 + `sources`（服务端去重的依据）。
// 与 updatePersonFields 共用 WRITABLE_FIELDS 这一份常量，不另抄一份。
// **S4-C**：`dynasty_source` 已随 `dynasty` 一并移出（两键写入一律不落库）。
const UPSERT_WRITABLE_FIELDS = WRITABLE_FIELDS.concat(['sources']);

const MODEL_FIELDS = WRITABLE_FIELDS.concat(['person_id', 'sources']);

function fail(code, msg) {
  return { ok: false, code, msg };
}

function canon(v) {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canon(v[k]);
    return out;
  }
  return v === undefined ? null : v;
}

function sameValue(a, b) {
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

function clampLimit(raw, dflt) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function stripId(doc) {
  const { _id, ...rest } = doc;
  return rest;
}

/**
 * 分页读全表（服务端单页上限 1000；游标严格递增，空页收尾）。
 */
async function readAll(db, { pageSize = 1000, guardField } = {}) {
  const _ = db.command;
  const rows = [];
  let cursor = '';
  for (;;) {
    let q = db.collection(PERSONS);
    if (cursor) q = q.where({ _id: _.gt(cursor) });
    const res = await q.orderBy('_id', 'asc').limit(pageSize).get();
    const page = (res && res.data) || [];
    if (page.length === 0) break;
    for (const d of page) {
      if (guardField) {
        const { _id, ...rest } = d;
        rows.push({ _id, ...rest });
      } else rows.push(d);
    }
    cursor = page[page.length - 1]._id;
    if (page.length < pageSize) break;
  }
  return rows;
}

/* ---------------- ops ---------------- */

async function ping(db) {
  const res = await db.collection(PERSONS).count();
  const total = (res && (res.total !== undefined ? res.total : res.Total)) || 0;
  return { ok: true, version: '1', persons: total };
}

async function getPerson(db, payload) {
  const personId = payload && payload.person_id;
  if (!personId || typeof personId !== 'string') return fail('INVALID_ARG', 'person_id 必填');
  const res = await db.collection(PERSONS).doc(personId).get();
  const rows = (res && res.data) || [];
  if (rows.length === 0) return fail('NOT_FOUND', '人物不存在');
  return { ok: true, person: rows[0] };
}

async function listPersons(db, payload) {
  const p = payload || {};
  const limit = clampLimit(p.limit, DEFAULT_LIST_LIMIT);
  const _ = db.command;
  let q = db.collection(PERSONS);
  const where = {};
  if (p.cursor) where._id = _.gt(String(p.cursor));
  if (p.tag) where.tags = String(p.tag);
  if (Object.keys(where).length > 0) q = q.where(where);
  const res = await q.orderBy('_id', 'asc').limit(limit).get();
  const rows = (res && res.data) || [];
  const nextCursor = rows.length === limit ? rows[rows.length - 1]._id : '';
  return { ok: true, rows, next_cursor: nextCursor };
}

function searchVariants(text) {
  const raw = String(text == null ? '' : text);
  const set = new Set([raw, toSimp(raw), toTrad(raw)]);
  return Array.from(set).filter((s) => s.length > 0);
}

function personSearchText(doc) {
  const parts = [
    doc.name,
    doc.family_name,
    doc.given_name,
    doc.courtesy_name,
    doc.art_name,
    doc.biehao_text,
    doc.zhaihao,
  ];
  for (const arr of [doc.courtesy_alt_names, doc.zhaihao_alts]) {
    if (Array.isArray(arr)) parts.push(arr.join('\n'));
  }
  return parts.filter((x) => typeof x === 'string' && x.length > 0);
}

async function searchPersons(db, payload) {
  const p = payload || {};
  const q = p.q;
  if (!q || typeof q !== 'string' || !q.trim()) return fail('INVALID_ARG', 'q 必填');
  const limit = clampLimit(p.limit, DEFAULT_SEARCH_LIMIT);
  const needle = q.trim();
  const qVariants = searchVariants(needle);
  const all = await readAll(db);
  const scored = [];
  for (const doc of all) {
    const texts = personSearchText(doc);
    const expanded = [];
    for (const t of texts) {
      expanded.push(t, toSimp(t), toTrad(t));
    }
    let hit = false;
    for (const nv of qVariants) {
      for (const ev of expanded) {
        if (ev.indexOf(nv) !== -1) {
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
    if (!hit) continue;
    // 排序权重：姓名全等 0 < 姓名包含 1 < 其它字段 2
    let rank = 2;
    const nameVariants = [doc.name, toSimp(doc.name || ''), toTrad(doc.name || '')];
    if (qVariants.some((v) => nameVariants.indexOf(v) !== -1)) rank = 0;
    else if (qVariants.some((v) => nameVariants.some((nv) => nv && nv.indexOf(v) !== -1))) rank = 1;
    scored.push({ rank, row: doc });
  }
  scored.sort((a, b) => (a.rank - b.rank) || String(a.row._id).localeCompare(String(b.row._id)));
  return { ok: true, rows: scored.slice(0, limit).map((s) => s.row) };
}

async function updatePersonFields(db, payload) {
  const p = payload || {};
  const personId = p.person_id;
  if (!personId || typeof personId !== 'string') return fail('INVALID_ARG', 'person_id 必填');

  /* ---- 显式清空通道（可选键 `clear`；本单新增）--------------------------------
     载荷形如 `{person_id, fields?, clear?: ['key', …], source}`。
     · **未传 `clear` ⇒ 下方字段路径逐字不变**（`STRING_FIELDS` 空值仍跳过、非 STRING
       空值仍照写；`fields` 仍必须是非空对象）。
     · 传了 ⇒ 必须是**字符串数组**，且**每一键都在 `WRITABLE_FIELDS` 白名单内**：
       任一越界 / 非字符串 ⇒ `INVALID_FIELD` **整单拒**，且在**读行之前**返回
       ⇒ 零读零写（被拒批次一键也不清，不存在部分成功）。
     · `clear: []`（空数组）≡ 未传 ⇒ 走下方字段路径（`fields` 仍须非空）。 */
  const clearKeys = [];
  if (Object.prototype.hasOwnProperty.call(p, 'clear')) {
    if (!Array.isArray(p.clear)) return fail('INVALID_ARG', 'clear 必须是数组');
    const badClear = [];
    for (const k of p.clear) {
      if (typeof k !== 'string' || !WRITABLE.has(k)) {
        badClear.push(typeof k === 'string' ? k : String(k));
        continue;
      }
      if (clearKeys.indexOf(k) === -1) clearKeys.push(k);
    }
    if (badClear.length > 0) return fail('INVALID_FIELD', '不允许清空的字段：' + badClear.join(','));
  }
  const hasClear = clearKeys.length > 0;

  const fields = p.fields;
  if (hasClear) {
    /* 有 `clear` 在手 ⇒ `fields` 可缺席 / 可空（纯清空调用）；但传了就必须是对象。 */
    if (fields !== undefined && fields !== null && (typeof fields !== 'object' || Array.isArray(fields))) {
      return fail('INVALID_ARG', 'fields 必须是对象');
    }
  } else if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    return fail('INVALID_ARG', 'fields 必须是对象');
  }
  const keys = fields && typeof fields === 'object' && !Array.isArray(fields) ? Object.keys(fields) : [];
  if (keys.length === 0 && !hasClear) return fail('INVALID_ARG', 'fields 不能为空');
  const bad = keys.filter((k) => !WRITABLE.has(k));
  if (bad.length > 0) return fail('INVALID_FIELD', '不允许修改的字段：' + bad.join(','));

  const res = await db.collection(PERSONS).doc(personId).get();
  const rows = (res && res.data) || [];
  if (rows.length === 0) return fail('NOT_FOUND', '人物不存在');
  const current = rows[0];

  // 扩字段一律按字符串落库；空值不写（不参与比较、不进 update）
  const incoming = {};
  const skipped = [];
  for (const k of keys) {
    if (STRING_FIELD_SET.has(k)) {
      if (isBlankValue(fields[k])) {
        skipped.push(k);
        continue;
      }
      incoming[k] = typeof fields[k] === 'string' ? fields[k] : String(fields[k]);
    } else incoming[k] = fields[k];
  }

  /* ---- `clear` 置空：写进**同一份** `update` ⇒ 单次 `doc.update()` 下发，整批原子 ----
     置空形态选「**类型空值**」这一支（**不选 `$unset`**）：标量 ⇒ `''`、数组型白名单键
     （`CLEAR_ARRAY_FIELDS`）⇒ `[]`。理由：① 既有回读核验 `sameValue(after[k], update[k])`
     原样可用（`$unset` 后键缺席，核验要另开分支）；② 下游 `getIndex` / `exportPersons`
     拿到**稳定空值**而非缺键；③ 与消费方「空值 ＝ 清除」的既有语义同形。
     同键既在 `fields` 又在 `clear` ⇒ 以 `clear` 为准（后写覆盖）。 */
  for (const k of clearKeys) incoming[k] = CLEAR_ARRAY_FIELDS.has(k) ? [] : '';

  /* ---- 姓/名四键在本单 ⇒ **同一份 `update`** 内重算 `name`（繁体优先）------------------
     触发面：本次请求**涉及** `family_name` / `given_name` / `family_name_cht` /
     `given_name_cht` 任一键（`fields` 与 `clear` 都算）；**四键全不涉 ⇒ `name` 一字不动**
     （绝不把旧 `name` 揭盖重写 —— 这是负对照那条的硬口）。
     取值优先级：`family_name_cht || family_name` ＋ `given_name_cht || given_name`；
     两侧皆空 ⇒ 重算为**空串** `''`（**绝不写 `undefined`**）。
     幂等：重算结果与现 `name` 相同 ⇒ 下方 `changed` 门不收它、不进 `update`（但**不因此
     跳过本单其它键**）；不同 ⇒ 与其它键同批落一次 `doc().update()`，回读核验同路复用。 */
  const NAME_SOURCE_KEYS = ['family_name', 'given_name', 'family_name_cht', 'given_name_cht'];
  const nameTouched = NAME_SOURCE_KEYS.some((k) => keys.indexOf(k) !== -1 || clearKeys.indexOf(k) !== -1);
  if (nameTouched) {
    const eff = (k) => {
      const v = Object.prototype.hasOwnProperty.call(incoming, k) ? incoming[k] : current[k];
      if (typeof v === 'string') return v;
      if (v === undefined || v === null) return '';
      return String(v);
    };
    // 恒为字符串（两侧皆空 ⇒ ''），派生值覆盖同单显式 `name`（`name` 是派生面，不接受手写漂移）
    incoming.name = (eff('family_name_cht') || eff('family_name')) + (eff('given_name_cht') || eff('given_name'));
  }

  const changed = [];
  const update = {};
  for (const k of Object.keys(incoming)) {
    if (!sameValue(current[k], incoming[k])) {
      changed.push(k);
      update[k] = incoming[k];
    }
  }
  const source = typeof p.source === 'string' && p.source ? p.source.slice(0, 64) : 'api';
  if (changed.length === 0) {
    return { ok: true, person_id: personId, version: current.version || 1, changed: [], skipped };
  }
  const nextVersion = (Number(current.version) || 0) + 1;
  update.version = nextVersion;
  update.updated_at = new Date().toISOString();
  update.updated_by = source;

  await db.collection(PERSONS).doc(personId).update(update);

  // 回读核验
  const back = await db.collection(PERSONS).doc(personId).get();
  const after = (back && back.data && back.data[0]) || null;
  if (!after) return fail('INTERNAL', '写入后回读失败');
  const mismatch = changed.filter((k) => !sameValue(after[k], update[k]));
  if (mismatch.length > 0) return fail('INTERNAL', '回读不一致：' + mismatch.join(','));
  invalidateIndexCache();
  return { ok: true, person_id: personId, version: after.version, changed, skipped };
}

async function allocatePersonId(db) {
  const res = await db.collection(PERSONS).orderBy('person_id', 'desc').limit(1).get();
  const rows = (res && res.data) || [];
  const maxId = rows.length > 0 ? Number(rows[0].person_id) : 100000000;
  return String(maxId + 1).padStart(9, '0');
}

/* ---------------- upsertPerson ---------------- */

/** 空值判定：undefined/null/空串/纯空白/空数组/非有限数字 ⇒ 视为“没传” */
function isBlankValue(v) {
  if (v === undefined || v === null) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === 'number') return !Number.isFinite(v);
  return false;
}

/** 归一化并去重 sources（[{system,id}]，id 允许数字） */
function normalizeSources(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const s of raw) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) continue;
    const system = typeof s.system === 'string' ? s.system.trim() : '';
    let id = '';
    if (typeof s.id === 'string') id = s.id.trim();
    else if (typeof s.id === 'number' && Number.isFinite(s.id)) id = String(s.id);
    if (!system || !id) continue;
    const k = system + '\u0000' + id;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ system, id });
  }
  return out;
}

function mergeSources(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const list of [existing, incoming]) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const system = typeof s.system === 'string' ? s.system : '';
      let id = '';
      if (typeof s.id === 'string') id = s.id;
      else if (typeof s.id === 'number' && Number.isFinite(s.id)) id = String(s.id);
      if (!system || !id) continue;
      const k = system + '\u0000' + id;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ system, id });
    }
  }
  return out;
}

function isDuplicateKeyError(err) {
  if (!err) return false;
  if (err.code === 11000 || err.code === '11000' || err.errCode === 11000) return true;
  const msg = String(err.message || err.errMsg || '');
  return /E11000|duplicate key|Duplicated Key|唯一索引|唯一键/i.test(msg);
}

async function getDoc(db, personId) {
  const res = await db.collection(PERSONS).doc(personId).get();
  return (res && res.data && res.data[0]) || null;
}

/** 按 sources 单项精确匹配（elemMatch 保证 system 与 id 落在同一数组元素上），返回 _id 升序前几条 */
async function findBySource(db, src) {
  const _ = db.command;
  const res = await db
    .collection(PERSONS)
    .where({ sources: _.elemMatch({ system: src.system, id: src.id }) })
    .orderBy('_id', 'asc')
    .limit(5)
    .get();
  return (res && res.data) || [];
}

/** 已存在行：只写“传入且非空”的字段（部分更新，未传字段一律不动） */
async function updateExistingPerson(db, current, fieldDoc, incomingSources, source, via) {
  const personId = String(current._id || current.person_id);
  const update = {};
  const changed = [];

  for (const k of Object.keys(fieldDoc)) {
    if (k === 'person_id' || k === 'sources') continue;
    if (!sameValue(current[k], fieldDoc[k])) {
      changed.push(k);
      update[k] = fieldDoc[k];
    }
  }
  if (incomingSources.length > 0) {
    const merged = mergeSources(current.sources, incomingSources);
    if (!sameValue(current.sources, merged)) {
      update.sources = merged;
      if (changed.indexOf('sources') === -1) changed.push('sources');
    }
  }

  if (changed.length === 0) {
    return { ok: true, person_id: personId, created: false, via, version: Number(current.version) || 1, changed: [] };
  }

  const nextVersion = (Number(current.version) || 0) + 1;
  update.version = nextVersion;
  update.updated_at = new Date().toISOString();
  update.updated_by = source;

  // 部分更新：绝不整文档 set，未传字段（含 created_at / biography 等）保持原样
  await db.collection(PERSONS).doc(personId).update(update);

  const after = await getDoc(db, personId);
  if (!after) return fail('INTERNAL', '写入后回读失败');
  const mismatch = changed.filter((k) => !sameValue(after[k], update[k]));
  if (mismatch.length > 0) return fail('INTERNAL', '回读不一致：' + mismatch.join(','));
  invalidateIndexCache();
  return { ok: true, person_id: personId, created: false, via, version: after.version, changed };
}

/**
 * 三级去重：person_id → sources(逐项) → 新建(max+1)。
 * 已存在行只做部分更新（只写传入且非空的字段）；新建时写全。
 * 回包带 via：'person_id' | 'source:<system>:<id>' | 'new'。
 */
async function upsertPerson(db, payload) {
  const p = payload || {};
  const person = p.person;
  if (!person || typeof person !== 'object' || Array.isArray(person)) return fail('INVALID_ARG', 'person 必须是对象');

  const source = typeof p.source === 'string' && p.source ? p.source.slice(0, 64) : 'api';
  const now = new Date().toISOString();

  // 显式 person_id（可选）
  let explicitId = '';
  if (person.person_id !== undefined && person.person_id !== null && person.person_id !== '') {
    explicitId = String(person.person_id);
    if (!/^\d{1,9}$/.test(explicitId)) return fail('INVALID_ARG', 'person_id 必须是数字');
  }

  const incomingSources = normalizeSources(person.sources);

  // 只收“传入且非空”的白名单字段；sources 走 mergeSources 单独处理，避免原始列表覆盖已合并结果
  const fieldDoc = {};
  for (const k of UPSERT_WRITABLE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(person, k)) continue;
    if (k === 'person_id' || k === 'sources') continue;
    const v = person[k];
    if (isBlankValue(v)) continue; // 空值一律不覆盖（清空走 updatePersonFields）
    fieldDoc[k] = STRING_FIELD_SET.has(k) && typeof v !== 'string' ? String(v) : v;
  }

  // a) 按 person_id
  if (explicitId) {
    const hit = await getDoc(db, explicitId);
    if (hit) return updateExistingPerson(db, hit, fieldDoc, incomingSources, source, 'person_id');
  }

  // b) 按 sources 逐项查（顺序即优先级）
  for (const src of incomingSources) {
    const hits = await findBySource(db, src);
    if (hits.length > 0) {
      const via = 'source:' + src.system + ':' + src.id;
      const res = await updateExistingPerson(db, hits[0], fieldDoc, incomingSources, source, via);
      if (res && res.ok && hits.length > 1) res.dupe_matches = hits.length; // 历史重复行计数，供调用方审计
      return res;
    }
  }

  // c) 新建（显式 id 优先，否则 max+1）；唯一索引 uniq_person_id 兜底，冲突重试一次
  let attempt = 0;
  let personId = explicitId;
  for (;;) {
    attempt += 1;
    if (!personId) personId = await allocatePersonId(db);

    const doc = Object.assign({}, fieldDoc, {
      _id: personId,
      person_id: personId,
      version: 1,
      created_at: now,
      updated_at: now,
      updated_by: source,
    });
    if (incomingSources.length > 0) doc.sources = incomingSources; // 新建时才写全；未传就不落空数组

    try {
      await db.collection(PERSONS).add(doc);
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      // 并发抢占：先确认是否别人刚插了同一个来源，能复用就复用
      for (const src of incomingSources) {
        const hits = await findBySource(db, src);
        if (hits.length > 0) {
          return updateExistingPerson(db, hits[0], fieldDoc, incomingSources, source, 'source:' + src.system + ':' + src.id);
        }
      }
      if (attempt >= 2 || explicitId) {
        return fail('CONFLICT', 'person_id 分配冲突，请重试');
      }
      personId = ''; // 重新取号
      continue;
    }

    const after = await getDoc(db, personId);
    if (!after) return fail('INTERNAL', '写入后回读失败');
    const bad = Object.keys(fieldDoc).filter((k) => !sameValue(after[k], fieldDoc[k]));
    if (bad.length > 0) return fail('INTERNAL', '回读不一致：' + bad.join(','));
    invalidateIndexCache();
    return { ok: true, person_id: personId, created: true, via: 'new', version: after.version, changed: Object.keys(fieldDoc) };
  }
}

async function exportPersons(db) {
  const rows = await readAll(db);
  return { ok: true, rows };
}

/* ---------------- getIndex（轻量索引，只读） ---------------- */

// 进程内索引缓存：{ at:<Date.now()>, generated_at:<ISO>, docs:[...] }
let _indexCache = null;

/** 写操作成功后调用：下一读必重算（跨容器仍有 60s TTL 兜底） */
function invalidateIndexCache() {
  _indexCache = null;
}

function asText(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  return String(v);
}

function asTextArray(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => typeof x === 'string');
}

/** 年份：可解析成有限数字就归一成数字（库里有 int 也有 '1930' 这种字符串），缺/坏 ⇒ 0（数据层 0 占位口径） */
function asYear(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 投影一行：字段顺序即 INDEX_FIELDS（含 v1.155 两个年份）；include_biehao 时追加 2 个 */
function projectIndexRow(doc, includeBiehao) {
  const row = {
    person_id: asText(doc.person_id || doc._id),
    name: asText(doc.name),
    // 2026-12-03：通称 / 享名（键序紧随 `name`，与 `INDEX_FIELDS` 同步；缺 ⇒ `''` 不省键）。
    renowned_name: asText(doc.renowned_name),
    /* **2026-11-15**：索引同时带两面 —— `*_cht` 给 xiai（繁体辨识/展示），
       旧 `family_name` / `given_name`（简体标识面）保留，供其它项目与兼容回落。 */
    family_name: asText(doc.family_name),
    given_name: asText(doc.given_name),
    family_name_cht: asText(doc.family_name_cht),
    given_name_cht: asText(doc.given_name_cht),
    courtesy_name: asText(doc.courtesy_name),
    art_name: asText(doc.art_name),
    zhaihao: asText(doc.zhaihao),
    // v1.155：两个年份供前端派生朝代（mature_year 优先、否则 birth_year）。
    // **S4-C**：`dynasty` 不再进索引投影（12 → 11；与 `INDEX_FIELDS` 同步）。
    birth_year: asYear(doc.birth_year),
    mature_year: asYear(doc.mature_year),
    tags: asTextArray(doc.tags),
    cbdb_id: asText(doc.cbdb_id),
  };
  if (includeBiehao) {
    row.biehao_text = asText(doc.biehao_text);
    row.zhaihao_alts = asTextArray(doc.zhaihao_alts);
  }
  return row;
}

/** 缓存命中则复用；否则整表按 1000 行/页扫一遍（当前 573 行 = 1 次查询） */
async function loadIndexDocs(db) {
  const now = Date.now();
  if (_indexCache && now - _indexCache.at < INDEX_TTL_MS && Array.isArray(_indexCache.docs)) {
    return _indexCache;
  }
  const docs = await readAll(db, { pageSize: INDEX_PAGE_SIZE });
  _indexCache = { at: now, generated_at: new Date(now).toISOString(), docs };
  return _indexCache;
}

/**
 * payload: { include_biehao?: boolean, since?: ISO }
 * 回包: { ok:true, generated_at, count, rows }
 * since 给定时只回 updated_at 严格晚于该时刻的行（无 updated_at 的行一律保留）。
 */
async function getIndex(db, payload) {
  const p = payload || {};
  const includeBiehao = p.include_biehao === true;

  let sinceMs = null;
  if (p.since !== undefined && p.since !== null && p.since !== '') {
    if (typeof p.since !== 'string') return fail('INVALID_ARG', 'since 必须是 ISO 时间字符串');
    const t = Date.parse(p.since);
    if (!Number.isFinite(t)) return fail('INVALID_ARG', 'since 不是合法时间');
    sinceMs = t;
  }

  const entry = await loadIndexDocs(db);
  let docs = entry.docs;
  if (sinceMs !== null) {
    docs = docs.filter((d) => {
      const t = Date.parse(d && d.updated_at);
      return Number.isFinite(t) ? t > sinceMs : true;
    });
  }
  const rows = docs.map((d) => projectIndexRow(d, includeBiehao));
  return { ok: true, generated_at: entry.generated_at, count: rows.length, rows };
}

module.exports = {
  WRITABLE_FIELDS,
  STRING_FIELDS,
  MODEL_FIELDS,
  INDEX_FIELDS,
  INDEX_EXTRA_FIELDS,
  ping,
  getPerson,
  listPersons,
  searchPersons,
  updatePersonFields,
  upsertPerson,
  exportPersons,
  getIndex,
  invalidateIndexCache,
  readAll,
};
