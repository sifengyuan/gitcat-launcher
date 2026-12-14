# GitCat Launcher

在 Cursor / VS Code 状态栏一键启动并打开 [GitCat](https://www.npmjs.com/package/@calvinlee/git-cat)（`@calvinlee/git-cat`）。

## 功能

- 状态栏 **gitcat**：启动（如未运行）并在编辑器内打开页面
- 服务运行中：按钮变绿，右侧出现 **✕** 可关闭服务
- 未安装 CLI 时自动 `npx --yes @calvinlee/git-cat`（首次可能较慢）
- 命令 **GitCat: Install CLI Globally**：全局安装后启动更快
- 可选自动检查全局 CLI 更新（默认每 24 小时最多一次）

## 依赖

- 本机已安装 **Node.js**（含 `npm` / `npx`）
- 网络（首次 `npx` 或全局安装时需拉包）

## 用法

1. 点击状态栏左侧 **gitcat**，或执行命令 `GitCat: Open in Editor`
2. 快捷菜单：`GitCat: Menu`
3. 关闭服务：运行中点 **✕**，或 `GitCat: Stop Server`

## 设置

| 设置 | 默认 | 说明 |
|------|------|------|
| `gitcat.port` | `56488` | 服务端口 |
| `gitcat.autoUpdate` | `true` | 是否自动升级已全局安装的 CLI |

## 启动策略

1. 探测端口是否已在听 → 是则直接打开页面  
2. 优先使用本机 `gitcat`（nvm / volta / PATH）  
3. 否则 `npx --yes @calvinlee/git-cat start --port <port> --no-open`  
4. 在编辑器内打开 `http://127.0.0.1:<port>`

## 日志

失败时可看临时目录下的 `gitcat-launcher.log`（扩展报错弹窗也可「查看日志」）。

## License

MIT
