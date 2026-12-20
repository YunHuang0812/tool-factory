# 🏭 tool-factory：Yun 的個人小工具工廠

> 一個工廠、很多小工具。每個工具都是 **PWA（網頁 App）**：iPhone、iPad、Android 都能「加到主畫面」，像 App 一樣使用。
> 需要藍牙、背景執行等手機功能時，再另外包成 APK（進階線，還沒啟用）。

🌐 **工廠網址**：https://yunhuang0812.github.io/tool-factory/
（repo 公開＋GitHub Pages，push 到 main 約 1～2 分鐘後自動更新）

## 工廠結構

```
tool-factory/
├─ index.html          工廠首頁：列出所有工具
├─ shared/vendor/      共用程式庫（PeerJS 點對點連線、pdf.js 讀 PDF）
├─ template/           新工具的起始模板（複製一份就能開工）
└─ tools/
   └─ remote-show/     🐑 小綿羊同頻板（第一個工具）
```

## 工具清單

| 工具 | 用途 | 狀態 |
|---|---|---|
| [🐑 小綿羊同頻板](tools/remote-show/) | 見客戶時手機遙控、平板播放簡報／照片／影片，雙向白板（筆記 App 式工具列） | v4 本機兩視窗測試通過（多台只看、兩指縮放、橡皮擦滑桿、分享連結），待實機測試 |
| [☑️ 待辦勾選面板](tools/todo-liff/) | 小綿羊秘書的 LIFF 半頁面板：LINE 內勾選完成待辦（資料來自驗證後的 Apps Script，本頁不存資料） | 已寫好，待填 LIFF ID 與 API 網址 |

## 新增一個工具（SOP）

1. 複製 `template/` 成 `tools/<工具英文名>/`
2. 改 `index.html`、`manifest.webmanifest` 的名稱
3. 在上面的「工具清單」和 `index.html` 加一行
4. 本機測試 → commit → push

## 安全原則

- 工具網址可能是公開的：**程式裡不寫死任何個資、金鑰、密碼**
- 客戶資料只在自己的裝置之間傳，不上傳雲端、不存進 repo
- 第三方程式庫放在 `shared/vendor/`，不在執行時從外部 CDN 載入
