const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 5174;

// 静的ファイル配信(ExcelJS/SheetJSはpublic/vendor配下に物理コピー済み。
// GitHub Pagesなどの静的ホスティングでもそのまま動くよう、node_modulesからの動的配信はしない)
app.use(express.static(path.join(__dirname, 'public')));

// Firebase → SharePoint 旧データ移行ツール(docs/sharepoint-migration.md 5-4 手順5)。
// 手元のサーバーだけで開ける(GitHub Pages / Cloudflare には public/ しか載らない)。
// サインインの戻り先(http://localhost:5174/)と同じフォルダに置く必要があるため、ルート直下で配る。
app.get('/migrate.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'scripts', 'migrate-to-sharepoint.html'));
});

app.listen(PORT, () => {
  console.log(`運転管理月報アプリ起動: http://localhost:${PORT}`);
});
