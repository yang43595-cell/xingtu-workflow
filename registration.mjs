import { activeStateDirectory, categoryPrefixPattern } from './config/brand.mjs';
import { executable, resolveCommandInvocation } from './config/machine.mjs';
import { categories, categoryOf, defaultCategory, triggerAdminFor } from './category.mjs';
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

import { activeSheets, allowUnprotectedWriteback, feishuProfile, shareTasksAcrossSheets, shareableSheets, sheets, workbookToken } from './config/workbook.mjs';
export { workbookToken };
export const triggerResults = {
  received: '收到', completed: '完成', queued: '已排队｜等待办理',
  waitingId: '等待星图任务ID｜补齐后自动办理', capacityStop: '已暂停｜页面满额重试已用完', lockStop: '已暂停｜回执写锁重试已用完',
  source: '办理中｜核对原片', customer: '办理中｜查重、建单或派单',
  enroll: '办理中｜达人报名', order: '办理中｜客户下单', upload: '办理中｜上传或核验视频',
  publish: '办理中｜核验投稿与回写', preheat: '等报名开放｜自动复查',
  dailyLimit: '今日抖音投稿已达上限｜次日10:00自动续发',
  pageRetry: '页面超时｜原单自动续办', capacity: '页面已满｜自动重试', lock: '回执写入繁忙｜自动重试',
  preview: '上传未就绪｜原单自动重试', recheck: '投稿结果待确认｜自动回读',
  feishuRetry: '飞书暂时不可用｜原单自动核验回写',
  ai: '待补资料｜填写是否含AI生成后重新触发', sourceError: '已暂停｜核对成片或下载结果',
  searchError: '已暂停｜任务查重或表单页面超时', browserError: '已暂停｜浏览器页面连接超时',
  expired: '已暂停｜招募已截止', insufficientBalance: '已暂停｜星图客户账户余额不足', customerError: '已暂停｜核对星图任务或派单',
  enrollError: '已暂停｜核对达人报名', orderError: '已暂停｜核对客户订单',
  uploadError: '已暂停｜核对上传页或同单原片', publishError: '待核对｜先查原单投稿回执',
  stopped: '已暂停｜查看后台异常原因', interrupted: '已中断｜需核对原单回执',
  submitted: '完成｜已投稿', rejected: '完成｜审核拒绝，原因见流程状态',
};
const resultValues = new Set(Object.values(triggerResults));
const republishCompleted = value => /^重传已完成（第 \d+ 版）$/.test(value ?? '');
export const isValidTriggerResult = value => resultValues.has(value) || republishCompleted(value) ||
  (typeof value === 'string' && /^(?:已暂停|卡审)｜[^\r\n]{1,90}$/.test(value));
export const finishedTrigger = value => republishCompleted(value) || [triggerResults.completed, triggerResults.submitted, triggerResults.rejected].includes(value);
export const claimedTrigger = value => isValidTriggerResult(value) && value !== triggerResults.waitingId && !finishedTrigger(value);
const workbookEndpoint = `/open-apis/sheets/v2/spreadsheets/${workbookToken}`;
const valuesEndpoint = `${workbookEndpoint}/values`;
export const originalSheet = sheets[defaultCategory] ?? Object.values(sheets)[0];
export const isTriggerSheet = sheetId => Object.hasOwn(activeSheets, sheetId);
const registrationColumns = 'A:U';

export function sameSheet(a, b) {
  return (a.sheetId ?? originalSheet) === (b.sheetId ?? originalSheet);
}

const execFeishu = promisify(execFile);
const cacheTtlMs = 60_000;
const headerCache = new Map();
const protectionCache = new Map();
const titlesCache = new Map();
let cachedBotId;

export function clearRegistrationCache() {
  headerCache.clear();
  protectionCache.clear();
  titlesCache.clear();
  cachedBotId = undefined;
}

function feishuArgs(method, endpoint, data, params) {
  const args = ['api', method, endpoint, '--as', 'bot'];
  if (feishuProfile) args.push('--profile', feishuProfile);
  if (data !== undefined) args.push('--data', JSON.stringify(data));
  if (params !== undefined) args.push('--params', JSON.stringify(params));
  return args;
}

const feishuTransientCode = 'XINGTU_FEISHU_TRANSIENT';
const transientFeishuDiagnostic = /\b(?:429|50[0234])\b|rate limit|too many requests|context deadline exceeded|i\/o timeout|\btimeout\b|"type"\s*:\s*"network"|API call failed|TLS handshake|socket hang up|connection reset|unexpected EOF|\bEOF\b|temporarily unavailable|service unavailable|bad gateway|gateway timeout|请求超时|请求频率|限流|服务暂不可用|网络异常/i;
const permanentFeishuDiagnostic = /\b(?:400|401|403|404)\b|permission denied|forbidden|invalid (?:argument|parameter|token)|access denied|无权限|权限不足|无效参数/i;

export function isTransientFeishuError(error) {
  for (let current = error; current; current = current.cause) {
    if (current.code === feishuTransientCode) return true;
  }
  return false;
}

function feishuFailure(error, response = '') {
  const diagnostic = [error?.stderr, error?.stdout, response].filter(Boolean).join('\n');
  const temporaryTransport = ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN'].includes(error?.code) ||
    error?.killed && error.signal === 'SIGTERM' || error?.code === 1 && !diagnostic.trim();
  if (!permanentFeishuDiagnostic.test(diagnostic) && (temporaryTransport || transientFeishuDiagnostic.test(diagnostic))) {
    return Object.assign(new Error('飞书星图登记表接口暂时不可用', { cause: error }), { code: feishuTransientCode });
  }
  return error;
}

function parseFeishuStdout(stdout) {
  const result = JSON.parse(stdout);
  if (!result.ok) throw feishuFailure(new Error('飞书星图登记表接口未成功返回'), stdout);
  return result.data;
}

function feishu(method, endpoint, data, params) {
  try {
    const call = resolveCommandInvocation(executable('feishu'), feishuArgs(method, endpoint, data, params));
    return parseFeishuStdout(execFileSync(call.file, call.args, {
      encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024, ...(call.shell ? { shell: true } : {}),
    }));
  } catch (error) {
    throw feishuFailure(error);
  }
}

async function feishuAsync(method, endpoint, data, params) {
  try {
    const call = resolveCommandInvocation(executable('feishu'), feishuArgs(method, endpoint, data, params));
    const { stdout } = await execFeishu(call.file, call.args, {
      encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024, ...(call.shell ? { shell: true } : {}),
    });
    return parseFeishuStdout(stdout);
  } catch (error) {
    throw feishuFailure(error);
  }
}

const prefixRegex = categoryPrefixPattern(categories);

export function registrationName(title) {
  return String(title ?? '').trim().replace(prefixRegex, '').replace(/\s+/g, ' ');
}

