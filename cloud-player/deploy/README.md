# Open Slide Viewer

使用單一 AWS Amplify Hosting 應用 `open-slide-viewer`。入口與播放使用同一部署分支的兩個相鄰 HTTPS 子網域。簡報、登入工作階段和暫存檔存放在私有 S3，應用透過 AWS SES 寄出一次性登入連結。

## 上傳 Open Slide 匯出檔

1. 在本機 Open Slide 開啟簡報，選 **Download → Export as HTML**。工具可能產出單一 `.html`，或內含一個主要 HTML 與 `assets/` 的 `.zip`。
2. 登入 Viewer 後，開啟有編輯權限的簡報，點選 **發布新版**。選擇匯出的檔案類型並上傳。壓縮檔可直接上傳。
3. 發布後使用 **播放簡報**，或分享平台上的簡報網址。更新版本後，簡報網址保持相同。每次載入播放內容，後端都檢查目前登入狀態與該份簡報的觀看權限。

瀏覽器先將匯出檔上傳到私有 S3 的 `openslide/staged/`。發布時，原始 HTML 或 ZIP 保留在 `openslide/packages/`，播放用檔案存放於 `openslide/content/`。兩者都按簡報與版本區分。下架會撤下播放入口，已發布原檔依儲存保留政策留在私有 bucket。

工具列 HTML 匯出保留上游匯出格式內的功能。需要完整上游 React 播放執行環境、動態轉場或自訂互動時，可以使用同一上傳介面的原生 ZIP。保留上傳版本後，從有安裝依賴且只含一份簡報的本機工作區，以介面提供的 `--base` 路徑執行 `scripts/pack-native.mjs`，再上傳產生的 ZIP。

## AWS 部署

1. 以 [storage.yml](storage.yml) 建立專用 S3 bucket 及 Amplify Compute IAM role。設定 `AmplifyAppId`、`PortalOrigin`、`ConfigSecretName`。啟用寄信時加上 `SenderIdentityArn` 與 `SenderEmailAddress`。SES 的寄件者須驗證，沙盒環境的收件地址也須驗證。 [SES 正式寄送](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
2. 在 Secrets Manager 建立與 `ConfigSecretName` 同名的設定。使用同一 DNS 父網域下兩個 HTTPS origin，將 CloudFormation 輸出的 bucket 名稱填入下方 JSON。應用啟動時讀取目前的 Secret 版本，調整內容後重新部署。 [Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/userguide/retrieving-secrets.html)
3. 將 GitHub fork 的部署分支接到 `WEB_COMPUTE` 應用。建置採用儲存庫根目錄的 `amplify.yml`。在該分支設定 `OPEN_SLIDE_CONFIG_SECRET_ID`，授予範本輸出的 Compute role，並將兩個自訂網域指向同一分支。 [Amplify Compute 自訂伺服器](https://docs.aws.amazon.com/amplify/latest/userguide/deploy-express-server.html) · [分支層級 Compute role](https://docs.aws.amazon.com/amplify/latest/userguide/amplify-SSR-compute-role.html)

```json
{
  "portalOrigin": "https://portal.example.com",
  "playerOrigin": "https://player.example.com",
  "bucket": "example-open-slide-viewer",
  "senderEmail": "slides@example.com",
  "allowedEmails": ["editor@example.com", "viewer@example.com"],
  "permissionsUrl": "https://permissions.example.com/adapter/check",
  "permissionsToken": "REPLACE_IN_SECRETS_MANAGER"
}
```

## 公司逐份授權

`allowedEmails` 控制哪些信箱可使用 Magic Link。Perms 後台目前以服務下的功能代碼寫入 SSO ID token 的 `custom:perms` 陣列。Viewer 的 Magic Link 工作階段需要公司另提供可依使用者和簡報 UUID 查詢的授權來源，或由公司確認另一種能支援這兩個維度的整合。電子郵件工作階段、全服務功能開關或 ID token 範例都不等於逐份簡報的授權。

`permissionsUrl` 是 Viewer 使用的介面契約。授權服務須讓 Amplify Compute 以 HTTPS 連線並接受 `Authorization: Bearer <token>`。Viewer 送出 `{ "email": "viewer@example.com", "checks": [...] }`，以以下欄位查詢。

| 動作 | `permission` | `resourceType` | `resourceId` |
| --- | --- | --- | --- |
| 新增簡報 | `openslide.create` | `openslide.collection` | `null` |
| 觀看 | `openslide.read` | `openslide.deck` | 簡報 UUID |
| 編輯資訊、上傳與發布新版 | `openslide.update` | `openslide.deck` | 簡報 UUID |
| 下架 | `openslide.delete` | `openslide.deck` | 簡報 UUID |

HTTP 200 回傳 `{ "decisions": [...] }`。各筆帶回相同的 `permission`、`resourceType`、`resourceId` 和布林值 `allowed`。缺少決定視為拒絕，服務故障或回傳錯誤時拒絕存取。機密簡報播放目前封鎖，等待公司 SSO、MFA 與指定帳號授權完成。

## 驗收

```bash
npm ci --prefix cloud-player --workspaces=false
npm test --prefix cloud-player --workspaces=false
OPEN_SLIDE_CONFIG_SECRET_ID=open-slide-viewer/config npm run build --prefix cloud-player --workspaces=false
curl --fail --silent --show-error https://portal.example.com/health
curl --fail --silent --show-error https://player.example.com/health
```

- 用允許的已驗證信箱取得登入連結。重複使用、過期或非白名單信箱皆無法建立工作階段。
- 分別上傳 HTML 與含素材的匯出 ZIP。檢查翻頁、圖片、瀏覽器全螢幕及有需要的影片效果。ZIP 上限 32 MiB，解壓後上限 64 MiB。單次資源回應上限 5 MiB，較大的影音需要支援分段請求的播放器。 [Amplify SSR 回應限制](https://docs.aws.amazon.com/amplify/latest/userguide/troubleshooting-SSR.html)
- 使用不同帳號驗證每份簡報的各項權限。撤銷觀看後，重新請求入口與素材都應遭拒絕。
