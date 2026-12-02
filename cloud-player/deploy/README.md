# Open Slide Viewer

使用單一 AWS Amplify Hosting 應用 `open-slide-viewer`。入口與播放使用同一部署分支的兩個相鄰 HTTPS 子網域。簡報、登入工作階段和暫存檔存放在私有 S3，登入使用公司 JHT SSO。

## 上傳 Open Slide 匯出檔

1. 在本機 Open Slide 開啟簡報，選 **Download → Export as HTML**。工具可能產出單一 `.html`，或內含一個主要 HTML 與 `assets/` 的 `.zip`。
2. 登入 Viewer 後，開啟有編輯權限的簡報，點選 **發布新版**。選擇匯出的檔案類型並上傳。壓縮檔可直接上傳。
3. 發布後使用 **播放簡報**，或分享平台上的簡報網址。更新版本後，簡報網址保持相同。每次載入播放內容，後端都檢查目前登入狀態與該份簡報的觀看權限。

瀏覽器先將匯出檔上傳到私有 S3 的 `openslide/staged/`。發布時，原始 HTML 或 ZIP 保留在 `openslide/packages/`，播放用檔案存放於 `openslide/content/`。兩者都按簡報與版本區分。下架會撤下播放入口，已發布原檔依儲存保留政策留在私有 bucket。

工具列 HTML 匯出保留上游匯出格式內的功能。需要完整上游 React 播放執行環境、動態轉場或自訂互動時，可以使用同一上傳介面的原生 ZIP。保留上傳版本後，從有安裝依賴且只含一份簡報的本機工作區，以介面提供的 `--base` 路徑執行 `scripts/pack-native.mjs`，再上傳產生的 ZIP。

## AWS 部署

1. 以 [storage.yml](storage.yml) 建立專用 S3 bucket 及 Amplify Compute IAM role。設定 `AmplifyAppId`、`PortalOrigin`、`ConfigSecretName`。
2. 在 Secrets Manager 建立與 `ConfigSecretName` 同名的設定。使用同一 DNS 父網域下兩個 HTTPS origin，將 CloudFormation 輸出的 bucket 名稱填入下方 JSON。應用啟動時讀取目前的 Secret 版本，調整內容後重新部署。 [Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/userguide/retrieving-secrets.html)
3. 將 GitHub fork 的部署分支接到 `WEB_COMPUTE` 應用。建置採用儲存庫根目錄的 `amplify.yml`。在該分支設定 `OPEN_SLIDE_CONFIG_SECRET_ID`，授予範本輸出的 Compute role，並將兩個自訂網域指向同一分支。 [Amplify Compute 自訂伺服器](https://docs.aws.amazon.com/amplify/latest/userguide/deploy-express-server.html) · [分支層級 Compute role](https://docs.aws.amazon.com/amplify/latest/userguide/amplify-SSR-compute-role.html)

```json
{
  "portalOrigin": "https://portal.example.com",
  "playerOrigin": "https://player.example.com",
  "bucket": "example-open-slide-viewer",
  "allowedEmails": ["editor@johnsonfitness.com", "viewer@johnsonfitness.com"],
  "jhtSso": {
    "portalUrl": "https://sso.example.com",
    "tokenApiUrl": "https://sso-api.example.com",
    "userPoolId": "us-east-1_EXAMPLE",
    "clientId": "TRUSTED_JHT_APP_CLIENT_ID"
  },
  "permissionsMode": "api",
  "permissionsUrl": "https://permissions.example.com/adapter/check",
  "permissionsToken": "REPLACE_IN_SECRETS_MANAGER"
}
```

## JHT 身分驗證與逐份授權

1. 由 JHT SSO 維護者核准 Viewer 使用伺服器端交換流程，並在 JHT 加入入口 HTTPS origin 及同一 origin 下的 `/sso/callback`。將維護者確認的 Portal、Token API、Cognito user pool 和 app client 設入 `jhtSso`。入口只允許 `allowedEmails` 內的已驗證公司帳號。
2. 瀏覽器轉往 JHT 登入。Viewer 回呼必須出示同一瀏覽器 Cookie 對應的短效 state，再以一次性 code 向 JHT 交換 ID token。伺服器使用 `aws-jwt-verify` 查驗 Cognito JWT 的簽章、發行者、對象、用途與效期。JHT 已驗證的 `johnsonfitness.com` 帳號會取得 Viewer 的短效 Cookie 工作階段。授權與撤權查詢在伺服器執行。 [Cognito JWT 驗證](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-tokens-verifying-a-jwt.html)
3. JHT 簽發的 `custom:perms` 中，`p.openslide` 提供 `create/read/update/delete`。建立只需要集合層 `create`。後續讀取、更新與刪除必須同時符合服務層功能和指定簡報的授權。建立後可從入口複製新簡報 UUID，提供給 JHT 權限管理員。

公司維護者核定逐份授權介面後，將 `permissionsMode` 設為 `api`，並設定下方的 API 憑證。如果 JHT 確認會管理 JWT 中的 `read-<uuid>`、`update-<uuid>`、`delete-<uuid>` 功能代碼，且在撤權時作廢既有 token，可改設 `permissionsMode: "claims"`。兩種設定都以 JHT 資料為授權來源。模式或 SSO 設定缺少時，入口停用登入。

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