export function videoIdFrom(value) {
  if ((typeof value === 'number' && !Number.isSafeInteger(value)) || !/^\d+$/.test(String(value))) {
    throw new Error('飞书成片 ID 不是可核实的数字字符串');
  }
  return String(value);
}

function cellText(value) {
  if (Array.isArray(value) && value.every(segment => typeof segment?.text === 'string')) {
    return value.map(segment => segment.text).join('');
  }
  return value;
}

const withoutRepublishFeedback = value =>
  String(cellText(value) ?? '').trim().replace(/｜(?:重传已完成|重传未完成|重传待核对)[^｜]*$/, '').trim();

export function projectUnifiedLifecycleCell(rawValue) {
  const text = withoutRepublishFeedback(rawValue);
  if (!text) return { status: '', result: '' };
  if (isPostedPublicationStatus(text)) return { status: text, result: triggerResults.submitted };
  if (isRejectedPublicationStatus(text)) return { status: text, result: triggerResults.rejected };
  if (text === '待发布') return { status: '待发布', result: triggerResults.publish };
  if (text.startsWith('待发布｜')) {
    const sub = text.slice('待发布｜'.length).trim();
    if (sub === '今日抖音投稿已达上限，次日10:00自动续发' || sub === '今日投稿达上限，次日10:00自动续发') {
      return { status: '待发布', result: triggerResults.dailyLimit };
    }
    return { status: '待发布', result: isValidTriggerResult(sub) ? sub : triggerResults.publish };
  }
  if (isValidTriggerResult(text)) return { status: '', result: text };
  return { status: text, result: '' };
}

export function formatUnifiedLifecycleCell(currentStatus, result) {
  if (result === triggerResults.submitted || result === triggerResults.completed) {
    return isPostedPublicationStatus(currentStatus) ? currentStatus : '已投稿';
  }
  if (result === triggerResults.rejected) {
    return isRejectedPublicationStatus(currentStatus) ? currentStatus : '被拒绝（请核对平台拒审原因）';
  }
  if (currentStatus === '待发布') {
    return result === triggerResults.publish ? '待发布' : `待发布｜${result}`;
  }
  return result;
}

export function parseRegistrationTable(values, fallbackCategory = defaultCategory) {
  const [columns = [], ...rows] = values ?? [];
  const statusIndex = columns.findIndex(name => ['流程状态', '是否完成'].includes(name));
  const unifiedStatus = columns.indexOf('触发结果') < 0;
  const modeIndex = columns.indexOf('发布形式');
  const taskIndex = columns.indexOf('星图任务 ID');
  const orderIndex = columns.indexOf('抖音订单 ID');
  const titleIndex = columns.indexOf('指定标题');
  const aiIndex = columns.indexOf('是否含AI生成');
  const republishIndex = columns.indexOf('重新发布');
  const columnLetter = index => index < 0 ? undefined : String.fromCharCode(65 + index);
  const idIndex = columns.findIndex(name => ['id', '成片 ID', '红魔方成片 ID'].includes(name));
  const nameIndex = columns.findIndex(name => ['名称', '成片名称'].includes(name));
  const categoryIndex = columns.indexOf('品类');
  if (idIndex < 0 || nameIndex < 0 || statusIndex < 0 ||
      modeIndex >= 0 && (taskIndex < 0 || orderIndex < 0)) {
    throw new Error('飞书登记表成片 ID、名称或流程状态列已变化');
  }
  return {
    statusColumn: columnLetter(statusIndex),
    taskColumn: columnLetter(taskIndex),
    orderColumn: columnLetter(orderIndex),
    rows: rows.flatMap((row, index) => {
      const rawName = cellText(row?.[nameIndex]);
      const hasName = typeof rawName === 'string' ? Boolean(rawName.trim()) : Boolean(String(rawName ?? '').trim());
      const videoId = typeof row?.[idIndex] === 'string' ? row[idIndex].trim() : row?.[idIndex];
      const hasNumericVideoId = /^\d+$/.test(String(videoId ?? '').trim());
      const republishAction = String(cellText(row?.[republishIndex]) ?? '').trim();
      if (!hasName && !hasNumericVideoId && !republishAction) return [];
      const name = hasName ? (typeof rawName === 'string' ? rawName : String(rawName)) : '';
      const sequence = row[0];
      const category = categoryIndex < 0 ? fallbackCategory : String(cellText(row[categoryIndex]) ?? '').trim();
      const publicationMode = modeIndex >= 0 ? String(row[modeIndex] ?? '').trim() : '创建星图';
      const rawStatusCell = row[statusIndex] || '';
      const projected = unifiedStatus ? projectUnifiedLifecycleCell(rawStatusCell) : { status: rawStatusCell };
      return [{ row: index + 2, sequence, videoId, name, category, publicationMode, status: projected.status,
        ...(unifiedStatus ? { unifiedResult: projected.result, unifiedStatus: true } : {}),
        taskId: typeof row[taskIndex] === 'string' ? row[taskIndex].trim() : row[taskIndex],
        orderId: typeof row[orderIndex] === 'string' ? row[orderIndex].trim() : row[orderIndex], specifiedTitle: cellText(row[titleIndex]) ?? '',
        aiGenerated: String(cellText(row[aiIndex]) ?? '').trim() || '否' }];
    }),
  };
}

function rememberHeader(sheetId, header) {
  if (Array.isArray(header) && header.length) {
    headerCache.set(sheetId, { header, expiresAt: Date.now() + cacheTtlMs });
  }
  return header;
}

function cachedHeader(sheetId) {
  const cached = headerCache.get(sheetId);
  return cached && cached.expiresAt > Date.now() ? cached.header : null;
}

function readValues(range, sheetId = originalSheet) {
  const values = feishu('GET', `${valuesEndpoint}/${sheetId}!${range}`).valueRange?.values;
  if (range === registrationColumns || range === 'A1:U1') rememberHeader(sheetId, values?.[0]);
  return values;
}

async function readValuesAsync(range, sheetId = originalSheet) {
  const data = await feishuAsync('GET', `${valuesEndpoint}/${sheetId}!${range}`);
  const values = data.valueRange?.values;
  if (range === registrationColumns || range === 'A1:U1') rememberHeader(sheetId, values?.[0]);
  return values;
}

function readHeader(sheetId = originalSheet) {
  return cachedHeader(sheetId) ?? readValues('A1:U1', sheetId)?.[0];
}

async function readHeaderAsync(sheetId = originalSheet) {
  return cachedHeader(sheetId) ?? (await readValuesAsync('A1:U1', sheetId))?.[0];
}

function withDefaultSheetCategory(rows, sheetId) {
  const defaultCategory = activeSheets[sheetId];
  return rows.map(row => ({
    ...row,
    sheetId,
    ...(defaultCategory && !row.category ? { category: defaultCategory } : {}),
  }));
}

