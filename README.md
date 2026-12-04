# @kabxx/dsh-shell-permission-compat

面向 DeepSeek Harness 的 Shell 权限兼容插件。

- **不覆写预设**：作为独立 Host 插件动态包装每个会话可见的原生 `bash`（Linux / macOS / WSL）和 `pwsh`（原生 Windows）工具，保留原生提示词、终端卡片、后台任务与审批链路。
- **自动兼容各类预设与插件**：内置预设（`standard`、`ptc`、`cordis`）、自定义预设与无预设配置均自动生效，与覆写预设的插件（如 `@kabxx/dsh-spinejit`）天然共存且不依赖加载顺序；自动跳过不含 `sandbox_permissions` 的工具以及被子智能体限制隐藏的 Shell。
- **三档权限向下兼容**：在 `sandbox_permissions` 枚举中补上 `read-only`；当请求的最低权限已被当前沙箱满足时，直接沿用当前有效权限执行，仅在实际提权时触发原生审批：

| 当前有效权限 | 直接放行的请求值 |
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
- **适用边界**：仅作用于通过 `ToolsService` 注册的 `bash` / `pwsh`（`preset-ptc` 内层 `tools.bash` / `tools.pwsh` 会生效，外层 `run_code` 不受影响）；若其他插件已先在当前会话作用域直接注册同名 Shell 工具，本插件会自动跳过以避免冲突。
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
| [`src/index.js`](src/index.js) | Host 插件入口：按 Agent 作用域动态包装 `bash` / `pwsh` 并同步生命周期 |
| [`src/permission.js`](src/permission.js) | `sandbox_permissions` 等级判定、参数归一化与轨迹展示适配 |
| [`cordis.patch.yml`](cordis.patch.yml) | Host 插件注册补丁 |
| [`locale/`](locale/) | 插件中英文名称与说明 |
| [`test/`](test/) | 权限归一化单测与 DSH 真实模块集成测试 |

包清单见 [package.json](package.json)，开源许可见 [LICENSE](LICENSE)。
