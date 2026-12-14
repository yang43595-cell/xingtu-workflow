---
name: xingtu-apply-as-creator
description: 在星图下单项目中，用品类对应的达人账号为已派发的招募任务填写达人报名并核对结果。用户要求达人端接单、为刚派发的任务报名或按固定填法填写报名时使用。
---

# 星图达人端报名

1. 由实际配置为 `gpt-6.1-terra` 的代理按 ego-browser 的使用说明在后台执行。先核对品牌、原单和品类，复用该单绑定的达人身份与订单空间。独立调用时传入登记行的 `category`。从本轮派单记录或用户消息取任务 ID；只有标题时，用达人任务大厅查到唯一匹配的任务后取 ID。
2. 用 `ego-browser nodejs -e` 导入本 Skill 的 [报名脚本](scripts/apply.mjs)。把导入路径替换为脚本的本机绝对路径，`taskId` 替换为本次任务 ID 的字符串。可传入 `expectedTitle` 核对任务名。用户要求接单或提交报名时传 `submit: true`；只准备表单时省略 `submit`。

   ```js
   const { applyAsCreator } = await import('/绝对路径/scripts/apply.mjs');
   const result = await applyAsCreator({ taskId: '本次任务ID' });
   console.log(JSON.stringify(result));
   ```

3. 脚本核对任务和账号，沿用预填联系电话，按下表填写并回读。报价区间不包含已授权的品牌品类配置价时，核实任务价格并请用户指定本单报名价。

   | 字段 | 固定值 |
   | --- | --- |
   | 报名价格 | 已授权的品牌品类配置价（造物者原默认 300 元） |
   | 合作优势 | `1` |
   | 创作思路 | `1` |

4. `prepared` 表示表单停在「立即报名」前，`applied` 表示已核实报名成功，`already-applied` 表示页面已显示报名状态。回报任务名称、ID 和页面实际状态。「已报名，客户反选中」表示正在等待客户选择。脚本保留标签页并交还控制；报错或回执不清时，先读当前详情确认状态，再决定下一步。