function readRegistrationTable(sheetId = originalSheet) {
  const sheetCategory = activeSheets[sheetId] ?? defaultCategory;
  const table = parseRegistrationTable(readValues(registrationColumns, sheetId), sheetCategory);
  return { ...table, rows: withDefaultSheetCategory(table.rows, sheetId) };
}

async function readRegistrationTableAsync(sheetId = originalSheet) {
  const sheetCategory = activeSheets[sheetId] ?? defaultCategory;
  const table = parseRegistrationTable(await readValuesAsync(registrationColumns, sheetId), sheetCategory);
  return { ...table, rows: withDefaultSheetCategory(table.rows, sheetId) };
}

export function readRegistration(sheetId) {
  return readRegistrationTable(sheetId).rows;
}

export async function readRegistrationAsync(sheetId) {
  return (await readRegistrationTableAsync(sheetId)).rows;
}

function triggerColumns(header) {
  const checkbox = header?.indexOf('启动星图') ?? -1;
  const legacyResult = header?.indexOf('触发结果') ?? -1;
  const status = header?.findIndex(name => ['流程状态', '是否完成'].includes(name)) ?? -1;
  const result = legacyResult >= 0 ? legacyResult : status;
  if (checkbox < 0 || result < 0) throw new Error('飞书登记表触发区表头待核对');
  return { checkbox, result, unified: legacyResult < 0 };
}

export function parseSheetTriggers(sheetIds, valueRanges) {
  return sheetIds.flatMap(sheetId => {
    const values = valueRanges.find(item => item.range.split('!')[0] === sheetId)?.values;
    rememberHeader(sheetId, values?.[0]);
    const { checkbox, result, unified } = triggerColumns(values?.[0]);
    const defaultCategory = activeSheets[sheetId];
    const republishIndex = values[0].indexOf('重新发布');
    return parseRegistrationTable(values, defaultCategory ?? undefined).rows.map(entry => {
      const cells = values[entry.row - 1];
      const checked = [1, '1', true].includes(cells[checkbox]);
      return {
        ...entry,
        ...(defaultCategory && !entry.category ? { category: defaultCategory } : {}),
        sheetId,
        checked,
        result: unified ? entry.unifiedResult : cells[result],
        resultIndex: result,
        republishAction: String(cellText(cells[republishIndex]) ?? '').trim(),
        republishIndex,
        unifiedStatus: unified,
      };
    });
  });
}

export function readSheetTriggers() {
  const sheetIds = Object.keys(activeSheets);
  const ranges = sheetIds.map(id => id + '!' + registrationColumns).join(',');
  const { valueRanges } = feishu('GET', workbookEndpoint + '/values_batch_get', undefined, { ranges });
  return parseSheetTriggers(sheetIds, valueRanges);
}

export async function readSheetTriggersAsync() {
  const sheetIds = Object.keys(activeSheets);
  const ranges = sheetIds.map(id => id + '!' + registrationColumns).join(',');
  const { valueRanges } = await feishuAsync('GET', workbookEndpoint + '/values_batch_get', undefined, { ranges });
  return parseSheetTriggers(sheetIds, valueRanges);
}

function republishCell(row, sheetId, header) {
  const index = header?.indexOf('重新发布') ?? -1;
  if (index < 0) throw new Error('飞书登记表缺少「重新发布」列');
  const cell = String.fromCharCode(65 + index) + row;
  return { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [['']] } };
}

export function clearRepublishAction(row, sheetId = originalSheet, request = feishu) {
  request('PUT', valuesEndpoint, republishCell(row, sheetId, readHeader(sheetId)));
}

export async function clearRepublishActionAsync(row, sheetId = originalSheet, request = feishuAsync) {
  await request('PUT', valuesEndpoint, republishCell(row, sheetId, await readHeaderAsync(sheetId)));
}

export function writeRepublishFeedback(entry, message) {
  const { sheetId, row } = entry;
  const { result, unified } = triggerColumns(readHeader(sheetId));
  const cell = String.fromCharCode(65 + result) + row;
  const range = `${sheetId}!${cell}:${cell}`;
  let value = message;
  if (unified) {
    const data = feishu('GET', `${valuesEndpoint}/${range}`);
    const current = withoutRepublishFeedback(data.valueRange?.values?.[0]?.[0]);
    value = `${current}｜${message}`;
  }
  feishu('PUT', valuesEndpoint, { valueRange: { range, values: [[value]] } });
}

export function writeSheetTrigger(row, result, sheetId = originalSheet) {
  if (!isValidTriggerResult(result)) throw new Error('无法识别的触发结果');
  const { result: colIndex, unified } = triggerColumns(readHeader(sheetId));
  const column = String.fromCharCode(65 + colIndex);
  const range = `${sheetId}!${column}${row}:${column}${row}`;
  let cellValue = result;
  if (unified) {
    const currentRaw = feishu('GET', `${valuesEndpoint}/${range}`).valueRange?.values?.[0]?.[0] ?? '';
    cellValue = formatUnifiedLifecycleCell(projectUnifiedLifecycleCell(currentRaw).status, result);
  }
  feishu('PUT', valuesEndpoint, { valueRange: { range, values: [[cellValue]] } });
}

export async function writeSheetTriggerAsync(row, result, sheetId = originalSheet) {
  if (!isValidTriggerResult(result)) throw new Error('无法识别的触发结果');
  const { result: colIndex, unified } = triggerColumns(await readHeaderAsync(sheetId));
  const column = String.fromCharCode(65 + colIndex);
  const range = `${sheetId}!${column}${row}:${column}${row}`;
  let cellValue = result;
  if (unified) {
    const currentRaw = (await feishuAsync('GET', `${valuesEndpoint}/${range}`))?.valueRange?.values?.[0]?.[0] ?? '';
    cellValue = formatUnifiedLifecycleCell(projectUnifiedLifecycleCell(currentRaw).status, result);
  }
  await feishuAsync('PUT', valuesEndpoint, { valueRange: { range, values: [[cellValue]] } });
}

function buildProgressRanges(changes) {
  return changes.map(({ row, result }) => {
    if (!isValidTriggerResult(result) || !Number.isInteger(row.resultIndex) || row.resultIndex < 0 ||
        !Object.hasOwn(activeSheets, row.sheetId)) throw new Error('无法核对待更新的飞书进度列');
    const cell = String.fromCharCode(65 + row.resultIndex) + row.row;
    const cellValue = row.unifiedStatus ? formatUnifiedLifecycleCell(row.status, result) : result;
    return { range: row.sheetId + '!' + cell + ':' + cell, values: [[cellValue]] };
  });
}

// Rows in a scheduling snapshot carry the result column from that same sheet header.
export function writeProgressBatch(changes) {
  const valueRanges = buildProgressRanges(changes);
  if (valueRanges.length) feishu('POST', workbookEndpoint + '/values_batch_update', { valueRanges });
}

