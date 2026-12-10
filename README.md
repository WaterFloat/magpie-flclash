# Magpie FlClash 代理

在 Magpie 内运行的 FlClash 风格代理插件：内置 mihomo 核心，支持订阅管理、节点/规则切换，并可一键接管 Magpie 的全局代理。

## 功能
- 内置 mihomo (v1.19.33, macOS arm64)，仅监听 `127.0.0.1`，默认端口 `18090` / 控制端口 `18091`（可在插件配置中改）。
- 首次安装自动从 `~/.dsh/flclash-plugin/state.json` 导入你已有的订阅（若存在）；之后独立维护自己的配置，不依赖 DSH。
- 配置管理：添加订阅链接或粘贴 YAML、更新、启用、删除。
- 节点：分组列表、一键切换、延迟测速。
- 模式：规则 / 全局 / 直连。
- 「接管 Magpie 全局代理」开关：开启时把 `~/.config/magpie/settings.json` 的 `proxy` 设为 `http://127.0.0.1:18090`，并备份原值；关闭时恢复。Loopback 地址在 Magpie 中天然直连，本地控制端口不会经过代理。
- 核心以 detached 进程运行，Magpie 插件宿主重载不会杀掉它；15 秒看门狗在进程意外退出时自动重启。

## 安装

**从 GitHub 安装（推荐）**：

```bash
magpie plugin add github:你的用户名/magpie-flclash
```

把 `你的用户名` 换成仓库所有者。安装后如果 Magpie 已经在运行，在插件管理里把本插件关闭再打开（或重启 Magpie）以加载宿主。

**从本地目录安装（开发调试）**：

```bash
git clone https://github.com/你的用户名/magpie-flclash.git
magpie plugin add ./magpie-flclash
```

**要求**：macOS arm64（内置 mihomo 仅提供该架构）。其他系统可自行把兼容的 `mihomo` 二进制放到 `bin/` 后安装。

安装后打开 Magpie 的插件页面「FlClash 代理」，添加订阅链接或粘贴 YAML 即可开始使用（不会预置任何订阅）。

## 插件配置（可选）
```bash
magpie plugin options magpie-flclash '{"mixedPort":18090,"controllerPort":18091,"autoStart":true,"takeOverMagpie":true}'
```
查看当前配置：`magpie plugin options magpie-flclash`
页面内的开关（接管代理、自动启动、模式）会自动写入配置，通常无需手动设置。

## 只为部分供应商走代理（按供应商设置）

Magpie 支持为**每个供应商单独指定代理**，不一定要全局接管。在 Magpie 的「供应商」页面点开某个供应商的编辑弹窗，「连接 → 代理」有三个选项：

| 选项 | 效果 |
|------|------|
| 全局代理 | 跟随 Magpie 设置里的全局 proxy（即本插件「接管 Magpie 全局代理」开关写入的地址） |
| 直连 | 该供应商的请求不走代理 |
| 自定义 | 只为该供应商指定代理，支持 http/https/socks5，可附带用户名密码 |

配合本插件、只想让部分供应商走代理的步骤：
1. 在插件页面取消勾选「接管 Magpie 全局代理」，全局 proxy 恢复为空（直连）。
2. 在需要走代理的供应商编辑弹窗里选「自定义」，填入 `http://127.0.0.1:18090` 并保存。
3. 其他供应商保持「全局代理」（此时全局为空，等同直连）或直接选「直连」。

也可以反过来：保持「接管全局代理」开启，只给需要直连的少数供应商单独选「直连」，适合大多数供应商都要走代理的情况。

注意：
- 这是**供应商级别**的设置，同一供应商下的多个账号共用一个代理，不能按账号拆分。
- 选「自定义」后本插件核心必须保持运行（监听 18090）；插件被关闭或核心未启动会导致该供应商请求失败。

## 说明
- 默认不修改 macOS 系统代理或 TUN 模式，只改 Magpie 自身的全局代理设置。
- 本插件移植自 dsh-flclash（GPL-3.0），依赖 mihomo（GPL-3.0）与 js-yaml（MIT）。详见 `LICENSE` 与 `THIRD-PARTY-NOTICES.md`。
- 配置、节点、状态、密钥保存在 `~/.config/magpie/flclash-plugin/`，不会在页面里回显密钥/订阅链接以外的敏感字段。
