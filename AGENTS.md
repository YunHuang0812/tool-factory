# tool-factory 協作規則

- 這是 Yun 的個人小工具工廠。母規則在 `YunHuang0812/my-agent` 的 `AGENTS.md`，這裡只補充工廠規則。
- 工具一律先做 **PWA**（純前端 HTML/CSS/JS，不需要建置步驟）；需要原生功能才討論 APK。
- 新工具從 `template/` 複製到 `tools/<name>/`，並更新 `README.md` 工具清單與 `index.html`。
- 共用程式庫放 `shared/vendor/`（附授權檔），不從 CDN 載入。
- 不寫死任何個資、金鑰；客戶資料只在裝置之間傳，不上傳、不入 Git。
- 改完要實際測試（Playwright 跑兩個視窗模擬兩台裝置），附證據才能說完成。
- 有觸控畫圖的工具：整頁 `user-select: none`（輸入框除外）、`-webkit-touch-callout: none`，畫布 touchstart／touchmove 用 `passive: false` 擋預設動作；iOS 手勢要請 Yun 實機確認。
