# BOCHK e-Statement Batch Downloader

中银香港（BOCHK）网上银行「查询结单 / 通知书」页面批量下载油猴脚本。

## 功能

- 在 `https://its.bochk.com/eav.*` 的结单查询结果列表上方插入紧凑批量下载工具栏，按年份与月份自由勾选。
- 复用当前浏览器已登录的网银会话，串行请求官方 PDF 接口（间隔 1.3 秒），不弹出预览窗口、不改动页面表单。
- 自动按「结单/通知书类别 + 年月」命名（例如 `World Mastercard 月結單 1234-xxxx-xxxx-5678_2026-10.pdf`），替代原接口的随机数字文件名。
- 校验 PDF 文件头（`%PDF-`），若会话超时或异常不会保存损坏文件，支持中途停止与一键仅选失败项重试。

## 安装

安装 [Tampermonkey](https://www.tampermonkey.net/) 后直接打开 Raw 链接安装（支持自动更新）：

https://raw.githubusercontent.com/chasezhang1999/bochk-estatement-downloader/main/bochk-estatement-downloader.user.js

## 使用说明

1. 登录中银香港网上银行，进入「电子结单/通知书 → 查询结单/通知书」，选择分类与结单类别后点击「搜寻」。
2. 列表上方会出现批量下载栏，可按年或单月勾选需要下载的结单，点击「批量下载」。
3. 首次批量下载时，浏览器顶部会提示「允许 `its.bochk.com` 下载多个文件」，点一次「允许」即可。

## 安全说明

纯前端脚本，仅在本地浏览器已登录的网银页面内运行，不含任何账号信息、不向第三方服务器发送任何请求。
