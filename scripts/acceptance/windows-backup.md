# Windows 安装版完整恢复验收

## 运行 CI（08）

包含 `.github/workflows/windows-backup.yml` 的分支打开或更新 PR 时会自动运行。打开 PR 的 **Checks → Windows packaged backup (08) → acceptance** 查看结果。工作流已在默认分支注册后，也可在仓库的 **Actions → Windows packaged backup (08) → Run workflow** 选择候选分支运行，或在该分支的本地仓库执行：

```sh
gh workflow run windows-backup.yml --ref "$(git branch --show-current)"
```

作业在一次性 Windows 账户中构建 NSIS release 包，用 `/S` 安装并启动。CI 使用独立应用标识 `com.pinnote.acceptance`，在写入合成数据前通过 IPC 核对数据目录。在 **Install and exercise packaged backend** 日志中可找到安装包 SHA-256、WebView2 版本、校验失败提示、恢复前副本路径、附件哈希及两次重启的进程 ID。最后出现 `PASS: restored export and pre-restore library through installed IPC` 表示两次重启后的读回均通过。

## 双账户与外置盘手工验收

在独立 Windows 测试账户安装本次候选版本。记录 Windows 版本、WebView2 版本、安装包 SHA-256 和 InkPin 版本。两个测试账户 A、B 可以在同一台机器上使用，各自拥有独立数据目录。

1. 在 A 新建便签，输入两行中文和一段带缩进的代码，插入一张本地 PNG。添加一个自定义模板，修改纸色，归档第二张便签。在设置中打开数据目录，记下原图 SHA-256。
2. 从「数据与更新 → 完整备份」导出到可移动磁盘。记录导出路径和时间。将整个备份文件夹复制给 B。
3. 在 B 先建一张内容为 `恢复前保留` 的便签。选择从文件夹恢复，检查预览数目、附件和缺失引用提示，点取消。原便签应保持可编辑。
4. 再次选择同一份备份并确认。等待安装的 InkPin 重新启动，核对中文、缩进、归档、模板、设置和图片。用 `Get-FileHash` 对比恢复后的附件与 A 的原图。
5. 从 B 的 `backups/InkPin-before-*` 恢复，核对 `恢复前保留`。复制一份 A 的备份，改动其中一个附件的字节，再从该副本恢复。应显示校验失败，B 的便签保持不变。
6. 配置外置盘为自动备份位置，核对最后成功时间。弹出磁盘后触发备份，核对错误原因和原成功记录。重新接入并备份，确认成功状态更新，抽取一份自动备份重复第 3–4 步。

验收记录应包含安装包哈希、两个账户的读回结果、恢复前副本路径、附件哈希、失败提示和执行日期。当前工作区对应的 Windows 安装版结果待填写。
