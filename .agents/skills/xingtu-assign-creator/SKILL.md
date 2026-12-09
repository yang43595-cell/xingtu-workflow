---
name: xingtu-assign-creator
description: 在星图下单项目中，为已发布的巨量星图任务从客户侧开启平台派单，搜索并选中指定达人，保留在「确定」前供用户复核。用户说「任务派发完成了，下一步指派」「平台派单」「邀约达人」或「指派小气泡抛光」时使用。
---

# 星图任务指派达人

复用本项目 Ego Lite 的客户侧「星图角色接入」空间和本任务标签页。阅读 ego-browser 的 `SKILL.md`，运行 `ego-browser skill`，由实际配置为 `gpt-6.1-terra` 的代理在后台运行[指派脚本](scripts/assign.mjs)，保持用户当前的标签焦点。

飞书登记行为「已有星图」时，从[登记表流程](../xingtu-from-sheet/SKILL.md#按发布形式开始)取「星图任务 ID」，在 `through: "assigned"` 完成这一段。星图实际任务名以详情回读为准。

1. 从本轮发布回执、用户提供的任务 ID 或详情链接取得任务 ID。有任务全名时同时传入 `expectedTitle`。仅有标题时，先在「我的任务 → 任务管理」核对唯一匹配的任务 ID。目标无法唯一定位时报告。
2. 在 `ego-browser nodejs` 中导入 `prepareCreatorAssignment`，传入字符串 `taskId`。传入登记行的 `category` 可选择相应达人。抛光的默认达人是 **造物者官方旗舰店小气泡抛光面膜**。用户指定其他达人时，把完整名称传给 `creator`。

```sh
ego-browser nodejs -e '
const { prepareCreatorAssignment } = await import(process.cwd() + "/.agents/skills/xingtu-assign-creator/scripts/assign.mjs");
console.log(JSON.stringify(await prepareCreatorAssignment({ taskId: "目标任务ID" })));
'
```

3. 脚本核对详情身份，打开指派侧栏，在「邀约达人 → 搜索达人」选中唯一完全匹配的结果，回读选中的达人和「确定」按钮，并交还该页面。`outcome: 'prepared'` 表示已选中、待确定。`outcome: 'already-invited'` 表示页面已核到该达人。按回执报告任务名、任务 ID、达人全名和实际状态。
4. 本脚本独立调用的默认终点是「确定」前。用户当次明确要求提交、且存在飞书流程回执时，沿用[全流程入口](../xingtu-from-sheet/SKILL.md)，把 `assigned` 加入 `allow`。脚本先保存尝试，再提交并回读「已邀约达人」。