export async function writeProgressBatchAsync(changes) {
  const valueRanges = buildProgressRanges(changes);
  if (valueRanges.length) await feishuAsync('POST', workbookEndpoint + '/values_batch_update', { valueRanges });
}

function requiredWritebackColumns(header) {
  const { result } = triggerColumns(header);
  const statusIndex = header?.findIndex(name => ['流程状态', '是否完成'].includes(name)) ?? -1;
  const orderIndex = header?.indexOf('抖音订单 ID') ?? -1;
  const screenshotIndex = header?.findIndex(name => ['卡审截图', '驳回截图'].includes(name)) ?? -1;
  if (statusIndex < 0) throw new Error('飞书登记表缺少流程状态列');
  return [...new Set([orderIndex, statusIndex, result, screenshotIndex].filter(index => index >= 0))].map(index => index + 1);
}

function matchingProtectedRanges(ranges, requiredCols) {
  const coversCol = (col, { dimension }) => dimension?.majorDimension === 'COLUMNS' &&
    dimension.startIndex <= col && dimension.endIndex >= col;
  const selected = new Map();
  for (const col of requiredCols) {
    const hit = ranges.find(range => range?.protectId && coversCol(col, range));
    if (!hit) return null;
    selected.set(hit.protectId, hit);
  }
  return [...selected.values()];
}

function validateProtectedEditors(rules, requiredCols, owner, botId, admin) {
  if (!owner) return false;
  const coversCol = (col, { dimension }) => dimension?.majorDimension === 'COLUMNS' &&
    dimension.startIndex <= col && dimension.endIndex >= col;
  if (!requiredCols.every(col => rules.some(rule => rule && coversCol(col, rule)))) return false;
  let needsAdminPermCheck = false;
  for (const rule of rules) {
    const otherEditors = (rule.editors?.users ?? []).filter(user => user.memberId !== owner);
    if (!otherEditors.length) continue;
    if (!botId || otherEditors.some(user => user.memberType !== 'openId')) return false;
    const humans = otherEditors.filter(user => user.memberId !== botId);
    if (!humans.length) continue;
    if (!admin || humans.some(user => user.memberId !== admin)) return false;
    needsAdminPermCheck = true;
  }
  return { ok: true, needsAdminPermCheck };
}

export function readTriggerProtection(sheetId = originalSheet) {
  const cached = protectionCache.get(sheetId);
  if (cached && cached.expiresAt > Date.now()) return true;
  const meta = feishu('GET', `${workbookEndpoint}/metainfo`, undefined, { extFields: 'protectedRange', user_id_type: 'open_id' });
  const sheet = meta.sheets?.find(item => item.sheetId === sheetId);
  if (!sheet) return false;
  const requiredCols = requiredWritebackColumns(readHeader(sheetId));
  const ranges = sheet.protectedRange ?? [];
  if (allowUnprotectedWriteback && !ranges.length) return true;
  const selected = matchingProtectedRanges(ranges, requiredCols);
  if (!selected) return false;
  const protectIds = selected.map(item => item.protectId).join(',');
  const details = feishu('GET', `${workbookEndpoint}/protected_range_batch_get`, undefined, { protectIds, memberType: 'openId' });
  const rules = selected.map(item => details.protectedRanges?.find(rule => rule.protectId === item.protectId)).filter(Boolean);
  if (rules.length !== selected.length) return false;
  const owner = meta.properties?.ownerUserID;
  const needsBot = rules.some(rule => (rule.editors?.users ?? []).some(user => user.memberId !== owner));
  if (needsBot && !cachedBotId) {
    const bot = feishu('GET', '/open-apis/bot/v3/info/');
    cachedBotId = bot?.bot?.open_id ?? bot?.open_id;
  }
  const admin = triggerAdminFor(activeSheets[sheetId]);
  const checkResult = validateProtectedEditors(rules, requiredCols, owner, cachedBotId, admin);
  if (!checkResult) return false;
  if (!checkResult.needsAdminPermCheck) {
    protectionCache.set(sheetId, { expiresAt: Date.now() + cacheTtlMs });
    return true;
  }
  const members = feishu('GET', '/open-apis/drive/v1/permissions/' + workbookToken + '/members',
    undefined, { type: 'sheet' });
  const allowed = members.items?.some(member =>
    member.member_type === 'openid' && member.member_id === admin && member.perm === 'full_access') === true;
  if (allowed) protectionCache.set(sheetId, { expiresAt: Date.now() + cacheTtlMs });
  return allowed;
}

export async function readTriggerProtectionAsync(sheetId = originalSheet) {
  const cached = protectionCache.get(sheetId);
  if (cached && cached.expiresAt > Date.now()) return true;
  const [meta, header] = await Promise.all([
    feishuAsync('GET', `${workbookEndpoint}/metainfo`, undefined, { extFields: 'protectedRange', user_id_type: 'open_id' }),
    readHeaderAsync(sheetId),
  ]);
  const sheet = meta.sheets?.find(item => item.sheetId === sheetId);
  if (!sheet) return false;
  const requiredCols = requiredWritebackColumns(header);
  const ranges = sheet.protectedRange ?? [];
  if (allowUnprotectedWriteback && !ranges.length) return true;
  const selected = matchingProtectedRanges(ranges, requiredCols);
  if (!selected) return false;
  const protectIds = selected.map(item => item.protectId).join(',');
  const details = await feishuAsync('GET', `${workbookEndpoint}/protected_range_batch_get`, undefined, { protectIds, memberType: 'openId' });
  const rules = selected.map(item => details.protectedRanges?.find(rule => rule.protectId === item.protectId)).filter(Boolean);
  if (rules.length !== selected.length) return false;
  const owner = meta.properties?.ownerUserID;
  const needsBot = rules.some(rule => (rule.editors?.users ?? []).some(user => user.memberId !== owner));
  if (needsBot && !cachedBotId) {
    const bot = await feishuAsync('GET', '/open-apis/bot/v3/info/');
    cachedBotId = bot?.bot?.open_id ?? bot?.open_id;
  }
  const admin = triggerAdminFor(activeSheets[sheetId]);
  const checkResult = validateProtectedEditors(rules, requiredCols, owner, cachedBotId, admin);
  if (!checkResult) return false;
  if (!checkResult.needsAdminPermCheck) {
    protectionCache.set(sheetId, { expiresAt: Date.now() + cacheTtlMs });
    return true;
  }
  const members = await feishuAsync('GET', '/open-apis/drive/v1/permissions/' + workbookToken + '/members',
    undefined, { type: 'sheet' });
  const allowed = members.items?.some(member =>
    member.member_type === 'openid' && member.member_id === admin && member.perm === 'full_access') === true;
  if (allowed) protectionCache.set(sheetId, { expiresAt: Date.now() + cacheTtlMs });
  return allowed;
}

