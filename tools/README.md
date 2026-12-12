# tools

不是测试，是手动排查/演示脚本。全部从仓库根目录运行，只读或只写临时目录，除非显式传真实数据目录。

| 脚本 | 用途 |
|---|---|
| `inspect-injection.mjs` | 打印当前的注入段与统计，用来肉眼核对"模型看到的是什么" |
| `demo-slash.mjs` | 演示 `/new` 的预览与快照语义 |
| `demo-autonomy.mjs` | 演示自主写入与记录（不接模型） |
| `demo-weekly.mjs` | 演示周报生成 |
| `apply-persona.mjs` | 把一批建议直接写进 `persona.md`（调试用） |
| `p0-split-report.mjs` | P0 时期的只读拆分报告；依赖 `lib/legacy/cognize.js`，只在回滚对照时用 |

真正的测试在 `test/`，入口是 `node test/run.mjs`。
