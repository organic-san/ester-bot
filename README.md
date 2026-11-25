# ester-bot

| 中文 | 日本語 |
|-|-|
| 你在這裡 | [日本語](README.ja.md) |

`ester-bot` 是一個自 2021 年起持續開發的多功能 Discord 機器人，目前在約 1,600 個伺服器中運作。機器人整合了伺服器管理、即時資訊推播、日常工具與互動遊戲等功能，從初期開發、架構重構到長期線上維護皆由個人獨立完成。作為伺服器營運的基礎設施，以長期穩定運作與服務不中斷作為主要目標。

若要將機器人加入伺服器，或查詢各指令的用法與權限需求，請參閱 [ester-bot 使用說明](https://organic-san.gitbook.io/esterbot.help/)（GitBook）。

---

## 功能介紹

- 等級系統：成員在伺服器內發言或互動時會累積經驗值並計算排行，加上發言冷卻避免刷等。管理員可依需求開啟或關閉等級系統，並設定升等提醒訊息的發送位置。
- 歡迎與送別訊息系統：有新成員加入時，會即時生成並傳送一張帶有成員頭像與名稱的歡迎圖片；成員離開時也會送出送別訊息。各伺服器可依需求調整開關、傳送頻道與訊息內容。
- 地震報告系統：定時讀取台灣中央氣象署的開放資料，發生地震時將震央、規模與報告圖廣播至已設定的頻道。
- 快艇骰子：讓 1 到 4 位玩家透過私訊同步擲骰、保留骰子，並依骰面組合選擇計分格累計分數，同時記錄跨伺服器的歷史與本週最高分。
- 五子棋：每步即時繪製棋盤圖片，除了雙人私訊對戰與頻道觀戰之外，也可以和機器人對弈。
- 小型娛樂：較輕量的遊戲包含 Wordle、踩地雷、1A2B 猜數字、圈圈叉叉、猜拳與延遲開獎的骰子等。
- 其他功能：實用工具包含機器人重啟也不會中斷的長期計時器、跨伺服器與動態表情符號轉換、伺服器自訂自動回覆、反應投票與英文單字查詢等。

---

## 資料架構

專案在長期運作的過程中歷經兩次主要架構重構。第一次配合 Discord 平台規範改為斜線指令架構；第二次則是因應伺服器數量增加後，原本以 JSON 檔案儲存資料並常駐於記憶體的做法在維護性與資源消耗上逐漸受限，因而改採 SQLite 作為資料的儲存方式，並重新劃分資料階層與事件模組。現行的快取控管、跨重啟計時器與自動備份等機制，也都是在維持多伺服器長期穩定運作的考量下逐步導入。

```text
Discord API <──> DiscordAccess
                   │
                   ├──▶ GuildDataMap       ──┐  ← 地震廣播、每日備份
                   │         │               │
                   │         ▼               │
                   │     GuildData         ──┤  ← /welcome-message、/auto-reply、表情符號轉換
                   │         │               │
                   │         ▼               │
                   │       User            ──┤  ← /levels、訊息經驗值累積
                   │                         │
                   └──▶ Timer / Record DAO ──┤  ← /timer、全域統計、地震時間戳記
                                             ▼
                                        SQLite (DB)
```

資料庫由 [`DB`](class/database.js) 統一維護單一 SQLite 連線，應用層則根據 Discord 的結構切分為三層物件：[`GuildDataMap`](class/guildDataMap.js) 管理伺服器集合，[`GuildData`](class/guildData.js) 對應單一伺服器的設定與成員清單，[`User`](class/guildUser.js) 負責該伺服器內單一成員的狀態。分成三層的目的在於讓不同範圍的功能只存取所需的層級：`GuildDataMap` 負責處理地震廣播與每日備份；`GuildData` 負責管理歡迎訊息、自動回覆與表情符號轉換的設定；`User` 層則進一步處理等級查詢與訊息經驗值累積。

各功能沿著資料階層取得對應物件，資料庫尚未建立的伺服器或成員會在首次存取時自動初始化。由於所有設定與持久資料皆存放於 SQLite，記憶體中的物件僅作為可回收的兩層 TTL 快取，伺服器層閒置 24 小時、成員層閒置 1 小時後自動釋放。同時，經驗值發言冷卻與伺服器資訊每 5 分鐘一次的寫入節流等短期執行期狀態保存在快取中的物件內，在降低磁碟寫入頻率的同時，避免重啟或快取回收造成資料遺失。

不屬於單一伺服器生命週期的資料獨立於三層結構之外，透過專用 DAO 直接存取 SQLite。[`Timer`](class/timer.js) 獨立儲存計時器紀錄，使啟動時的復原流程無須載入所有伺服器物件。[`commands/timer.js`](commands/timer.js) 針對 Node.js 的單次計時上限自動分段排程以支援最長 90 天倒數，並在觸發前再次查詢資料庫，避免已刪除的計時器誤發。[`Record`](class/record.js) 維護全域統計與最新地震時間戳記，地震廣播時亦直接以 SQL 查詢已訂閱頻道。此外，系統每日透過 SQLite 的線上備份機制在不中斷服務的前提下建立快照並保留 7 天，收到終止訊號時則由 [`ester.js`](ester.js) 依序停止排程、釋放快取並關閉資料庫連線。

---

## 模組化

重構前的版本將啟動流程、斜線指令與各類事件監聽集中於近 900 行的 `ester.js`，各功能之間耦合度高，修改單一模組容易影響其他行為。模組化重構的核心目標在於隔離功能邊界，使新增、修改或停用特定功能時不需更動主程式入口。

系統以 [`DiscordAccess`](class/discordAccess.js) 作為程式碼與 `discord.js` 之間唯一的介面層。其餘模組不直接持有原始 `Client` 物件，而是透過該介面註冊事件、檢查權限、查詢指令與回報附帶錯誤堆疊的錯誤紀錄。將 Client 邊界集中後，因應多伺服器運作的訊息與成員快取上限及定期清理策略也能統一管理。跨文字頻道、公告頻道與討論串的 Webhook 重複使用與管理邏輯則抽離至 [`WebhookManager`](class/webhookManager.js)，供自動與指令式表情符號轉換共用。

在平台邊界之上，主動觸發的指令與被動執行的事件處理分離為兩組資料夾。每個指令拆分成個別獨立的檔案配置於 `commands/`，依統一介面匯出指令定義與執行函式。[`ester.js`](ester.js) 於啟動時動態掃描資料夾內的檔案並完成註冊，部署腳本亦讀取相同資料夾向 Discord API 同步，新增指令時無須維護額外的路由設定。共通流程與背景監聽則置於 `models/` 作為獨立子系統：[`models/interactions.js`](models/interactions.js) 集中處理所有斜線指令的權限驗證、統計紀錄與例外捕捉，按鈕互動、地震輪詢、表情符號轉換與自動回覆等模組則各自獨立掛載，彼此不直接相依。

---

## 啟動方式

Node.js（`>= 18`） / `discord.js` v14 / `better-sqlite3` / `node-canvas` / `axios`

啟動前先於專案根目錄建立 `.env`：

```env
# 用於機器人運行資料
DCKEY_TOKEN=
BOT_INVITE_LINK=
EMBEDCOLOR=#ffdd66

# 用於發布日誌
CHECK_CH_ID=
CHECK_CH_ID2=
DAILYINFOCH_ID=
LIFETIME_CH_ID=

# 用於註冊斜線指令
MAINGUILD_ID=
BOT_ID=

# 用於通知與權限過濾
OWNER1ID=
OWNER2ID=

# 用於資料庫架構
DATABASE_URL=data/server_data.db
MAINTABLE=server_data
USERTABLE=user_data
REACTIONTABLE=reaction_data
RECORDTABLE=record
TIMERTABLE=timers

# 用於發布地震消息
CWBKEY=

# 啟動控制
LOADTIME=2
```

安裝相依套件並啟動：

```bash
npm install   # 安裝相依套件
npm run init  # 初始化 SQLite 資料表
npm run sg    # 註冊斜線指令
npm start     # 啟動機器人
```
