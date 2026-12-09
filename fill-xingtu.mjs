// Run via ego-browser nodejs. Opens an ephemeral customer space and leaves the form open for review.
import { customerOrderSpaceFor, customerSpace, withOrderSpace } from './browser.mjs';
import { categoryOf } from './category.mjs';
import { sheets } from './config/workbook.mjs';
import { readRegistration } from './registration.mjs';
import { prepareTaskForm } from './task-form.mjs';

const options = globalThis.xingtuOptions ?? {};
let targetRow;
if (!options.name) {
  const records = readRegistration(options.sheetId);
  targetRow = options.registrationRow === undefined
    ? records.find(row => !row.status && row.publicationMode === '创建星图')
    : records.find(row => row.row === options.registrationRow);
}
const identity = {
  ...options,
  category: options.category ?? (targetRow ? categoryOf(targetRow) : options.sheetId === sheets.软膜 ? '软膜' : '抛光'),
  videoId: options.videoId ?? targetRow?.videoId,
  registrationRow: options.registrationRow ?? targetRow?.row,
};
const spaceName = customerOrderSpaceFor({ identity });
const result = await withOrderSpace(spaceName, customerSpace, task => prepareTaskForm(task, identity));
console.log(JSON.stringify(result));
