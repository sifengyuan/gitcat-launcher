# GitCat Launcher

在 Cursor / VS Code 状态栏一键启动并打开 GitCat。首次使用需要输入访问码，验证通过后本机会记住。

## 安装（搜不到时用这个）

扩展 ID：`sifengyuan.gitcat-launcher`

### 方式一：Open VSX 页面（推荐）

打开：https://open-vsx.org/extension/sifengyuan/gitcat-launcher

页面上点 **Download**，下载 `.vsix` 后：

1. Cursor / VS Code 按 `Cmd+Shift+P`
2. 选择 **Extensions: Install from VSIX...**
3. 选刚下载的文件，按提示 Reload

### 方式二：直接下载 VSIX（当前 0.1.13）

https://open-vsx.org/api/sifengyuan/gitcat-launcher/0.1.13/file/sifengyuan.gitcat-launcher-0.1.13.vsix

下载后：`Cmd+Shift+P` → **Extensions: Install from VSIX...**

### 方式三：命令行

```bash
# 按扩展 ID 安装（Cursor 能解析到 Open VSX 时）
cursor --install-extension sifengyuan.gitcat-launcher

# 或先下载再装
curl -L -o gitcat-launcher.vsix \
  "https://open-vsx.org/api/sifengyuan/gitcat-launcher/0.1.13/file/sifengyuan.gitcat-launcher-0.1.13.vsix"
cursor --install-extension ./gitcat-launcher.vsix
```

### VS Code 市场（仅 VS Code）

https://marketplace.visualstudio.com/items?itemName=sifengyuan.gitcat-launcher

## 功能

- 状态栏 **gitcat**：启动（如未运行）并在编辑器内打开页面
- 服务运行中：按钮变绿，右侧出现 **✕** 可关闭服务
- 默认无 CLI 时先自动全局安装；可在设置里改成 npx
- 命令 **GitCat: Install CLI Globally** / **GitCat: Reset Access Code**
- 可选自动检查全局 CLI 更新（默认每 24 小时最多一次）

## 依赖

- 本机已安装 **Node.js**（含 `npm` / `npx`）
- 网络（首次安装 CLI 或 npx 时需拉包）

## 用法

1. 点击状态栏左侧 **gitcat**，或执行命令 `GitCat: Open in Editor`
2. 快捷菜单：`GitCat: Menu`
3. 关闭服务：运行中点 **✕**，或 `GitCat: Stop Server`
4. 重新验证访问码：`GitCat: Reset Access Code`

## 设置

| 设置 | 默认 | 说明 |
|------|------|------|
| `gitcat.port` | `56488` | 服务端口 |
| `gitcat.autoUpdate` | `true` | 是否自动升级已全局安装的 CLI |
| `gitcat.preferGlobalInstall` | `true` | 无 CLI 时是否先自动全局安装（关则用 npx） |

## 启动策略

1. 探测端口是否已在听 → 是则直接打开页面  
2. 优先使用本机 `gitcat`（nvm / volta / PATH）  
3. 若开启 `preferGlobalInstall` 且无 CLI → 先全局安装  
4. 否则通过 npx 拉取 CLI 并启动  
5. 在编辑器内打开 `http://127.0.0.1:<port>`

## 日志

失败时可看临时目录下的 `gitcat-launcher.log`（扩展报错弹窗也可「查看日志」）。

## License

MIT