function parseVideoTitleRows(meta, fetchRows, category) {
  const sheetsList = meta.sheets ?? [];
  const matches = sheetsList.filter(sheet => sheet.title === '标题表');
  const candidates = matches.length ? matches : sheetsList.filter(sheet => sheet.title === 'Sheet2');
  if (candidates.length !== 1) throw new Error('飞书登记表没有唯一的标题库');
  const [titleSheet] = candidates;
  return { titleSheet, parse(rows) {
    const headers = rows?.[0] ?? [];
    const names = titleSheet.title === 'Sheet2' && category === defaultCategory
      ? ['标题终版', '标题', category + '标题']
      : [category + '标题'];
    const column = headers.findIndex(header => names.includes(header?.trim()));
    if (column < 0) throw new Error(`标题库缺少「${category}标题」列`);
    const unique = new Map();
    for (const [index, row] of rows.slice(1).entries()) {
      const value = cellText(row?.[column]);
      const title = typeof value === 'string' ? value.trim() : '';
      if (title.length && title.length <= 1000 && !unique.has(title)) {
        unique.set(title, { title, sheet: titleSheet.title, row: index + 2 });
      }
    }
    if (!unique.size) throw new Error(`请填写指定标题或补充「${category}标题」列的文案`);
    return [...unique.values()];
  } };
}

export function readVideoTitles(category = defaultCategory, request = feishu) {
  if (request === feishu) {
    const cached = titlesCache.get(category);
    if (cached && cached.expiresAt > Date.now()) return cached.pool;
  }
  const meta = request('GET', `${workbookEndpoint}/metainfo`);
  const { titleSheet, parse } = parseVideoTitleRows(meta, request, category);
  const rows = request('GET', `${valuesEndpoint}/${titleSheet.sheetId}!A:Z`).valueRange?.values;
  const pool = parse(rows);
  if (request === feishu) titlesCache.set(category, { pool, expiresAt: Date.now() + cacheTtlMs });
  return pool;
}

export async function readVideoTitlesAsync(category = defaultCategory, request = feishuAsync) {
  if (request === feishuAsync) {
    const cached = titlesCache.get(category);
    if (cached && cached.expiresAt > Date.now()) return cached.pool;
  }
  const meta = await request('GET', `${workbookEndpoint}/metainfo`);
  const { titleSheet, parse } = parseVideoTitleRows(meta, request, category);
  const rows = (await request('GET', `${valuesEndpoint}/${titleSheet.sheetId}!A:Z`))?.valueRange?.values;
  const pool = parse(rows);
  if (request === feishuAsync) titlesCache.set(category, { pool, expiresAt: Date.now() + cacheTtlMs });
  return pool;
}

export function findSameRegistration(rows, identity) {
  const expectedName = identity.name ?? '';
  const expectedVideoId = String(identity.videoId ?? '').trim();
  let matches = rows.filter(row => sameSheet(row, identity) && row.sequence === identity.sequence &&
    String(row.videoId).trim() === expectedVideoId && (row.name ?? '') === expectedName);
  if (matches.length === 0 && identity.sequence === null) {
    matches = rows.filter(row => sameSheet(row, identity) && row.sequence !== null &&
      String(row.videoId).trim() === expectedVideoId && (row.name ?? '') === expectedName);
  }
  if (matches.length !== 1) {
    throw new Error('飞书行身份已变化或重复，请先核对该条素材的登记记录');
  }
  const [entry] = matches;
  if (entry.sheetId && entry.sheetId !== originalSheet && entry.category !== activeSheets[entry.sheetId]) {
    throw new Error('登记品类与投放子表不符');
  }
  if (categoryOf(entry) !== categoryOf(identity)) throw new Error('飞书品类已变化，请核对该条登记记录');
  const mode = identity.publicationMode ?? '创建星图';
  if ((entry.publicationMode ?? '创建星图') !== mode || mode === '已有星图' && entry.taskId !== identity.taskId) {
    throw new Error('飞书发布形式或已有星图任务 ID 已变化，请先核对该条登记记录');
  }
  return entry;
}

// Only change the name of a uniquely identified registration in an active trigger sheet.
export function correctEyeSourceName(identity, name) {
  const sheetId = identity.sheetId ?? originalSheet;
  if (!isTriggerSheet(sheetId) || identity.category !== activeSheets[sheetId] || typeof name !== 'string' || !name.trim()) {
    throw new Error('仅受管投放表登记允许按已核实的原片名称校正');
  }
  const values = readValues(registrationColumns, sheetId);
  const { rows: parsed } = parseRegistrationTable(values, activeSheets[sheetId]);
  const rows = withDefaultSheetCategory(parsed, sheetId);
  const sameId = rows.filter(row => String(row.videoId) === identity.videoId);
  const activeSameId = sameId.filter(row => row.sequence === identity.sequence || !isRejectedPublicationStatus(row.status));
  if (activeSameId.length !== 1) throw new Error('飞书中成片 ID 不唯一，不能自动校正名称');
  const row = activeSameId[0];
  const expected = { ...identity, sheetId, name: row.name ?? '' };
  findSameRegistration(rows, expected);
  if (![identity.name ?? '', name].includes(row.name ?? '')) throw new Error('飞书名称已被其他人修改，暂停校正');
  if ((row.name ?? '') !== name) {
    const index = values[0].findIndex(value => ['名称', '成片名称'].includes(value));
    if (index < 0 || index >= 26) throw new Error('无法定位飞书成片名称列');
    const cell = `${String.fromCharCode(65 + index)}${row.row}`;
    feishu('PUT', valuesEndpoint, { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [[name]] } });
  }
  return verifyWrite(() => findSameRegistration(readRegistration(sheetId), { ...identity, sheetId, name }),
    entry => entry.name === name, '原片名称未按预期写入飞书');
}

export async function correctEyeSourceNameAsync(identity, name) {
  const sheetId = identity.sheetId ?? originalSheet;
  if (!isTriggerSheet(sheetId) || identity.category !== activeSheets[sheetId] || typeof name !== 'string' || !name.trim()) {
    throw new Error('仅受管投放表登记允许按已核实的原片名称校正');
  }
  const values = await readValuesAsync(registrationColumns, sheetId);
  const { rows: parsed } = parseRegistrationTable(values, activeSheets[sheetId]);
  const rows = withDefaultSheetCategory(parsed, sheetId);
  const sameId = rows.filter(row => String(row.videoId) === identity.videoId);
  const activeSameId = sameId.filter(row => row.sequence === identity.sequence || !isRejectedPublicationStatus(row.status));
  if (activeSameId.length !== 1) throw new Error('飞书中成片 ID 不唯一，不能自动校正名称');
  const row = activeSameId[0];
  const expected = { ...identity, sheetId, name: row.name ?? '' };
  findSameRegistration(rows, expected);
  if (![identity.name ?? '', name].includes(row.name ?? '')) throw new Error('飞书名称已被其他人修改，暂停校正');
  if ((row.name ?? '') !== name) {
    const index = values[0].findIndex(value => ['名称', '成片名称'].includes(value));
    if (index < 0 || index >= 26) throw new Error('无法定位飞书成片名称列');
    const cell = `${String.fromCharCode(65 + index)}${row.row}`;
    await feishuAsync('PUT', valuesEndpoint, { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [[name]] } });
  }
  return verifyWriteAsync(async () => findSameRegistration(await readRegistrationAsync(sheetId), { ...identity, sheetId, name }),
    entry => entry.name === name, '原片名称未按预期写入飞书');
}

