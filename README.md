# @kabxx/dsh-shell-permission-compat

面向 DeepSeek Harness 的 Shell 与文件工具权限兼容插件。

- **覆盖工具**：插件启用时，对当前可用且带有权限参数的 `bash`、`pwsh`、`write`、`edit` 和 `apply_patch` 提供兼容；五种工具随插件统一启用或停用。
- **保留 DSH 注册约束**：尊重条件注册和 Agent 工具限制。若其他插件先在同一 Agent 作用域注册了 `write` / `edit`，本插件保留该工具且不包装。
- **三档权限兼容**：当工具请求的权限已被当前会话权限满足时，沿用当前权限执行；实际提权仍交由 DSH 原生审批：

| 当前有效权限 | 可直接沿用当前权限的请求值 |
| --- | --- |
| `danger-full-access` | `danger-full-access`、`workspace-write`、`read-only` |
| `workspace-write` | `workspace-write`、`read-only` |
| `read-only` | `read-only` |

## 安装

需要 Node.js `>= 24.9.0` 与 DeepSeek Harness `>= 0.2.2-rc.5`：

```bash
dsh plugin --profile web add @kabxx/dsh-shell-permission-compat
```

也可在 DSH Web 的「插件 → 添加插件」中输入 `@kabxx/dsh-shell-permission-compat` 安装并启用（使用其他配置档案时，将 `--profile web` 替换为对应档案名）。本地调试源码时，直接填入克隆后的仓库目录绝对路径或在仓库目录执行 `dsh plugin --profile web add .`。

- **启停生效**：在支持热重载的档案（如默认 `web` 档案）中，启用、停用或卸载会在下次工具调用时即时生效并恢复原生工具；关闭热重载的档案需重启 DSH 生效。
- **适用边界**：兼容作用于通过 DSH `ToolsService` 注册且带有 `sandbox_permissions` 参数的 `bash`、`pwsh`、`write`、`edit` 和 `apply_patch`；仅对当前存在的工具生效。五种工具随插件统一启用或停用。本插件尊重 DSH 条件注册和 Agent 限制：如果其他插件先在同一 Agent 作用域注册了同名工具，本插件保留该本地工具且不包装。
- **PTC 边界**：外层 PTC `run_code` 保持 DSH 原生实现，不由本插件包装；PTC 程序内的工具调用仍由各工具按自己的 DSH 权限规则处理。
- **从 `0.1.x` 升级到 `0.2.0`**：移除了 `./bash`、`./pwsh` 子路径导出与三套预设覆写补丁，升级后需重启一次 DSH；若旧自定义预设曾手工指向 `@kabxx/dsh-shell-permission-compat/bash` 或 `/pwsh`，请改回原生 `@deepseek-ai/dsh-tool-bash` / `@deepseek-ai/dsh-tool-pwsh`，保持本插件启用即可。

## 开发

运行语法检查与测试（集成测试需将 `DSH_INSTALL_DIR` 指向本机 `@deepseek-ai/dsh` 安装目录）：

```bash
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
npm run check
npm test
npm pack --dry-run
```

## 项目结构

| 路径 | 内容 |
| --- | --- |
| [`src/index.js`](src/index.js) | Host 插件入口：按 Agent 作用域动态包装 Shell 和文件工具，并同步生命周期与限制 |
| [`src/permission.js`](src/permission.js) | `sandbox_permissions` 等级判定、参数归一化与轨迹展示适配 |
| [`cordis.patch.yml`](cordis.patch.yml) | Host 插件注册补丁 |
| [`locale/`](locale/) | 插件中英文名称与说明 |
| [`test/`](test/) | 权限归一化单测与 DSH 真实模块集成测试 |

包清单见 [package.json](package.json)，开源许可见 [LICENSE](LICENSE)。
