# Factory Ops 工廠營運模擬遊戲

<a href="https://omfactory.managist.today/" target="_blank" rel="noopener noreferrer">線上試玩</a>（按住 Ctrl 或 ⌘ 再點選，即可在新分頁開啟） · [English](README.md)

Factory Ops 是一款適合在作業管理課堂使用的網頁遊戲。學生可以配置機臺與輸送帶，再觀察調整一道工序會如何影響產出率、在製品數量、前置時間與利潤。遊戲介面與課程內容皆提供繁體中文及英文。

| 模式 | 玩法 | 執行環境 |
| --- | --- | --- |
| 練習路線 | 透過七個關卡練習辨識瓶頸、改善品質等概念。教師可在遊戲網址末尾加上 `?all`，預覽所有關卡。 | 瀏覽器 |
| 自由模式 | 自行規劃工廠與生產線。進度會儲存在目前的瀏覽器中，換裝置前可先匯出存檔。 | 瀏覽器 |
| 競賽 | 教師開設限時房間，讓學生以個人或小組身分參加。可依工廠淨值排名，也可指定交貨目標。學生以房間邀請碼或 QR Code 加入，教師可匯出 CSV 成績表。大型競賽可合併多個房間的排名。 | Cloudflare Worker 與 Durable Objects |

主選單提供獨立的加入競賽、主持競賽及練習畫面。主持人可在主持畫面選擇**取消競賽**，使舊入場碼失效，並停止公布排行榜。取消後，主持畫面會移除 QR Code 和入場碼。只有瀏覽器儲存的競賽仍存在且尚未取消時，才能從主選單選擇**開啟主持畫面**。競賽開始後，須輸入完整入場碼才能確認取消。選擇**修改設定並建立新競賽**，即可沿用原有設定，修改後取得新的入場碼。

自由模式與競賽可設定**起始階段**與**最高階段**。起始階段決定初始資金與已完成的研發，最高階段決定可解鎖的上限。若要專注於電子產品，可將兩者都設為第 2 階。三樓不會開放，一樓仍可供應零件。

教師備課時可參考[機臺產能表](docs/120226-v03-production-capacity.md)，查閱各機臺在不同升級等級下，每分鐘的總產量與預期良品數。

## 在自己的電腦試跑

先安裝 Git 及附有 npm 的 Node.js 22.12 或更新版本。在終端機執行下列指令，下載 v0.1.4 預覽版，並依鎖定檔安裝套件。

```sh
git clone --branch v0.1.4 https://github.com/Nepeta-Behavioral-Science-Lab/operating-factory-game.git
cd operating-factory-game
npm ci
```

若要試玩練習路線或自由模式，請執行 `npm run dev`，再開啟 Vite 顯示的本機網址（通常是 `http://localhost:5173`）。若要試玩**全部三種模式**，請改用下列指令。它會建置遊戲，並在本機啟動可儲存房間資料的 Cloudflare 執行環境，無須申請 Cloudflare 帳號。

```sh
npm run dev:server
```

開啟 `http://127.0.0.1:8787`，進入「競賽」並建立房間。接著用瀏覽器的無痕視窗開啟相同網址，輸入房間邀請碼與玩家名稱。若主持人的等候畫面出現該名玩家，即可確認競賽 API 與即時連線均可正常使用。

## 在自己的網站架設單人遊戲

執行 `npm run build`，將 **`dist/` 裡的所有檔案與目錄**複製到 HTTPS 網站的根目錄，包括建置時產生的 `assets/`。可使用 Nginx 或 Apache 等網頁伺服器。開啟網域或子網域首頁，進入一個練習關卡即可試玩。學生只需要瀏覽器。若要在同一個網站開設競賽房間，請採用下方的完整部署方式。

## 在自己的 Cloudflare 帳號架設多人競賽

Worker 提供遊戲網頁，並將 `/api/*` 請求及 WebSocket 連線交給競賽後端處理。`ROOM` 與 `CAMPAIGN` 兩個 Durable Object 繫結負責房間模擬與跨房間排名。請將網頁及後端一併部署，讓學生透過同一個網址玩遊戲及加入房間。

1. 開啟 [wrangler.jsonc](wrangler.jsonc)，將 `name` 改為自訂的 Worker 名稱。首次部署可使用自己帳號的 `workers.dev` 子網域：刪除整個 `routes` 設定，並將 `workers_dev` 改為 `true`。若使用自訂網域，請將 `omfactory.managist.today` 換成自己在 Cloudflare 管理的主機名稱，並保留 `custom_domain` 的 `true` 設定。請保留靜態檔案與 Durable Object 的繫結，以及 `migrations` 設定。
2. 在專案根目錄執行下列指令，登入 Cloudflare、執行測試並部署遊戲。

   ```sh
   npx wrangler login
   npm test
   npm run deploy
   ```

3. 開啟 Wrangler 顯示的 HTTPS 網址，依前述方法用兩個視窗測試能否加入房間。上課時，請分享**自己部署的網站網址**或房間的 QR Code。若分享 `localhost` 網址，學生連到的會是自己的裝置。

若能開啟練習關卡，卻無法加入房間，請確認網域已連到 Worker、`/api/*` 請求能送達 Worker，並檢查前端代理伺服器是否允許 WebSocket 連線升級。遊戲內的操作說明列有滑鼠、觸控與鍵盤的使用方式。

## 製作與授權

Factory Ops 由 Nepeta Behavioral Science Lab 製作。原始碼採用 [MIT 授權條款](LICENSE)。機臺及物品插圖、練習關卡文字與 `docs/` 內的說明文件採用 [CC BY-NC-SA 4.0 授權條款](LICENSE-CONTENT.md)。若為非商業教學改作這些教材，請註明原作者及修改之處，並以相同條款分享改作內容。隨附軟體的授權資訊請見[第三方軟體聲明](THIRD_PARTY_NOTICES.md)。