export async function correctSourceVideoIdAsync(identity, newVideoId) {
  const sheetId = identity.sheetId ?? originalSheet;
  if (!isTriggerSheet(sheetId) || !/^\d+$/.test(String(newVideoId ?? '').trim())) {
    throw new Error('需要受管投放表与完整的数字成片 ID');
  }
  const cleanId = String(newVideoId).trim();
  const values = await readValuesAsync(registrationColumns, sheetId);
  const { rows: parsed } = parseRegistrationTable(values, activeSheets[sheetId]);
  const rows = withDefaultSheetCategory(parsed, sheetId);
  if (rows.some(row => String(row.videoId) === cleanId)) {
    throw new Error(`成片 ID ${cleanId} 在本表已存在，不能自动替换`);
  }
  const entry = findSameRegistration(rows, identity);
  if (entry.status || entry.orderId) throw new Error('已有订单或流程状态的行不能自动替换成片 ID');
  const index = values[0].findIndex(value => ['成片 ID', '红魔方成片 ID'].includes(value));
  if (index < 0 || index >= 26) throw new Error('无法定位飞书红魔方成片 ID 列');
  const cell = `${String.fromCharCode(65 + index)}${entry.row}`;
  await feishuAsync('PUT', valuesEndpoint, { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [[Number(cleanId)]] } });
  return verifyWriteAsync(async () => findSameRegistration(await readRegistrationAsync(sheetId), { ...identity, videoId: cleanId }),
    row => String(row.videoId) === cleanId, '红魔方成片 ID 未按预期写入飞书');
}

export async function clearOccupiedTaskIdAsync(identity, targetRow) {
  const sheetId = identity.sheetId ?? originalSheet;
  const table = await readRegistrationTableAsync(sheetId);
  if (!table.taskColumn) throw new Error('无法定位飞书星图任务 ID 列');
  const entry = targetRow
    ? table.rows.find(row => row.row === targetRow && String(row.videoId) === String(identity.videoId))
    : findSameRegistration(table.rows, identity);
  if (!entry) throw new Error('未定位待清理重复任务 ID 的登记行');
  if (entry.status || entry.orderId) throw new Error('已有订单或流程状态的行不能清空任务 ID');
  const header = await readHeaderAsync(sheetId);
  const resultColumn = String.fromCharCode(65 + triggerColumns(header).result);
  const taskCell = `${table.taskColumn}${entry.row}`;
  const resultCell = `${resultColumn}${entry.row}`;
  await feishuAsync('POST', workbookEndpoint + '/values_batch_update', {
    valueRanges: [
      { range: `${sheetId}!${taskCell}:${taskCell}`, values: [['']] },
      { range: `${sheetId}!${resultCell}:${resultCell}`, values: [[triggerResults.waitingId]] },
    ],
  });
  return verifyWriteAsync(async () => (await readRegistrationAsync(sheetId)).find(row => row.row === entry.row),
    row => !row?.taskId, '重复星图任务 ID 未在飞书清空');
}

export function waitsForTaskId(row) {
  return !row.status && ['', '已有星图'].includes(row.publicationMode) && !row.taskId;
}

const localLedgerDir = activeStateDirectory;

function historicallyUsedTasksByCategory() {
  const used = new Map();
  const add = (cat, tid) => {
    if (!cat || !tid) return;
    if (!used.has(cat)) used.set(cat, new Set());
    used.get(cat).add(String(tid));
  };
  try {
    const hot = JSON.parse(readFileSync(`${localLedgerDir}/receipt.json`, 'utf8'));
    for (const rec of [...(hot.completed ?? []), ...(hot.inProgress ?? [])]) {
      const tid = rec?.identity?.taskId ?? rec?.receipts?.['task-published']?.taskId ?? rec?.receipts?.assigned?.taskId;
      if (tid) add(rec?.identity?.category, tid);
    }
  } catch {}
  try {
    const archive = readFileSync(`${localLedgerDir}/receipt-archive.jsonl`, 'utf8');
    for (const line of archive.split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        const tid = rec?.identity?.taskId ?? rec?.receipts?.['task-published']?.taskId ?? rec?.receipts?.assigned?.taskId;
        if (tid) add(rec?.identity?.category, tid);
      } catch {}
    }
  } catch {}
  return used;
}

// Allocate one slot per task and category. Include unfilled rows so a task can arrive before its video.
export function sharedTaskSlot(values, category, taskId, usedTaskIds) {
  const [header, ...rows] = values;
  function column(label) {
    const index = header.indexOf(label);
    if (index < 0) throw new Error('同步任务 ID 缺少表头：' + label);
    return index;
  }
  const mode = column('发布形式'), task = column('星图任务 ID');
  const order = column('抖音订单 ID'), status = column('流程状态');
  const product = header.indexOf('品类');
  const name = column('成片名称'), video = column('红魔方成片 ID');
  const result = header.indexOf('触发结果');
  if (rows.some(row => row[task] === taskId) || usedTaskIds?.has(String(taskId))) return null;
  const emptyOrWaitingStatus = row => {
    if (result >= 0) return !row[status] && (!row[result] || row[result] === triggerResults.waitingId);
    const projected = projectUnifiedLifecycleCell(row[status]);
    return !projected.status && (!projected.result || projected.result === triggerResults.waitingId);
  };
  const eligible = row => (product < 0 || !row[product] || cellText(row[product]) === category) &&
    !row[task] && !row[order] && emptyOrWaitingStatus(row) && (!row[mode] || row[mode] === '已有星图');
  let index = rows.findIndex(row => eligible(row) && (row[name] || row[video] || row[mode]));
  if (index < 0) index = rows.findIndex(eligible);
  if (index < 0) throw new Error(category + '投放表没有可同步的位置');
  return { row: index + 2, mode, task, product, fillCategory: product >= 0 && !rows[index][product] };
}

function readBatchRanges(ranges) {
  const { valueRanges } = feishu('GET', workbookEndpoint + '/values_batch_get', undefined, { ranges: ranges.join(',') });
  return new Map(valueRanges.map(item => [item.range.split('!')[0], item.values]));
}

async function readBatchRangesAsync(ranges) {
  const { valueRanges } = await feishuAsync('GET', workbookEndpoint + '/values_batch_get', undefined, { ranges: ranges.join(',') });
  return new Map(valueRanges.map(item => [item.range.split('!')[0], item.values]));
}

