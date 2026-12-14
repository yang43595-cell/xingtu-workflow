import { getBrandConfig } from './brand.mjs';

const brand = getBrandConfig();
export const workbookToken = brand.workbook.token;
export const feishuProfile = brand.workbook.feishuProfile ?? '';
export const allowUnprotectedWriteback = brand.workbook.allowUnprotectedWriteback === true;
export const shareTasksAcrossSheets = brand.workbook.shareTasksAcrossSheets !== false;
export const sheets = Object.freeze(Object.fromEntries(
  Object.entries(brand.categories ?? {})
    .filter(([, item]) => item?.sheetId)
    .map(([name, item]) => [name, item.sheetId])
));
export const activeSheets = Object.freeze(Object.fromEntries(
  Object.entries(brand.categories ?? {})
    .filter(([, item]) => item?.sheetId && item.active !== false)
    .map(([name, item]) => [item.sheetId, name])
));
export const shareableSheets = Object.freeze(Object.fromEntries(
  Object.entries(brand.categories ?? {})
    .filter(([, item]) => item?.sheetId && item.shareTasks !== false)
    .map(([name, item]) => [item.sheetId, name])
));
