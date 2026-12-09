import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deploySheetTrigger } from './deploy-sheet-trigger.mjs';
import { executableCandidates, readMachineSettings } from './config/machine.mjs';
import { nodeVersionOkay } from './ops/doctor.mjs';

function deployment(context) {
  const root = mkdtempSync(join(tmpdir(), 'xingtu-deploy-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const runtime = join(root, 'runtime');
  const state = join(root, 'state');
  mkdirSync(project);
  writeFileSync(join(project, 'sample.mjs'), 'export default true;\n');
  const deploy = () => deploySheetTrigger({ project, runtime, state, files: ['sample.mjs'] });
  return { root, project, runtime, state, deploy };
}

test('部署同时阻止项目与目标目录的写锁和存活 worker，退出 worker 不误阻止', t => {
  for (const location of ['project', 'state']) {
    const item = deployment(t);
    const directory = location === 'project' ? join(item.project, '.xingtu-local') : item.state;
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'lock'), '');
    assert.throws(item.deploy, /已有星图流程写入回执/);
  }
  for (const location of ['project', 'state']) {
    const item = deployment(t);
    const directory = location === 'project' ? join(item.project, '.xingtu-local') : item.state;
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'sheet-trigger.json.worker'), JSON.stringify({ pid: process.pid }));
    assert.throws(item.deploy, /后台正在办理星图任务/);
  }
  const exited = deployment(t);
  mkdirSync(exited.state);
  writeFileSync(join(exited.state, 'sheet-trigger.json.worker'), JSON.stringify({ pid: 99999999 }));
  assert.equal(exited.deploy(), exited.runtime);
});

test('部署识别悬空软链且按 realpath 接受等价运行目录', t => {
  const dangling = deployment(t);
  mkdirSync(dangling.state);
  symlinkSync(join(dangling.root, 'missing'), join(dangling.project, '.xingtu-local'));
  assert.throws(dangling.deploy, error => error.code !== 'EEXIST');

  const aliased = deployment(t);
  mkdirSync(aliased.state);
  mkdirSync(aliased.runtime);
  symlinkSync(aliased.state, join(aliased.project, '.xingtu-local'));
  const alias = join(aliased.root, 'state-alias');
  symlinkSync(aliased.state, alias);
  symlinkSync(alias, join(aliased.runtime, '.xingtu-local'));
  assert.equal(aliased.deploy(), aliased.runtime);
  assert.equal(realpathSync(join(aliased.runtime, '.xingtu-local')), realpathSync(aliased.state));
});

test('新机仅有 machine.json 时迁入目标状态目录并建立项目软链', t => {
  for (const targetContents of [undefined, '{"worker":"local"}']) {
    const item = deployment(t);
    const projectState = join(item.project, '.xingtu-local');
    mkdirSync(projectState);
    writeFileSync(join(projectState, 'machine.json'), '{"worker":"local"}');
    mkdirSync(item.state);
    if (targetContents) writeFileSync(join(item.state, 'machine.json'), targetContents);
    item.deploy();
    assert.equal(lstatSync(projectState).isSymbolicLink(), true);
    assert.equal(readFileSync(join(item.state, 'machine.json'), 'utf8'), '{"worker":"local"}');
  }

  const conflict = deployment(t);
  mkdirSync(join(conflict.project, '.xingtu-local'));
  writeFileSync(join(conflict.project, '.xingtu-local', 'machine.json'), '{}');
  mkdirSync(conflict.state);
  writeFileSync(join(conflict.state, 'machine.json'), '{"worker":"other"}');
  assert.throws(conflict.deploy, /目标回执目录已有数据/);
});