function verifyWrite(read, matches, errorMessage) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const values = read();
    if (matches(values)) return values;
  }
  throw new Error(errorMessage);
}

async function verifyWriteAsync(read, matches, errorMessage) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const values = await read();
    if (matches(values)) return values;
  }
  throw new Error(errorMessage);
}

function buildShareAssignments(identity, taskId, tables, usedByCategory) {
  const targets = shareTasksAcrossSheets
    ? Object.entries(shareableSheets).filter(([sheet]) => sheet !== (identity.sheetId ?? originalSheet))
    : [];
  const assignments = targets.flatMap(([sheet, category]) => {
    const table = tables.get(sheet);
    if (!table?.length) throw new Error(category + '投放表没有返回登记区');
    const slot = sharedTaskSlot(table, category, taskId, usedByCategory?.get(category));
    return slot ? [{ sheet, category, slot }] : [];
  });
  const valueRanges = assignments.flatMap(({ sheet, category, slot }) => {
    const fields = [[slot.mode, '已有星图'], [slot.task, taskId]];
    if (slot.fillCategory && slot.product >= 0) fields.push([slot.product, category]);
    return fields.map(([column, value]) => {
      const cell = String.fromCharCode(65 + column) + slot.row;
      return { range: sheet + '!' + cell + ':' + cell, values: [[value]] };
    });
  });
  const verifyRanges = assignments.map(({ sheet, slot }) => sheet + '!A' + slot.row + ':U' + slot.row);
  const matches = checks => assignments.every(({ sheet, category, slot }) => {
    const row = checks.get(sheet)?.[0];
    return row?.[slot.task] === taskId && row[slot.mode] === '已有星图' && (slot.product < 0 || cellText(row[slot.product]) === category);
  });
  return { assignments, valueRanges, verifyRanges, matches };
}

const sheetListEndpoint = `/open-apis/sheets/v3/spreadsheets/${workbookToken}/sheets/query`;

// Open-ended ranges omit trailing blank rows, including freshly added rows.
export function shareRanges(targets, { sheets }) {
  return targets.map(([id, category]) => {
    const count = sheets?.find(sheet => sheet.sheet_id === id)?.grid_properties?.row_count;
    if (!Number.isSafeInteger(count) || count < 2) throw new Error(category + '投放表行数无法确认');
    return id + '!A1:U' + count;
  });
}

function shareCreatedTask(identity, taskId) {
  if (!shareTasksAcrossSheets) return;
  const targets = Object.entries(shareableSheets)
    .filter(([sheet]) => sheet !== (identity.sheetId ?? originalSheet));
  if (!targets.length) return;
  const tables = readBatchRanges(shareRanges(targets, feishu('GET', sheetListEndpoint)));
  const { assignments, valueRanges, verifyRanges, matches } = buildShareAssignments(identity, taskId, tables, historicallyUsedTasksByCategory());
  if (!assignments.length) return;
  feishu('POST', workbookEndpoint + '/values_batch_update', { valueRanges });
  verifyWrite(() => readBatchRanges(verifyRanges), matches, '跨表同步任务 ID 未通过回读');
}

async function shareCreatedTaskAsync(identity, taskId) {
  if (!shareTasksAcrossSheets) return;
  const targets = Object.entries(shareableSheets)
    .filter(([sheet]) => sheet !== (identity.sheetId ?? originalSheet));
  if (!targets.length) return;
  const tables = await readBatchRangesAsync(shareRanges(targets, await feishuAsync('GET', sheetListEndpoint)));
  const { assignments, valueRanges, verifyRanges, matches } = buildShareAssignments(identity, taskId, tables, historicallyUsedTasksByCategory());
  if (!assignments.length) return;
  await feishuAsync('POST', workbookEndpoint + '/values_batch_update', { valueRanges });
  await verifyWriteAsync(() => readBatchRangesAsync(verifyRanges), matches, '跨表同步任务 ID 未通过回读');
}

function prepareIdSync(table, identity, { taskId, orderId }) {
  const { taskColumn, orderColumn, rows } = table;
  if (!taskColumn || !orderColumn) {
    throw new Error('请核对飞书登记表的星图任务 ID 和抖音订单 ID 两列');
  }
  const entry = findSameRegistration(rows, identity);
  const requested = [
    { key: 'taskId', column: taskColumn, value: taskId },
    { key: 'orderId', column: orderColumn, value: orderId },
  ].filter(({ value }) => value !== undefined);
  if (!requested.length) throw new Error('没有可以同步的业务 ID');
  for (const { key, column, value } of requested) {
    if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('业务 ID 必须使用完整数字字符串');
    if (entry[key] != null && entry[key] !== '' && entry[key] !== value) {
      throw new Error(`飞书 ${column}${entry.row} 已有不同的 ID，请先核对`);
    }
  }
  const changes = requested.filter(({ key, value }) => entry[key] !== value);
  return { entry, requested, changes };
}

export function syncRegistrationIds(identity, { taskId, orderId }, share = false) {
  const sheetId = identity.sheetId ?? originalSheet;
  const { entry, requested, changes } = prepareIdSync(readRegistrationTable(sheetId), identity, { taskId, orderId });
  if (!changes.length) {
    if (share) shareCreatedTask(identity, taskId);
    return entry;
  }
  if (changes.length === 1) {
    const [{ column, value }] = changes;
    const cell = `${column}${entry.row}`;
    feishu('PUT', valuesEndpoint, { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [[value]] } });
  } else {
    feishu('POST', workbookEndpoint + '/values_batch_update', {
      valueRanges: changes.map(({ column, value }) => ({
        range: `${sheetId}!${column}${entry.row}:${column}${entry.row}`, values: [[value]],
      })),
    });
  }
  const verified = verifyWrite(() => findSameRegistration(readRegistration(sheetId), identity),
    row => requested.every(({ key, value }) => row[key] === value), '业务 ID 未按文本完整写入飞书');
  if (share) shareCreatedTask(identity, taskId);
  return verified;
}

export async function syncRegistrationIdsAsync(identity, { taskId, orderId }, share = false) {
  const sheetId = identity.sheetId ?? originalSheet;
  const { entry, requested, changes } = prepareIdSync(await readRegistrationTableAsync(sheetId), identity, { taskId, orderId });
  if (!changes.length) {
    if (share) await shareCreatedTaskAsync(identity, taskId);
    return entry;
  }
  if (changes.length === 1) {
    const [{ column, value }] = changes;
    const cell = `${column}${entry.row}`;
    await feishuAsync('PUT', valuesEndpoint, { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [[value]] } });
  } else {
    await feishuAsync('POST', workbookEndpoint + '/values_batch_update', {
      valueRanges: changes.map(({ column, value }) => ({
        range: `${sheetId}!${column}${entry.row}:${column}${entry.row}`, values: [[value]],
      })),
    });
  }
  const verified = await verifyWriteAsync(async () => findSameRegistration(await readRegistrationAsync(sheetId), identity),
    row => requested.every(({ key, value }) => row[key] === value), '业务 ID 未按文本完整写入飞书');
  if (share) await shareCreatedTaskAsync(identity, taskId);
  return verified;
}

