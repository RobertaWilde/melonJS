# 碰撞分组校验组件验收报告

## 交付内容

- 核心组件：`packages/melonjs/src/physics/collision-group-validator.ts`
  - `CollisionGroupValidator`：有界分组表、结构化判定、拒绝事件和快照替换。
  - `CollisionGroupSharedTable`：固定容量、`SharedArrayBuffer` + Atomics 写锁 + seqlock 的多线程数值分组表。
  - `collisionMasksAllow()`：与旧实现完全相同的双向位掩码热判定，零分配。
  - `createPresetCollisionGroupValidator()`：内置 `common`、`all-open`、`all-closed`、`one-sided-allow` 四种配置。
  - `CollisionGroupValidationError`、稳定错误码、类型导出和 `collisionGroupValidator` 默认单例。
- 物理层接入：`packages/melonjs/src/physics/builtin/detector.js:1380` 的 `Detector#shouldCollide` 改为调用 `collisionMasksAllow`，保持原有结构守卫和位判定语义。
- 公开出口：`packages/melonjs/src/index.ts:270` 导出组件、常量、错误类型和全部公开类型。
- 回归测试：`packages/melonjs/tests/collision-group-validator.spec.js`，20 个 Chromium/Vitest 用例。
- 性能与并发脚本：
  - `packages/melonjs/scripts/benchmarks/collision-group-validator.bench.mjs`
  - `packages/melonjs/scripts/benchmarks/collision-group-concurrency.mjs`
  - `packages/melonjs/scripts/benchmarks/collision-group-concurrency.worker.mjs`
  - `package.json` 新增 `bench:collision-groups` 与 `bench:collision-groups:concurrency`。
- 文档与变更记录：更新 `packages/melonjs/skills/melonjs-physics/SKILL.md` 的用法、四种配置、容量/并发说明和症状表；在 `packages/melonjs/CHANGELOG.md` 的 `_unreleased_` 下记录新增 API。

## 四种配置判定

| 配置 | 预期 | 实测 |
| --- | --- | --- |
| 常见分组 `COMMON` | `player/ally` 与同类友军关闭；`player/ally ↔ enemy`、`bullet ↔ enemy` 双向开放；表校验无单边关系 | 20 个测试中的矩阵全部通过，`validateTable().valid === true` |
| 全开 `ALL_OPEN` | 四个分组的任意组合均允许 | 4×4 组合全部 `allowed === true` |
| 全关 `ALL_CLOSED` | 四个分组的任意组合均拒绝，代码为 `CLOSED_FILTER` | 4×4 组合全部 `allowed === false` |
| 单侧允许 `ONE_SIDED_ALLOW` | 子弹掩码包含敌人，但敌人掩码缺少 `PROJECTILE_OBJECT`；物理双向规则拒绝该对，并报告 `ONE_SIDED_FILTER` | `bullet → enemy` 为 `{ aAllowsB: true, bAllowsA: false }`，反向方向对称；`validateTable()` 报告 1 个 issue，观察者收到事件 |

常见预设直接修复题目中的事故模型：友军 `player` 与 `ally` 的掩码都不包含彼此的类别位，因此不会互撞；友好子弹和敌人互相包含对方类别位，因此子弹不会穿过敌人。

## 健壮性与资源边界

- 越界掩码：覆盖 `2 ** 32`、`2 ** 32 + 1`、`-2147483649`、小数、`NaN`、无穷、字符串、布尔、`null/undefined`、对象和数组；`checkPair()` 返回 `valid:false`、`verdict:"reject"`、`code:"COLLISION_GROUP_INVALID_MASK"`，不抛出异常并触发 `onRejection`。
- 恶意输入：抛出 getter 的对象和抛异常的 Proxy 均被捕获，返回 `COLLISION_GROUP_UNREADABLE_INPUT`。
- 缺失分组：未知字符串/数字键、`{ id }`、`{ name }`、`{ key }` 和未注册引用均返回 `COLLISION_GROUP_MISSING_GROUP`；`canCollide()` 安全返回 `false`，`unregisterGroup()` 返回结构化失败。
- 可观测性：每次拒绝产生带序号、稳定代码、消息和冻结 details 的事件；支持 `onRejection` 回调和 `getRejectionEvents()`。观察者自身抛错只增加 `observerErrorCount`，不影响校验。
- 分组表硬上限：默认和构造配置都不能超过 `COLLISION_GROUP_LIMITS.maxGroups = 32`；`maxGroups: 10000` 会被钳制到 32。第 33 个唯一分组返回 `COLLISION_GROUP_TABLE_FULL`，旧表保持不变。`maxGroups: 3`、批量超容和批量坏数据均有测试。
- 诊断日志上限：默认保留 128 条，构造上限硬钳制为 256；测试 `maxRejectionEvents: 3` 写入 5 次后日志恰好保留最新 3 条，总计数仍为 5。
- 快照与并发：普通表的 `snapshotGroups()` 返回冻结快照；`replaceGroups()` 先完整校验并构建新 Map，再一次性发布。共享表使用固定 32 槽、每记录 5 个 Uint32 字，容量和缓冲大小固定；worker 通过同一 `SharedArrayBuffer` 更新，Atomics 锁串行写，seqlock 保证读者读到完整记录。

