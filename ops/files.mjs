// Explicit allowlist shared by deployment and distribution. Personal state and
// credentials live outside this list, even when the project is already in use.
export const runtimeFiles = [
  'config/brand.mjs', 'config/machine.mjs', 'config/workbook.mjs', 'adapters/redmagic.py',
  'browser.mjs', 'category.mjs', 'creator-post.mjs', 'customer-actions.mjs',
  'draft-media.mjs', 'order-lock.mjs', 'feishu-edit-events.mjs', 'publication-review.mjs', 'registration.mjs',
  'run-from-sheet.mjs', 'sheet-trigger.mjs', 'source-api.mjs', 'source-api.py',
  'source-browser.mjs', 'supervise-sheet.mjs', 'task-form.mjs', 'workflow.mjs',
  '.agents/skills/xingtu-from-sheet/SKILL.md',
  '.agents/skills/xingtu-apply-as-creator/SKILL.md',
  '.agents/skills/xingtu-apply-as-creator/scripts/apply.mjs',
  '.agents/skills/xingtu-assign-creator/SKILL.md',
  '.agents/skills/xingtu-assign-creator/scripts/assign.mjs',
  '.agents/skills/xingtu-prepare-video/SKILL.md',
  '.agents/skills/xingtu-prepare-video/scripts/editor.mjs',
  '.agents/skills/xingtu-prepare-video/scripts/source.mjs',
  '.agents/skills/xingtu-reupload-video/SKILL.md',
  '.agents/skills/xingtu-reupload-video/scripts/reupload.mjs',
  '.agents/skills/xingtu-reupload-video/scripts/transcode.mjs',
  '.agents/skills/xingtu-reupload-video/scripts/ego-reupload-worker.mjs',
];

export const packageFiles = [
  ...runtimeFiles, 'ops/files.mjs', 'ops/package.mjs', 'ops/render-rules.mjs', 'ops/doctor.mjs', 'ops/init-brand.mjs',
  'package.json', 'deploy-sheet-trigger.mjs', 'sheet-trigger.rules.json',
  'config/machine.example.json', 'config/categories.example.json', 'config/brands/brand.example.json',
  'README.md', '迁移与维护.md', '.gitignore', 'fill-xingtu.mjs',
  'eye-source-correction.test.mjs', 'historical-faults.test.mjs', 'ops-config.test.mjs', 'reupload.test.mjs', 'sheet-trigger.test.mjs', 'workflow.test.mjs',
];