function updateRegistrationStatus(identity, expected, status, order) {
  const sheetId = identity.sheetId ?? originalSheet;
  const { rows, statusColumn } = readRegistrationTable(sheetId);
  const entry = findSameRegistration(rows, identity);
  const sameOrder = row => !order || row.taskId === order.taskId && row.orderId === order.orderId;
  if (!sameOrder(entry)) throw new Error('飞书任务 ID 或订单 ID 已变更，不能回写审核结果');
  if (entry.status === status) return entry;
  if (entry.status !== expected) throw new Error(`飞书第 ${entry.row} 行状态已变为「${entry.status}」`);
  const cell = `${statusColumn}${entry.row}`;
  const range = `${sheetId}!${cell}:${cell}`;
  const { result: resultIdx, unified } = triggerColumns(readHeader(sheetId));
  if (!unified && order && isRejectedPublicationStatus(status)) {
    const resultColumn = String.fromCharCode(65 + resultIdx);
    feishu('POST', workbookEndpoint + '/values_batch_update', { valueRanges: [
      { range, values: [[status]] },
      { range: `${sheetId}!${resultColumn}${entry.row}:${resultColumn}${entry.row}`, values: [[triggerResults.rejected]] },
    ] });
  } else if (!unified && order && isRejectedPublicationStatus(expected) && !isRejectedPublicationStatus(status)) {
    const resultColumn = String.fromCharCode(65 + resultIdx);
    feishu('POST', workbookEndpoint + '/values_batch_update', { valueRanges: [
      { range, values: [[status]] },
      { range: `${sheetId}!${resultColumn}${entry.row}:${resultColumn}${entry.row}`, values: [[triggerResults.submitted]] },
    ] });
  } else {
    feishu('PUT', valuesEndpoint, { valueRange: { range, values: [[status]] } });
  }
  return verifyWrite(() => findSameRegistration(readRegistration(sheetId), identity),
    row => row.status === status && sameOrder(row), `飞书「${status}」未通过回读`);
}

async function updateRegistrationStatusAsync(identity, expected, status, order) {
  const sheetId = identity.sheetId ?? originalSheet;
  const { rows, statusColumn } = await readRegistrationTableAsync(sheetId);
  const entry = findSameRegistration(rows, identity);
  const sameOrder = row => !order || row.taskId === order.taskId && row.orderId === order.orderId;
  if (!sameOrder(entry)) throw new Error('飞书任务 ID 或订单 ID 已变更，不能回写审核结果');
  if (entry.status === status) return entry;
  if (entry.status !== expected) throw new Error(`飞书第 ${entry.row} 行状态已变为「${entry.status}」`);
  const cell = `${statusColumn}${entry.row}`;
  const range = `${sheetId}!${cell}:${cell}`;
  const { result: resultIdx, unified } = triggerColumns(await readHeaderAsync(sheetId));
  if (!unified && order && isRejectedPublicationStatus(status)) {
    const resultColumn = String.fromCharCode(65 + resultIdx);
    await feishuAsync('POST', workbookEndpoint + '/values_batch_update', { valueRanges: [
      { range, values: [[status]] },
      { range: `${sheetId}!${resultColumn}${entry.row}:${resultColumn}${entry.row}`, values: [[triggerResults.rejected]] },
    ] });
  } else if (!unified && order && isRejectedPublicationStatus(expected) && !isRejectedPublicationStatus(status)) {
    const resultColumn = String.fromCharCode(65 + resultIdx);
    await feishuAsync('POST', workbookEndpoint + '/values_batch_update', { valueRanges: [
      { range, values: [[status]] },
      { range: `${sheetId}!${resultColumn}${entry.row}:${resultColumn}${entry.row}`, values: [[triggerResults.submitted]] },
    ] });
  } else {
    await feishuAsync('PUT', valuesEndpoint, { valueRange: { range: `${sheetId}!${cell}:${cell}`, values: [[status]] } });
  }
  return verifyWriteAsync(async () => findSameRegistration(await readRegistrationAsync(sheetId), identity),
    row => row.status === status && sameOrder(row), `飞书「${status}」未通过回读`);
}

export function setPendingPublication(identity) {
  return updateRegistrationStatus(identity, '', '待发布');
}

export function setPendingPublicationAsync(identity) {
  return updateRegistrationStatusAsync(identity, '', '待发布');
}

export function setSubmittedPublication(identity, expected = '待发布') {
  return updateRegistrationStatus(identity, expected, '已投稿');
}

export function setSubmittedPublicationAsync(identity, expected = '待发布', order) {
  return updateRegistrationStatusAsync(identity, expected, '已投稿', order);
}

export function isRejectedPublicationStatus(value) {
  return /^(?:被拒绝（[\s\S]+）|被拒绝｜[\s\S]+)$/.test(value ?? '');
}

export function isPublicationReviewStatus(value) {
  return /^(审核通过|客户确认中|结果公示中|已结束)$/.test(value ?? '');
}

export function isPostedPublicationStatus(value) {
  return value === '已投稿' || isPublicationReviewStatus(value);
}

export function setReviewedPublicationAsync(identity, { taskId, orderId, status }, expected = '已投稿') {
  const validStatus = isPublicationReviewStatus(status) || (status === '已投稿' && isRejectedPublicationStatus(expected));
  const validExpected = isPostedPublicationStatus(expected) || isRejectedPublicationStatus(expected);
  if (!/^\d+$/.test(taskId ?? '') || !/^\d+$/.test(orderId ?? '') || !validStatus || !validExpected) {
    throw new Error('需要同单任务 ID、订单 ID 和可核实的审核状态');
  }
  return updateRegistrationStatusAsync(identity, expected, status, { taskId, orderId });
}

export function setRejectedPublication(identity, { taskId, orderId, reason }, expected = '已投稿') {
  const text = reason?.trim();
  if (!/^\d+$/.test(taskId ?? '') || !/^\d+$/.test(orderId ?? '') || !text) {
    throw new Error('需要同单任务 ID、订单 ID 和平台拒绝原因');
  }
  return updateRegistrationStatus(identity, expected, `被拒绝（${text}）`, { taskId, orderId });
}

export function setRejectedPublicationAsync(identity, { taskId, orderId, reason }, expected = '已投稿') {
  const text = reason?.trim();
  if (!/^\d+$/.test(taskId ?? '') || !/^\d+$/.test(orderId ?? '') || !text) {
    throw new Error('需要同单任务 ID、订单 ID 和平台拒绝原因');
  }
  return updateRegistrationStatusAsync(identity, expected, `被拒绝（${text}）`, { taskId, orderId });
}