test('机器配置回退状态目录并补齐 Homebrew 可执行文件候选', t => {
  const root = mkdtempSync(join(tmpdir(), 'xingtu-machine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = join(root, 'missing.json');
  const state = join(root, 'machine.json');
  writeFileSync(state, '{"worker":"fallback"}');
  assert.deepEqual(readMachineSettings(missing, state), { worker: 'fallback' });
  assert.deepEqual(executableCandidates('ffmpeg', '/Users/test'), [
    '/Users/test/.local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg',
  ]);
  assert.deepEqual(executableCandidates('python', '/Users/test'), [
    '/usr/bin/python3', '/Users/test/.local/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3',
  ]);
});

test('doctor 要求 Node.js 主版本不低于 24', () => {
  assert.equal(nodeVersionOkay('24.0.0'), true);
  assert.equal(nodeVersionOkay('23.11.1'), false);
  assert.equal(nodeVersionOkay('not-a-version'), false);
});

test('多品牌方式 A：初始化新品牌配置、独立状态目录、规则命名空间与引擎 --brand 动态切换', async t => {
  const { spawnSync } = await import('node:child_process');
  const { brandStateDirectory, loadBrandConfig, validateBrandConfig } = await import('./config/brand.mjs');
  const { initBrandProfile } = await import('./ops/init-brand.mjs');
  const { renderAutoloopRules } = await import('./ops/render-rules.mjs');

  const root = mkdtempSync(join(tmpdir(), 'xingtu-brand-mode-a-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  assert.throws(() => initBrandProfile('zaowuzhe', { baseState: root }), /默认品牌/);

  const created = initBrandProfile('acme-skin', {
    baseState: root,
    brandName: '极光肌研',
    categories: ['洁面', '精华'],
  });
  assert.equal(created.brandId, 'acme-skin');
  assert.equal(created.stateDir, brandStateDirectory(root, 'acme-skin'));

  // 刚生成的模板尚未替换占位符，严格体检应提示待补齐字段
  const initialLoaded = loadBrandConfig('acme-skin', { localState: root, globalState: root });
  const initialIssues = validateBrandConfig(initialLoaded, { requireActiveTemplates: true });
  assert.ok(initialIssues.length >= 2);

  // 填入全新广告主主体与全新飞书表配置后，校验全部通过
  const completeProfile = {
    brandId: 'acme-skin',
    brandName: '极光肌研',
    defaultCategory: '洁面',
    customer: {
      companyName: '极光美妆电子商务有限公司',
      accountId: '1799001122334455',
      space: '星图极光广告主',
      profileName: '星图极光广告主',
      aliases: [],
    },
    qianchuanAccountIds: ['1888000011112222', '1888000011113333'],
    pricing: { budget: 10000, price: 300, maxPrice: 301 },
    workbook: {
      token: 'NEWWORKBOOKTOKEN123456',
      feishuProfile: 'acme-tenant',
      shareTasksAcrossSheets: true,
    },
    categories: {
      洁面: {
        sheetId: 'shCleanser1',
        active: true,
        shareTasks: true,
        creator: '极光肌研洁面官方号',
        creatorId: '7722000011112222333',
        space: '星图极光洁面达人',
        profileName: '星图极光洁面达人',
        templateId: '7722999988887777666',
        templateName: '洁面-极光标准招募模板',
        requiredIds: [],
        defaultTopics: ['#氨基酸洁面', '#极光肌研'],
      },
      精华: {
        sheetId: 'shSerum2',
        active: true,
        shareTasks: true,
        creator: '极光肌研精华官方号',
        creatorId: '7722000011112222444',
        space: '星图极光精华达人',
        profileName: '星图极光精华达人',
        templateId: '7722999988887777555',
        templateName: '精华-极光标准招募模板',
        requiredIds: [],
        defaultTopics: ['#修护精华'],
      },
    },
  };
  writeFileSync(created.configPath, JSON.stringify(completeProfile, null, 2));
  const validated = loadBrandConfig('acme-skin', { localState: root, globalState: root });
  assert.deepEqual(validateBrandConfig(validated, { requireActiveTemplates: true }), []);

  // 常驻规则渲染：默认品牌保持原规则名，新品牌自动隔离 source / agent / --brand 参数
  const defaultRules = renderAutoloopRules({ brandId: 'zaowuzhe', workerId: 'w-1' });
  assert.ok(defaultRules.sources['xingtu-sheet']);
  assert.ok(!defaultRules.agents['xingtu-sheet-watch'].command.includes('--brand'));

  const brandRules = renderAutoloopRules({ brandId: 'acme-skin', workerId: 'w-1', brandLabel: '极光肌研' });
  assert.ok(brandRules.sources['xingtu-sheet-acme-skin']);
  assert.deepEqual(
    brandRules.agents['xingtu-sheet-watch-acme-skin'].command.slice(-2),
    ['--brand', 'acme-skin']
  );
  assert.ok(brandRules.rules.every(r => r.cwd.endsWith('xingtu-sheet-runtime-acme-skin')));
  assert.ok(brandRules.rules.some(r => r.name === '响应飞书星图文件编辑-acme-skin'));

  // 独立运行目录部署：--brand acme-skin 部署至 runtime-acme-skin，写入 .xingtu-brand 并直连 brands-state/acme-skin，不篡改项目根 .xingtu-local
  const deployProject = join(root, 'repo');
  mkdirSync(deployProject);
  writeFileSync(join(deployProject, 'sample.mjs'), 'export default true;\n');
  const deployedRuntime = deploySheetTrigger({
    project: deployProject,
    runtime: join(root, 'runtime'),
    state: root,
    files: ['sample.mjs'],
    brandId: 'acme-skin',
  });
  assert.equal(deployedRuntime, join(root, 'runtime-acme-skin'));
  assert.equal(readFileSync(join(deployedRuntime, '.xingtu-brand'), 'utf8').trim(), 'acme-skin');
  assert.equal(
    realpathSync(join(deployedRuntime, '.xingtu-local')),
    realpathSync(brandStateDirectory(root, 'acme-skin'))
  );
  // 通过软链再次调用 brandStateDirectory 不会重复拼接 brands-state/acme-skin
  assert.equal(
    realpathSync(brandStateDirectory(join(deployedRuntime, '.xingtu-local'), 'acme-skin')),
    realpathSync(brandStateDirectory(root, 'acme-skin'))
  );

  // 子进程实测引擎各模块在 --brand acme-skin 下全链路读取新品牌参数且不触碰默认品牌
  const probeScript = `
    import { loadBrandConfig } from './config/brand.mjs';
    const cfg = loadBrandConfig('acme-skin', { localState: ${JSON.stringify(root)}, globalState: ${JSON.stringify(root)} });
    console.log(JSON.stringify({
      brandName: cfg.brandName,
      token: cfg.workbook.token,
      customer: cfg.customer.companyName,
      cats: Object.keys(cfg.categories),
    }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probeScript, '--', '--brand', 'acme-skin'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim()), {
    brandName: '极光肌研',
    token: 'NEWWORKBOOKTOKEN123456',
    customer: '极光美妆电子商务有限公司',
    cats: ['洁面', '精华'],
  });
});

test('对抗性回归：ego Helper 线程级品牌隔离、categories.json 空串防覆盖、配置热重载与数字型 videoId 校验', async t => {
  const { spawnSync } = await import('node:child_process');
  const { loadBrandConfig, resolveBrandId } = await import('./config/brand.mjs');
  const { findSameRegistration } = await import('./registration.mjs');

  const root = mkdtempSync(join(tmpdir(), 'xingtu-adversarial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. ego Helper (Node) 常驻进程内忽略残留 OS 环境变量，优先按 globalThis.__XINGTU_BRAND__ 与 .xingtu-brand 隔离
  const brandFile = join(root, '.xingtu-brand');
  writeFileSync(brandFile, 'brand-from-marker\n');
  assert.equal(
    resolveBrandId({
      argv: [],
      argv0: '/Applications/ego lite.app/Contents/Frameworks/ego Helper (Node).app/Contents/MacOS/ego Helper (Node)',
      env: { XINGTU_BRAND: 'poisoned-zaowuzhe' },
      globalObj: { __XINGTU_BRAND__: 'thread-brand' },
      brandFile,
      machine: {},
    }),
    'thread-brand'
  );
  assert.equal(
    resolveBrandId({
      argv: [],
      argv0: '/Applications/ego lite.app/Contents/Frameworks/ego Helper (Node).app/Contents/MacOS/ego Helper (Node)',
      env: { XINGTU_BRAND: 'poisoned-zaowuzhe' },
      globalObj: {},
      brandFile,
      machine: {},
    }),
    'brand-from-marker'
  );
  assert.equal(
    resolveBrandId({
      argv: [],
      argv0: '/Applications/ego lite.app/Contents/Frameworks/ego Helper (Node).app/Contents/MacOS/ego Helper (Node)',
      env: { XINGTU_BRAND: 'poisoned-zaowuzhe' },
      globalObj: {},
      brandFile: join(root, 'missing-marker'),
      machine: {},
    }),
    'zaowuzhe'
  );

  // 2. categories.json 中占位空字符串 "" 不覆盖内置非空默认空间（如泥膜.space = 星图泥膜达人）
  writeFileSync(join(root, 'categories.json'), JSON.stringify({
    泥膜: { creator: '', creatorId: '', space: '', templateId: '', templateName: '' },
    软膜: { creator: '造物者软膜号', creatorId: '7711223344', space: '星图软膜达人', templateId: '7799887766', templateName: '软膜模板A' },
  }));
  const mergedZaowuzhe = loadBrandConfig('zaowuzhe', { localState: root, globalState: root });
  assert.equal(mergedZaowuzhe.categories.泥膜.space, '星图泥膜达人');
  assert.equal(mergedZaowuzhe.categories.软膜.templateName, '软膜模板A');

  // 3. 同一常驻 Node 进程内修改品牌配置文件后，categorySettingsFor / templateFor 自动按 mtime/size 热更新
  mkdirSync(join(root, 'brands'), { recursive: true });
  const hotPath = join(root, 'brands', 'hot-brand.json');
  const hotBase = {
    brandId: 'hot-brand',
    brandName: '热更测试品牌',
    defaultCategory: '洁面',
    customer: { companyName: '测试公司', accountId: '17000011112222', space: '客户空间A' },
    qianchuanAccountIds: ['1800001111222233'],
    pricing: { budget: 10000, price: 300, maxPrice: 301 },
    workbook: { token: 'TOK123' },
    categories: {
      洁面: {
        sheetId: 's1', active: true, creator: '达人A', creatorId: '77001',
        space: '达人空间A', templateId: '88001', templateName: '初版模板',
      },
    },
  };
  writeFileSync(hotPath, JSON.stringify(hotBase));
  const hotScript = `
    import { writeFileSync } from 'node:fs';
    import { templateFor } from './category.mjs';
    const before = templateFor({ category: '洁面' }).templateName;
    const updated = ${JSON.stringify({
      ...hotBase,
      categories: {
        洁面: {
          ...hotBase.categories.洁面,
          templateName: '热更新后的新模板名称',
        },
      },
    })};
    writeFileSync(${JSON.stringify(hotPath)}, JSON.stringify(updated, null, 2));
    const after = templateFor({ category: '洁面' }).templateName;
    console.log(JSON.stringify({ before, after }));
  `;
  const hotRepo = join(root, 'hot-repo');
  mkdirSync(hotRepo);
  symlinkSync(root, join(hotRepo, '.xingtu-local'));
  for (const rel of ['category.mjs', 'config/brand.mjs', 'config/machine.mjs']) {
    mkdirSync(join(hotRepo, rel, '..'), { recursive: true });
    writeFileSync(join(hotRepo, rel), readFileSync(join(process.cwd(), rel)));
  }
  const hotChild = spawnSync(process.execPath, ['--input-type=module', '-e', hotScript, '_', '--brand', 'hot-brand'], {
    cwd: hotRepo,
    encoding: 'utf8',
  });
  assert.equal(hotChild.status, 0, hotChild.stderr);
  assert.deepEqual(JSON.parse(hotChild.stdout.trim()), {
    before: '初版模板',
    after: '热更新后的新模板名称',
  });

  // 4. findSameRegistration 兼容飞书原始数值型 identity.videoId，不抛 TypeError
  const rows = [{
    row: 12,
    sheetId: '957fc5',
    sequence: 11,
    category: '抛光',
    videoId: 1000339015,
    name: '测试成片',
    publicationMode: '创建星图',
  }];
  const matched = findSameRegistration(rows, {
    sheetId: '957fc5',
    sequence: 11,
    category: '抛光',
    videoId: 1000339015,
    name: '测试成片',
    publicationMode: '创建星图',
  });
  assert.equal(matched.row, 12);
});

test('Windows 跨平台兼容：工具候选跳过 WindowsApps 假 Python、解包 npm .cmd 避免 Node 24 EINVAL 且识别 ego lite.exe', async t => {
  const { resolveBrandId } = await import('./config/brand.mjs');
  const { resolveCommandInvocation } = await import('./config/machine.mjs');

  const root = mkdtempSync(join(tmpdir(), 'xingtu-win32-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Windows 下 ego lite.exe 内嵌进程同样忽略残留 OS 环境变量
  assert.equal(
    resolveBrandId({
      argv: [],
      argv0: 'C:\\Users\\demo\\AppData\\Local\\Programs\\ego lite\\ego lite.exe',
      env: { XINGTU_BRAND: 'stale-brand' },
      globalObj: { __XINGTU_BRAND__: 'win-brand' },
      brandFile: join(root, 'missing'),
      machine: {},
    }),
    'win-brand'
  );

  // 2. Windows 工具候选跳过 WindowsApps 商店占位符并优先定位真实脚本/二进制
  const pyCandidates = executableCandidates('python', 'C:\\Users\\demo', 'win32', {
    APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    PATH: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps;C:\\Python312',
  });
  assert.ok(!pyCandidates.some(item => item.includes('WindowsApps')));

  // 3. Windows npm .cmd 包装脚本自动解包为 node.exe 直调目标 JS，不走 cmd.exe 避免 JSON 引号损坏与 Node 24 spawn EINVAL
  const npmDir = join(root, 'npm');
  const larkScript = join(npmDir, 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js');
  mkdirSync(join(npmDir, 'node_modules', '@larksuite', 'cli', 'scripts'), { recursive: true });
  writeFileSync(larkScript, 'console.log("ok");\n');
  const cmdShim = join(npmDir, 'lark-cli.cmd');
  writeFileSync(
    cmdShim,
    '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@larksuite\\cli\\scripts\\run.js" %*\r\n'
  );

  const unwrapped = resolveCommandInvocation(cmdShim, ['api', 'POST', '/test', '--data', '{"a":"1&2"}'], {
    platform: 'win32',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.equal(unwrapped.file, 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(unwrapped.shell, false);
  assert.equal(unwrapped.args[0], larkScript);
  assert.deepEqual(unwrapped.args.slice(1), ['api', 'POST', '/test', '--data', '{"a":"1&2"}']);
});