## 性能与多线程实测

性能脚本用 61 个配对样本、每样本 500,000 次循环，交替测量旧内联表达式和 `CollisionGroupValidator#allowsMasks()`，并校验两者 checksum 相同。保存于 `artifacts/collision-group-checks/bench.log` 的结果：

```text
legacy_median_ms=0.4791
validator_method_median_ms=0.4777
validator_overhead_ratio=0.9970
ratio_gate=1.05 validator_result=PASS
```

即组件物理热路径相对现有实现的中位开销比为 `0.9970`，满足不超过 `1.05` 的门禁。热路径只执行原有的两次位运算，不做校验、对象分配或事件记录；完整安全校验只在配置/诊断 API 中发生。

并发脚本使用 4 个 Node worker、每 worker 20,000 次写入和对应读取/判定，共享 `SharedArrayBuffer`。`artifacts/collision-group-checks/concurrency.log`：

```json
{"workerCount":4,"iterationsPerWorker":20000,"capacity":32,"sharedArrayBuffer":true,"totalWrites":80000,"totalReads":80084,"totalPairChecks":80000,"elapsedMs":60.83,"result":"PASS"}
```

同一压测连续重复 5 轮均为 `PASS`，日志见 `artifacts/collision-group-checks/concurrency-repeat.log`。

## 验证命令与结果

- `PATH=/home/dev/node24/bin:$PATH pnpm -F melonjs test:types`：通过，日志 `typecheck.log`。
- `pnpm -F melonjs exec eslint <本次新增/修改文件>`：0 error；`pnpm -F melonjs lint` 全包 0 error，仅有仓库既有 229 个 warning，新增文件无告警，日志 `eslint.log`。
- `pnpm exec biome check <本次新增/修改文件>`：通过，日志 `biome.log`。
- `pnpm -F melonjs build`：通过，声明消费方检查 376 个声明文件，日志 `build.log`。
- 新增测试：`vitest run tests/collision-group-validator.spec.js`：`20 passed`，日志 `targeted-tests.log`。
- 相邻碰撞回归：`shape-collision-filter.spec.js`、`builtin-adapter-collision-contracts.spec.js`、`detector-bounds-filter.spec.js`：`102 passed`。
- 引擎全量浏览器套件：`560/562` 个测试文件通过，`13370 passed | 245 skipped | 2 failed`，完整日志 `full-melonjs-tests.log`。两个失败为 `tests/font.spec.js` 的 Arial 回退字宽断言和 `tests/text-gradient.spec.js` 的 Canvas 像素渐变采样；在未修改基线的临时 worktree、同一浏览器/字体/库环境中复跑得到完全相同的两个失败，属于本机无头 Chromium 字体与软件渲染环境问题，不经过碰撞分组代码。

本机运行 Playwright 时使用了缓存浏览器路径和本地 `libasound`：

```bash
PLAYWRIGHT_BROWSERS_PATH=/home/dev/.cache/ms-playwright \
LD_LIBRARY_PATH=/home/dev/libasound-local/root/usr/lib/x86_64-linux-gnu \
pnpm -F melonjs exec vitest run tests/collision-group-validator.spec.js
```

## 用法入口

```js
import {
	CollisionGroupPreset,
	createPresetCollisionGroupValidator,
} from "melonjs";

const groups = createPresetCollisionGroupValidator(CollisionGroupPreset.COMMON);
const report = groups.validateTable();
if (!report.valid) {
	throw new Error(`Invalid collision groups: ${report.issueCount} one-sided rules`);
}

groups.canCollide("player", "ally");  // false
groups.canCollide("bullet", "enemy"); // true
```

物理层无需游戏代码改写：内置 Detector 的每对掩码过滤已经经由同一个 `collisionMasksAllow` 实现。
