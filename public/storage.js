// データアクセス層。vehicles.js/trip-entry.js/report.jsはこのファイルの関数経由でのみ
// データに触れる。車両マスタ・運転記録(月報・給油記録)ともにSharePointのリストと
// 同期する(syncVehiclesFromCloud/syncLogDayToCloud/syncLogMetaToCloud/syncMonthlyLogFromCloud等)。
// 管理者向けの提出状況一覧(fetchSubmissionStatusForMonth)だけは、移行の手順4まで Firebase のまま。
// ローカル保存(localStorage)は常に即座に完了し、クラウド送信はその後バックグラウンドで行う。

const VEHICLES_KEY = 'ug_vehicles';
const LOG_PREFIX = 'ug_log_';
const LOG_INDEX_KEY = 'ug_log_index';

// 事業所名リスト(社内の支払伝票・振替伝票アプリの事業所マスタと同一)
const OFFICE_NAMES = ['本店', '東関東支店', '横浜支店', '大阪支店', '名古屋支店', '仙台支店', '北関東支店'];

const FIXED_CHECKLIST_ITEMS = [
  'ブレーキ(ききが十分か・ブレーキの液量が適当か・駐車ブレーキの引きしろが適当か)',
  'タイヤ(空気圧が適当か・亀裂損傷はないか・異常な磨耗はないか・溝の深さが十分であるか)',
  'バッテリー(液量が適当であるか)',
  'エンジン(冷却水の量はよいか・エンジンオイルの量はよいか・異音はないか・低速及び加速の状態が良好であるか)',
  '灯火装置及び方向指示器(点灯又は点滅具合はよいか・汚れ及び損傷はないか)',
  'ウインド・ウォッシャー及びワイパー(噴射状態の不良はないか・払拭状態はよいか)'
];

function generateId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return 'id_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

function sanitizeFilename(name) {
  return String(name ?? '').replace(/[\\/:*?"<>|]/g, '_');
}

function sanitizeKey(s) {
  return String(s || '').trim().replace(/\s+/g, '_').replace(/[^\w\-぀-ヿ一-鿿]/g, '');
}

function vehicleManagerOf(v) {
  return v.vehicleManager ?? v.defaultManager ?? v.driverName ?? '';
}

// 車両管理者のメールアドレス(差戻しメールの宛先・入力用URLの送付先に使う)。
// 未登録は空文字。nullを使わないのは、Firebaseが値がnullのキーをPUT時に丸ごと
// 削除してしまい、登録済みのアドレスを消しても他端末へ伝わらないため。
function vehicleManagerEmailOf(v) {
  return (v && v.managerEmail) || '';
}

// 私有車の使用許可期限が過ぎているか(社有車・未設定は常にfalse)。
function isPermitExpired(v) {
  return v.vehicleType === 'private' && !!v.permitExpiryDate && v.permitExpiryDate < todayIso();
}

// 運転記録・給油記録の車両選択に出してよいか(使用中フラグ かつ 許可期限切れでない)。
function isVehicleUsable(v) {
  return v.active !== false && !isPermitExpired(v);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

// 日付は必ずローカル(端末のタイムゾーン)基準で組み立てる。toISOString()はUTCを返すため、
// JST(UTC+9)では毎日00:00〜08:59の間だけ前日の日付になり、朝の出庫時にQRを読むと
// 前日が選ばれてしまっていた。
function isoDateOf(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function todayIso() {
  return isoDateOf(new Date());
}

function vehicleRefFor(vehicleId, privateCarLabel) {
  return vehicleId ? vehicleId : `private:${sanitizeKey(privateCarLabel)}`;
}

function monthlyLogKey(vehicleRef, year, month) {
  return `${vehicleRef}_${year}_${month}`;
}

// ---------------- 社有車マスタ ----------------
function loadVehicles() {
  try { return JSON.parse(localStorage.getItem(VEHICLES_KEY)) || []; }
  catch { return []; }
}

function saveVehicles(list) {
  localStorage.setItem(VEHICLES_KEY, JSON.stringify(list));
}

// ---------------- Firebase Realtime Database(提出状況一覧だけが使用中。SharePoint移行の手順4で削除する) ----------------
// Firebase SDKは使わず、素のfetch()のみで読み書きする(ビルド不要という既存方針に合わせる)。
// ルールは firebase/database.rules.json が正(匿名認証必須。コレクション全体の置き換えは禁止)。
// DB URLの末尾にスラッシュは付けない。
const FIREBASE_DB_URL = 'https://unten-geppo-webapp-default-rtdb.firebaseio.com';

// ---------------- Firebase匿名認証 ----------------
// Firebase SDKは使わず、Identity Toolkit REST APIのみで匿名認証する(既存方針を維持)。
// 一度サインインしたらリフレッシュトークンをlocalStorageへ保存して使い回し、毎回
// 新しい匿名ユーザーを作らないようにする。IDトークンは1時間で失効するため、期限が
// 近ければ同じリフレッシュトークンで更新する(このWeb APIキーはFirebaseの設計上、
// 公開しても問題ない値。実際のアクセス制御はデータベース側のルールで行う)。
const FIREBASE_API_KEY = 'AIzaSyDoZPZmb14J2Zu3WXgyD6A8eeSy1Nyz0_g';
const FIREBASE_REFRESH_TOKEN_KEY = 'ug_firebase_refresh_token';

let cachedIdToken = null;
let cachedIdTokenExpiresAt = 0;
let authTokenPromise = null; // 同時に複数箇所から呼ばれても通信を1回にまとめるための共有Promise

async function signInAnonymously() {
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true })
  });
  if (!res.ok) throw new Error('Firebase匿名サインインに失敗しました: ' + res.status);
  const data = await res.json();
  return { idToken: data.idToken, refreshToken: data.refreshToken, expiresIn: data.expiresIn };
}

async function refreshAuthToken(refreshToken) {
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`
  });
  if (!res.ok) throw new Error('Firebaseトークン更新に失敗しました: ' + res.status);
  const data = await res.json();
  return { idToken: data.id_token, refreshToken: data.refresh_token, expiresIn: data.expires_in };
}

async function ensureAuthToken() {
  const now = Date.now();
  if (cachedIdToken && now < cachedIdTokenExpiresAt) return cachedIdToken;
  if (authTokenPromise) return authTokenPromise;

  authTokenPromise = (async () => {
    const storedRefreshToken = localStorage.getItem(FIREBASE_REFRESH_TOKEN_KEY);
    let result;
    try {
      result = storedRefreshToken ? await refreshAuthToken(storedRefreshToken) : await signInAnonymously();
    } catch {
      // 保存済みのリフレッシュトークンが無効化されている場合等は、新規サインインへフォールバックする
      result = await signInAnonymously();
    }
    cachedIdToken = result.idToken;
    cachedIdTokenExpiresAt = now + Number(result.expiresIn) * 1000 - 60000; // 60秒手前で期限切れ扱いにする
    localStorage.setItem(FIREBASE_REFRESH_TOKEN_KEY, result.refreshToken);
    return cachedIdToken;
  })();

  try {
    return await authTokenPromise;
  } finally {
    authTokenPromise = null;
  }
}

// Firebase Realtime DatabaseへのURLを認証トークン付きで組み立てて呼び出すヘルパー。
// 以降のFirebase呼び出しは、直接fetchせず必ずこれ経由にする。
async function firebaseFetch(path, options = {}) {
  const token = await ensureAuthToken();
  const sep = path.includes('?') ? '&' : '?';
  return fetch(`${FIREBASE_DB_URL}${path}${sep}auth=${token}`, options);
}

// ---------------- SharePoint(Microsoft Graph)共通 ----------------
// docs/sharepoint-migration.md の 5-2。通信は auth.js の graphFetch() だけを使う。
// リストの列は英字の内部名で作ってあり、Graph では内部名で読み書きする。
const SP_HOST = 'yudensha1.sharepoint.com';
const SP_SITE_PATH = '/sites/yec-apps';
const SP_LIST_VEHICLES = '車両マスタ';

// 書き込みが権限不足(403)で断られたことを呼び出し側へ伝えるための印
class SpForbiddenError extends Error {}

let spSiteIdPromise = null;
const spListIdPromises = {};

async function spJson(res, what) {
  if (res.status === 403) throw new SpForbiddenError(`${what}: 403`);
  if (!res.ok) throw new Error(`${what}: ${res.status}`);
  return res.status === 204 ? null : res.json();
}

// サイトIDは起動後1回だけ取りに行く(失敗したら次回やり直す)
function spSiteId() {
  if (!spSiteIdPromise) {
    spSiteIdPromise = graphFetch(`/sites/${SP_HOST}:${SP_SITE_PATH}?$select=id`)
      .then((res) => spJson(res, 'サイトの取得'))
      .then((data) => data.id)
      .catch((err) => { spSiteIdPromise = null; throw err; });
  }
  return spSiteIdPromise;
}

// リストは表示名で探す(車両マスタはURLが Lists/List2/ のため、URLでは探さない)
function spListId(displayName) {
  if (!spListIdPromises[displayName]) {
    spListIdPromises[displayName] = (async () => {
      const siteId = await spSiteId();
      const lists = await spGetAll(`/sites/${siteId}/lists?$select=id,displayName`);
      const found = lists.find((l) => l.displayName === displayName);
      if (!found) throw new Error(`リスト「${displayName}」が見つかりません`);
      return found.id;
    })().catch((err) => { delete spListIdPromises[displayName]; throw err; });
  }
  return spListIdPromises[displayName];
}

async function spItemsPath(displayName) {
  return `/sites/${await spSiteId()}/lists/${await spListId(displayName)}/items`;
}

// ページング(@odata.nextLink)を最後までたどって全件返す
async function spGetAll(path, headers) {
  const all = [];
  let next = path;
  while (next) {
    const data = await spJson(await graphFetch(next, { headers }), '一覧の取得');
    all.push(...(data.value || []));
    next = data['@odata.nextLink'] || null;
  }
  return all;
}

// OData の文字列リテラル('...')用。' は '' に重ねる
function spQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// 「日付のみ」の列と、アプリ内の 'YYYY-MM-DD' の変換はこの2つだけで行う。
// Graph は UTC の ISO 文字列で返す(サイトが東京時間なら 12/10 は '2026-12-09T15:00:00Z')ので、
// 日本時間に直してから日付を取る。書くときは日本時間の正午で送り、サイトのタイムゾーンが
// 東京でもUTCでも同じ日付になるようにする。
function spDateToIso(value) {
  if (!value) return '';
  const jst = new Date(Date.parse(value) + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

function isoToSpDate(iso) {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso || '') ? `${iso}T12:00:00+09:00` : null;
}

// ---------------- 車両マスタのクラウド同期(SharePoint「車両マスタ」) ----------------
// 一般社員は閲覧のみで、編集は SharePoint の権限で断られる(403)。そのときは
// { ok: false, forbidden: true } を返し、画面側で「管理者のみ編集できます」と出す。
const SP_VEHICLE_TYPE = { company: '社有車', private: '私有車' };

function vehicleFromSpItem(item) {
  const f = item.fields || {};
  return {
    id: f.VehicleId || '',
    plateNumber: f.Title || '',
    vehicleType: f.VehicleType === SP_VEHICLE_TYPE.private ? 'private' : 'company',
    nickname: f.Nickname || '',
    officeName: f.OfficeName || '',
    vehicleManager: f.VehicleManager || '',
    managerEmail: f.ManagerEmail || '',
    permitExpiryDate: spDateToIso(f.PermitExpiryDate),
    active: f.Active !== false,
    qrToken: f.QrToken || ''
  };
}

// 空にしたい列は null を送る(選択肢・日付の列は '' を受け付けないため)
function vehicleToSpFields(v) {
  return {
    Title: v.plateNumber || '',
    VehicleId: v.id,
    VehicleType: SP_VEHICLE_TYPE[v.vehicleType] || SP_VEHICLE_TYPE.company,
    Nickname: v.nickname || null,
    OfficeName: v.officeName || null,
    VehicleManager: vehicleManagerOf(v) || null,
    ManagerEmail: v.managerEmail || null,
    PermitExpiryDate: v.vehicleType === 'private' ? isoToSpDate(v.permitExpiryDate) : null,
    Active: v.active !== false,
    QrToken: v.qrToken || null
  };
}

const VEHICLE_SP_SELECT = 'id,fields&$expand=fields($select=Title,VehicleId,VehicleType,Nickname,OfficeName,VehicleManager,ManagerEmail,PermitExpiryDate,Active,QrToken)';

async function fetchVehicleItemsFromSp() {
  const path = await spItemsPath(SP_LIST_VEHICLES);
  return spGetAll(`${path}?$select=${VEHICLE_SP_SELECT}&$top=500`);
}

async function findVehicleItemId(vehicleId) {
  const path = await spItemsPath(SP_LIST_VEHICLES);
  const items = await spGetAll(`${path}?$select=id&$filter=fields/VehicleId eq ${spQuote(vehicleId)}`);
  return items.length ? items[0].id : null;
}

// VehicleId で探して、あれば PATCH・無ければ POST。同時に新規作成されて
// 固有の値の制約で 409 になったら、探し直して PATCH する。
async function upsertVehicleToSp(vehicle) {
  const path = await spItemsPath(SP_LIST_VEHICLES);
  const fields = vehicleToSpFields(vehicle);
  let itemId = await findVehicleItemId(vehicle.id);
  if (!itemId) {
    const res = await graphFetch(path, { method: 'POST', body: { fields } });
    if (res.status !== 409) { await spJson(res, '車両の登録'); return; }
    itemId = await findVehicleItemId(vehicle.id);
    if (!itemId) throw new Error('車両の登録: 409');
  }
  await spJson(await graphFetch(`${path}/${itemId}/fields`, { method: 'PATCH', body: fields }), '車両の更新');
}

function vehicleWriteFailure(err) {
  return { ok: false, forbidden: err instanceof SpForbiddenError };
}

async function syncVehiclesFromCloud() {
  try {
    const list = (await fetchVehicleItemsFromSp()).map(vehicleFromSpItem).filter((v) => v.id);
    saveVehicles(list);
    return list;
  } catch {
    return loadVehicles();
  }
}

async function pushVehicleToCloud(vehicle) {
  const list = loadVehicles();
  const idx = list.findIndex((v) => v.id === vehicle.id);
  const finalVehicle = idx >= 0
    ? { ...list[idx], ...vehicle }
    : { ...vehicle, id: vehicle.id || generateId() };
  try {
    await upsertVehicleToSp(finalVehicle);
  } catch (err) {
    return vehicleWriteFailure(err);
  }
  const newList = idx >= 0 ? list.map((v, i) => (i === idx ? finalVehicle : v)) : [...list, finalVehicle];
  saveVehicles(newList);
  return { ok: true, vehicle: finalVehicle };
}

async function deleteVehicleFromCloud(vehicleId) {
  try {
    const itemId = await findVehicleItemId(vehicleId);
    if (itemId) {
      const path = await spItemsPath(SP_LIST_VEHICLES);
      const res = await graphFetch(`${path}/${itemId}`, { method: 'DELETE' });
      if (res.status !== 404) await spJson(res, '車両の削除');
    }
  } catch (err) {
    return vehicleWriteFailure(err);
  }
  const list = loadVehicles().filter((v) => v.id !== vehicleId);
  saveVehicles(list);
  return { ok: true };
}

// Excel取込の確定時に、マージ済みの車両一覧をまとめて書く。SharePoint の今の内容と比べて
// 変わった車両・増えた車両だけを、Graph の $batch で20件ずつ送る。listに無い車両は消さない。
async function pushVehiclesToCloud(list) {
  try {
    const path = await spItemsPath(SP_LIST_VEHICLES);
    const current = new Map();
    (await fetchVehicleItemsFromSp()).forEach((item) => {
      const v = vehicleFromSpItem(item);
      if (v.id) current.set(v.id, { itemId: item.id, fields: JSON.stringify(vehicleToSpFields(v)) });
    });

    const requests = [];
    list.forEach((v) => {
      const fields = vehicleToSpFields(v);
      const cur = current.get(v.id);
      if (cur && cur.fields === JSON.stringify(fields)) return;
      requests.push(cur
        ? { method: 'PATCH', url: `${path}/${cur.itemId}/fields`, body: fields }
        : { method: 'POST', url: path, body: { fields } });
    });

    for (let i = 0; i < requests.length; i += 20) {
      const chunk = requests.slice(i, i + 20).map((r, n) => ({
        id: String(n + 1), method: r.method, url: r.url,
        headers: { 'Content-Type': 'application/json' }, body: r.body
      }));
      const data = await spJson(await graphFetch('/$batch', { method: 'POST', body: { requests: chunk } }), '車両の一括保存');
      const failed = (data.responses || []).filter((r) => r.status >= 300);
      if (failed.some((r) => r.status === 403)) throw new SpForbiddenError('車両の一括保存: 403');
      if (failed.length) throw new Error(`車両の一括保存: ${failed.map((r) => r.status).join(',')}`);
    }
  } catch (err) {
    return vehicleWriteFailure(err);
  }
  saveVehicles(list);
  return { ok: true };
}

// ---------------- 月報レコード ----------------
function loadLogIndex() {
  try { return JSON.parse(localStorage.getItem(LOG_INDEX_KEY)) || []; }
  catch { return []; }
}

function saveLogIndex(list) {
  localStorage.setItem(LOG_INDEX_KEY, JSON.stringify(list));
}

function loadMonthlyLog(vehicleRef, year, month) {
  try { return JSON.parse(localStorage.getItem(LOG_PREFIX + monthlyLogKey(vehicleRef, year, month))); }
  catch { return null; }
}

function createEmptyMonthlyLog(vehicleRef, year, month, meta = {}) {
  const days = {};
  for (let d = 1; d <= 31; d++) {
    // fuelSlipChecked(給油伝票の照合印)はnullではなくfalseを初期値にする。Firebaseは
    // PUT時に値がnullのキーを丸ごと削除するため、nullだと「チェックを外した」状態が
    // 他端末へ伝わらない(値の無いキー=未設定と区別が付かない)。
    days[d] = { meterReading: null, destination: '', driver: '', alcoholCheckBefore: null, alcoholCheckAfter: null, fuelAdded: null, fuelSlipChecked: false, updatedAt: null, updatedBy: null };
  }
  return {
    key: monthlyLogKey(vehicleRef, year, month),
    vehicleId: meta.vehicleId ?? null,
    privateCarLabel: meta.privateCarLabel ?? null,
    year, month,
    days,
    // 項目文言はFIXED_CHECKLIST_ITEMSから表示時に都度参照する(ここではresultだけ保持する)。
    // レコードに文言を焼き込まないことで、将来文言を直しても既存データの表示が自動的に追従する。
    checklistMid: FIXED_CHECKLIST_ITEMS.map(() => ({ result: null })),
    checklistEnd: FIXED_CHECKLIST_ITEMS.map(() => ({ result: null })),
    // 未確定は空文字(nullは使わない)。Firebase Realtime DatabaseはPUT時に値がnullの
    // キーを丸ごと削除するため、差戻し等で「確定済み→未確定」に戻すと、他端末が読み込んだ
    // 際にそのフィールド自体が存在しない(undefined)扱いになり、ローカルの古い確定値が
    // 上書きされず残ってしまう。空文字ならFirebase上にも値として残るため、この問題を避けられる。
    issuerConfirmedAt: '',
    safetyManagerConfirmedAt: '',
    safetyManagerName: '',
    // 発行者の押印。提出(issuerConfirmedAt)とは別で、押した分だけ帳票に印が出る。
    // 未押印は空文字にする(上と同じ理由。nullだとFirebaseがキーごと消すため)。
    issuerStampName: '',
    issuerStampTitle: '',
    issuerStampDate: '',
    // 月末の入庫時メーター指針(km)。未入力は空文字(上と同じ理由)。翌月の出庫時メーター
    // 指針が入っている間はそちらを優先して使う(app.js の monthEndMeter)。
    endMeter: '',
    metaUpdatedAt: null,
    updatedAt: new Date().toISOString()
  };
}

function getOrCreateMonthlyLog(vehicleRef, year, month, meta = {}) {
  return loadMonthlyLog(vehicleRef, year, month) || createEmptyMonthlyLog(vehicleRef, year, month, meta);
}

// クラウド同期時(syncMonthlyLogFromCloud)は、マージ済みレコードのupdatedAtを
// 「今」に上書きしてはいけない(次回のマージ比較が壊れるため)。そのため
// 「そのまま保存するだけ」のwriteMonthlyLogRawと、「今の時刻に更新してから保存する」
// saveMonthlyLogを分離する。ローカルでの通常保存は引き続きsaveMonthlyLogを使う。
function writeMonthlyLogRaw(record) {
  const vehicleRef = vehicleRefFor(record.vehicleId, record.privateCarLabel);
  localStorage.setItem(LOG_PREFIX + record.key, JSON.stringify(record));

  const index = loadLogIndex();
  const existing = index.findIndex((e) => e.key === record.key);
  const entry = {
    key: record.key, vehicleRef,
    vehicleId: record.vehicleId, privateCarLabel: record.privateCarLabel,
    year: record.year, month: record.month, updatedAt: record.updatedAt
  };
  if (existing >= 0) index[existing] = entry; else index.push(entry);
  saveLogIndex(index);
  return record;
}

function saveMonthlyLog(record) {
  record.updatedAt = new Date().toISOString();
  return writeMonthlyLogRaw(record);
}

// 運転記録入力画面から1日分を保存する際の便利関数
function saveTripDay(vehicleRef, year, month, day, dayData, meta = {}) {
  const record = getOrCreateMonthlyLog(vehicleRef, year, month, meta);
  record.days[day] = { ...record.days[day], ...dayData, updatedAt: new Date().toISOString(), updatedBy: meta.updatedBy || null };
  return saveMonthlyLog(record);
}

// 給油量だけを後日追記する(他の項目には触れず、既存の出庫時メーター等を消さない)
function saveFuelOnly(vehicleRef, year, month, day, fuelAdded, meta = {}) {
  const record = getOrCreateMonthlyLog(vehicleRef, year, month, meta);
  record.days[day] = { ...record.days[day], fuelAdded, updatedAt: new Date().toISOString(), updatedBy: meta.updatedBy || record.days[day].updatedBy || null };
  return saveMonthlyLog(record);
}

function listMonthlyLogKeysForVehicle(vehicleRef) {
  return loadLogIndex().filter((e) => e.vehicleRef === vehicleRef);
}

// ---------------- 運転記録・給油記録のクラウド同期(SharePoint) ----------------
// 月報レコードは、日ごとのデータを「運転月報」リスト(1台×1日=1行、Title=`${key}_${day}`)へ、
// それ以外を「運転月報_月次」リスト(1台×1か月=1行、Title=key)へ書く。こうすることで、
// Aさんが5日分・Bさんが8日分を別々の端末で保存しても、それぞれ別の行に書き込まれ、
// 互いの入力を上書きしない。
//
// マージの比較には各行の更新日時(lastModifiedDateTime、サーバーの時刻)を使う。送信に成功したら
// ローカルの updatedAt / metaUpdatedAt もサーバーの更新日時に合わせ、端末の時計のずれで
// 他の人の後からの入力に負けないようにする。
const SP_LIST_DAYS = '運転月報';
const SP_LIST_MONTHS = '運転月報_月次';

// Title → アイテムID。毎回検索しなくて済むように覚えておく(消されていたら検索し直す)
const spLogItemIds = new Map();

function parseMonthlyLogKey(key) {
  const m = String(key).match(/^(.*)_(\d+)_(\d+)$/);
  return m ? { vehicleRef: m[1], year: Number(m[2]), month: Number(m[3]) } : null;
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function dayToSpFields(key, day, dayData) {
  const parsed = parseMonthlyLogKey(key);
  return {
    Title: `${key}_${day}`,
    LogKey: key,
    VehicleRef: parsed.vehicleRef,
    Year: parsed.year,
    Month: parsed.month,
    Day: Number(day),
    MeterReading: numberOrNull(dayData.meterReading),
    Destination: dayData.destination || null,
    Driver: dayData.driver || null,
    AlcoholBefore: numberOrNull(dayData.alcoholCheckBefore),
    AlcoholAfter: numberOrNull(dayData.alcoholCheckAfter),
    FuelAdded: numberOrNull(dayData.fuelAdded),
    FuelSlipChecked: !!dayData.fuelSlipChecked
  };
}

function dayFromSpItem(item) {
  const f = item.fields || {};
  const num = (v) => (typeof v === 'number' ? v : null);
  return {
    meterReading: num(f.MeterReading),
    destination: f.Destination || '',
    driver: f.Driver || '',
    alcoholCheckBefore: num(f.AlcoholBefore),
    alcoholCheckAfter: num(f.AlcoholAfter),
    fuelAdded: num(f.FuelAdded),
    fuelSlipChecked: f.FuelSlipChecked === true,
    updatedAt: item.lastModifiedDateTime || null,
    // 入力した人は SharePoint の「更新者」。取れないときは運転者名
    updatedBy: (item.lastModifiedBy && item.lastModifiedBy.user && item.lastModifiedBy.user.displayName) || f.Driver || null
  };
}

function metaToSpFields(key, metaData) {
  const parsed = parseMonthlyLogKey(key);
  return {
    Title: key,
    VehicleRef: parsed.vehicleRef,
    VehicleId: metaData.vehicleId || null,
    PrivateCarLabel: metaData.privateCarLabel || null,
    Year: parsed.year,
    Month: parsed.month,
    ChecklistMid: JSON.stringify(metaData.checklistMid || []),
    ChecklistEnd: JSON.stringify(metaData.checklistEnd || []),
    EndMeter: numberOrNull(metaData.endMeter),
    IssuerConfirmedAt: metaData.issuerConfirmedAt || null,
    IssuerStampName: metaData.issuerStampName || null,
    IssuerStampTitle: metaData.issuerStampTitle || null,
    IssuerStampDate: isoToSpDate(metaData.issuerStampDate),
    SafetyManagerConfirmedAt: metaData.safetyManagerConfirmedAt || null,
    SafetyManagerName: metaData.safetyManagerName || null
  };
}

// アプリ内では「未設定」を空文字で持つ(Firebase時代からの約束。画面側はそれを前提にしている)
function metaFromSpItem(item) {
  const f = item.fields || {};
  const parseList = (s) => { try { const v = JSON.parse(s); return Array.isArray(v) ? v : null; } catch { return null; } };
  return {
    checklistMid: f.ChecklistMid ? parseList(f.ChecklistMid) : null,
    checklistEnd: f.ChecklistEnd ? parseList(f.ChecklistEnd) : null,
    issuerConfirmedAt: f.IssuerConfirmedAt || '',
    safetyManagerConfirmedAt: f.SafetyManagerConfirmedAt || '',
    safetyManagerName: f.SafetyManagerName || '',
    issuerStampName: f.IssuerStampName || '',
    issuerStampTitle: f.IssuerStampTitle || '',
    issuerStampDate: spDateToIso(f.IssuerStampDate),
    endMeter: typeof f.EndMeter === 'number' ? f.EndMeter : '',
    updatedAt: item.lastModifiedDateTime || null
  };
}

async function findSpItemIdByTitle(listName, title) {
  const path = await spItemsPath(listName);
  const items = await spGetAll(`${path}?$select=id&$filter=fields/Title eq ${spQuote(title)}`);
  return items.length ? items[0].id : null;
}

// Title で探して、あれば PATCH・無ければ POST。同時に2人が新規作成して固有の値の制約で
// 409 になったら、探し直して PATCH する。戻り値はサーバー側の更新日時(取れなければ null)。
async function upsertSpItemByTitle(listName, fields) {
  const path = await spItemsPath(listName);
  const cacheKey = `${listName}\n${fields.Title}`;
  const patch = async (itemId) => {
    const res = await graphFetch(`${path}/${itemId}/fields`, { method: 'PATCH', body: fields });
    if (res.status === 404) return undefined;
    const data = await spJson(res, '更新');
    if (data && data.Modified) return data.Modified;
    // 応答に更新日時が無ければ読み直す(取れなくても保存自体は成功扱い)
    try {
      const item = await spJson(await graphFetch(`${path}/${itemId}?$select=lastModifiedDateTime`), '更新日時の取得');
      return item.lastModifiedDateTime || null;
    } catch {
      return null;
    }
  };

  let itemId = spLogItemIds.get(cacheKey) || null;
  if (itemId) {
    const modified = await patch(itemId);
    if (modified !== undefined) return modified;
    spLogItemIds.delete(cacheKey);
  }
  itemId = await findSpItemIdByTitle(listName, fields.Title);
  if (!itemId) {
    const res = await graphFetch(path, { method: 'POST', body: { fields } });
    if (res.status !== 409) {
      const data = await spJson(res, '登録');
      spLogItemIds.set(cacheKey, data.id);
      return data.lastModifiedDateTime || null;
    }
    itemId = await findSpItemIdByTitle(listName, fields.Title);
    if (!itemId) throw new Error('登録: 409');
  }
  spLogItemIds.set(cacheKey, itemId);
  const modified = await patch(itemId);
  if (modified === undefined) throw new Error('更新: 404');
  return modified;
}

// 送った内容がまだローカルの最新なら、ローカルの更新時刻をサーバーの更新日時に揃える
function adoptServerTime(key, apply) {
  let record;
  try { record = JSON.parse(localStorage.getItem(LOG_PREFIX + key)); }
  catch { record = null; }
  if (record && apply(record)) writeMonthlyLogRaw(record);
}

function buildMetaPayload(record) {
  return {
    vehicleId: record.vehicleId,
    privateCarLabel: record.privateCarLabel,
    year: record.year,
    month: record.month,
    checklistMid: record.checklistMid,
    checklistEnd: record.checklistEnd,
    issuerConfirmedAt: record.issuerConfirmedAt,
    safetyManagerConfirmedAt: record.safetyManagerConfirmedAt,
    safetyManagerName: record.safetyManagerName,
    issuerStampName: record.issuerStampName || '',
    issuerStampTitle: record.issuerStampTitle || '',
    issuerStampDate: record.issuerStampDate || '',
    endMeter: typeof record.endMeter === 'number' ? record.endMeter : '',
    updatedAt: record.metaUpdatedAt
  };
}

async function pushLogDayToCloud(key, day, dayData) {
  if (!dayData || !parseMonthlyLogKey(key)) return { ok: false };
  try {
    const modified = await upsertSpItemByTitle(SP_LIST_DAYS, dayToSpFields(key, day, dayData));
    if (modified) {
      adoptServerTime(key, (record) => {
        const cur = record.days && record.days[day];
        if (!cur || cur.updatedAt !== dayData.updatedAt) return false;
        cur.updatedAt = modified;
        return true;
      });
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function pushLogMetaToCloud(key, metaData) {
  if (!parseMonthlyLogKey(key)) return { ok: false };
  try {
    const modified = await upsertSpItemByTitle(SP_LIST_MONTHS, metaToSpFields(key, metaData));
    if (modified) {
      adoptServerTime(key, (record) => {
        if (record.metaUpdatedAt !== metaData.updatedAt) return false;
        record.metaUpdatedAt = modified;
        return true;
      });
    }
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

// ---------------- 未送信キュー(送信失敗時のリトライ用) ----------------
// データ自体は既にlocalStorageの月報レコードに保存済み。このキューは
// 「まだクラウド(SharePoint)に送れていない」という印だけを持つ(entryは{key, type, day})。
const PENDING_LOG_SYNC_KEY = 'ug_pending_log_sync';

function loadPendingLogSync() {
  try { return JSON.parse(localStorage.getItem(PENDING_LOG_SYNC_KEY)) || []; }
  catch { return []; }
}

function savePendingLogSync(list) {
  localStorage.setItem(PENDING_LOG_SYNC_KEY, JSON.stringify(list));
}

function queuePendingLogSync(entry) {
  const list = loadPendingLogSync();
  const exists = list.some((e) => e.key === entry.key && e.type === entry.type && e.day === entry.day);
  if (!exists) {
    list.push(entry);
    savePendingLogSync(list);
  }
}

function removePendingLogSync(entry) {
  const list = loadPendingLogSync().filter((e) => !(e.key === entry.key && e.type === entry.type && e.day === entry.day));
  savePendingLogSync(list);
}

// キュー内の各entryについて、今のローカルレコードから最新の値を読み直して再送信する
// (entry自体には古いデータのスナップショットを持たせず、常に「今のローカルの内容」を送る)。
async function flushPendingLogSync() {
  const list = loadPendingLogSync();
  for (const entry of list) {
    let record;
    try { record = JSON.parse(localStorage.getItem(LOG_PREFIX + entry.key)); }
    catch { record = null; }
    if (!record) { removePendingLogSync(entry); continue; }
    const result = entry.type === 'day'
      ? await pushLogDayToCloud(entry.key, entry.day, record.days[entry.day])
      : await pushLogMetaToCloud(entry.key, buildMetaPayload(record));
    if (result.ok) removePendingLogSync(entry);
  }
}

// 運転記録入力・給油入力の保存直後に呼ぶ、fire-and-forgetの送信関数。
// 呼び出し側はPromiseを待たない(ローカル保存は既に完了しているため)。
function syncLogDayToCloud(key, day, dayData) {
  pushLogDayToCloud(key, day, dayData).then((result) => {
    if (!result.ok) queuePendingLogSync({ key, type: 'day', day });
    flushPendingLogSync();
  });
}

function syncLogMetaToCloud(key, metaData) {
  pushLogMetaToCloud(key, metaData).then((result) => {
    if (!result.ok) queuePendingLogSync({ key, type: 'meta', day: undefined });
    flushPendingLogSync();
  });
}

// 運転月報を開いた際に呼ぶ。クラウドの該当月報を取得し、日ごと・meta単位で
// updatedAtの新しい方をローカルへマージする。ローカルにまだ無い月報(この端末では
// 初めて開く月報)の場合は、meta引数(vehicleId/privateCarLabel)でシェルを作ってから
// マージする(でなければiPhoneでしか入力されていない月報がPCに一切反映されない)。
// その際、シェルのupdatedAtは「今」ではなく未設定(null)として扱い、クラウド側の
// meta.updatedAtと比較させる(createEmptyMonthlyLogは通常時刻を今にするが、ここでは
// 「ローカルに保存履歴が一切無い」ことを表すためnullに上書きする)。
// 何かが変わった場合はwriteMonthlyLogRaw(updatedAtを今に書き換えない保存)で永続化し、
// 合成後のレコードを返す。何も変わらなければnullを返す。
async function syncMonthlyLogFromCloud(vehicleRef, year, month, meta = {}) {
  const key = monthlyLogKey(vehicleRef, year, month);
  const cloudData = { days: {}, meta: null };
  try {
    const select = 'id,lastModifiedDateTime,lastModifiedBy,fields';
    const [dayItems, monthItems] = await Promise.all([
      spItemsPath(SP_LIST_DAYS).then((path) => spGetAll(
        `${path}?$select=${select}&$expand=fields($select=Title,Day,MeterReading,Destination,Driver,AlcoholBefore,AlcoholAfter,FuelAdded,FuelSlipChecked)&$filter=fields/LogKey eq ${spQuote(key)}&$top=100`)),
      spItemsPath(SP_LIST_MONTHS).then((path) => spGetAll(
        `${path}?$select=${select}&$expand=fields&$filter=fields/Title eq ${spQuote(key)}`))
    ]);
    dayItems.forEach((item) => {
      const d = Number(item.fields && item.fields.Day);
      if (d >= 1 && d <= 31) {
        cloudData.days[d] = dayFromSpItem(item);
        spLogItemIds.set(`${SP_LIST_DAYS}\n${item.fields.Title}`, item.id);
      }
    });
    if (monthItems.length) {
      cloudData.meta = metaFromSpItem(monthItems[0]);
      spLogItemIds.set(`${SP_LIST_MONTHS}\n${key}`, monthItems[0].id);
    }
  } catch {
    return null;
  }
  if (!Object.keys(cloudData.days).length && !cloudData.meta) return null;

  const existingLocal = loadMonthlyLog(vehicleRef, year, month);
  const local = existingLocal || createEmptyMonthlyLog(vehicleRef, year, month, meta);
  if (!existingLocal) local.updatedAt = null;

  let changed = false;

  const cloudDays = cloudData.days || {};
  for (let d = 1; d <= 31; d++) {
    const cloudDay = cloudDays[d];
    if (!cloudDay) continue;
    const localDay = local.days[d];
    const localTime = localDay && localDay.updatedAt ? Date.parse(localDay.updatedAt) : -Infinity;
    const cloudTime = cloudDay.updatedAt ? Date.parse(cloudDay.updatedAt) : -Infinity;
    if (cloudTime > localTime) {
      local.days[d] = cloudDay;
      changed = true;
    }
  }

  const cloudMeta = cloudData.meta;
  if (cloudMeta) {
    const localTime = local.metaUpdatedAt ? Date.parse(local.metaUpdatedAt) : -Infinity;
    const cloudTime = cloudMeta.updatedAt ? Date.parse(cloudMeta.updatedAt) : -Infinity;
    if (cloudTime > localTime) {
      // cloudMetaに項目が無い(旧バージョンが書き込んだデータ)場合はローカルの値を残すが、
      // 明示的なnull(差戻しによるissuerConfirmedAtのクリア等)はそのまま採用する
      // (?? だとnullも「無い」扱いになりリセットがローカルへ反映されなくなるため使わない)。
      const adoptCloud = (cloudValue, localValue) => (cloudValue !== undefined ? cloudValue : localValue);
      local.checklistMid = cloudMeta.checklistMid || local.checklistMid;
      local.checklistEnd = cloudMeta.checklistEnd || local.checklistEnd;
      local.issuerConfirmedAt = adoptCloud(cloudMeta.issuerConfirmedAt, local.issuerConfirmedAt);
      local.safetyManagerConfirmedAt = adoptCloud(cloudMeta.safetyManagerConfirmedAt, local.safetyManagerConfirmedAt);
      local.safetyManagerName = adoptCloud(cloudMeta.safetyManagerName, local.safetyManagerName);
      local.issuerStampName = adoptCloud(cloudMeta.issuerStampName, local.issuerStampName);
      local.issuerStampTitle = adoptCloud(cloudMeta.issuerStampTitle, local.issuerStampTitle);
      local.issuerStampDate = adoptCloud(cloudMeta.issuerStampDate, local.issuerStampDate);
      local.endMeter = adoptCloud(cloudMeta.endMeter, local.endMeter);
      local.metaUpdatedAt = cloudMeta.updatedAt;
      changed = true;
    }
  }

  if (changed) {
    writeMonthlyLogRaw(local);
    return local;
  }
  return null;
}

// ---------------- 管理者向け:月次の全車両提出状況一覧 ----------------
// 指定年月の全車両分の提出状況(meta)だけをまとめて取得する。日々の運転記録(days)は
// 一覧表示に不要なため取得しない。/logs.jsonを1回だけ読み、キー末尾が"_year_month"の
// ものだけ拾う(vehicleRef自体にアンダースコアを含んでいても、末尾一致で安全に元の
// vehicleRefへ戻せる)。
async function fetchSubmissionStatusForMonth(year, month) {
  const suffix = `_${year}_${month}`;
  try {
    const res = await firebaseFetch('/logs.json');
    if (!res.ok) throw new Error('Firebase read failed: ' + res.status);
    const data = await res.json();
    const map = new Map();
    Object.entries(data || {}).forEach(([key, entry]) => {
      if (!key.endsWith(suffix)) return;
      const vehicleRef = key.slice(0, -suffix.length);
      const meta = (entry && entry.meta) || {};
      map.set(vehicleRef, {
        issuerConfirmedAt: meta.issuerConfirmedAt || '',
        safetyManagerConfirmedAt: meta.safetyManagerConfirmedAt || '',
        safetyManagerName: meta.safetyManagerName || ''
      });
    });
    return map;
  } catch {
    return null;
  }
}

// ---------------- 発行者確認イベント(Teams通知連携) ----------------
// Microsoft Teamsのワークフロー(Webhook)のURL。このリポジトリは公開設定のため、
// このURLも第三者から閲覧可能な状態になるが、既存のFIREBASE_DB_URL・ADMIN_PASSWORDと
// 同じ考え方で許容する(ユーザー確認済み)。
const TEAMS_WEBHOOK_URL = 'https://defaultf7665abfef6f4427bda03700cd1928.70.environment.api.powerplatform.com:443/powerautomate/automations/direct/cu/25/workflows/8e6b8aa3a4e24d6b98db15901c7b1cdd/triggers/manual/paths/invoke?api-version=1&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=JiF36FqrgyE5Rzw1FyMQz5zxHz52wCN-zOAuSEJNzd4';

// 一時停止中(再開する場合はtrueに戻す)。Webhook設定自体は変更していない。
const TEAMS_NOTIFICATIONS_ENABLED = false;

// 送信結果を待たない一回きりのfire-and-forget通知。失敗してもリトライしない
// (失敗しても運転月報画面の確認バナーが引き続き案内役になるため)。
function sendTeamsNotification(text) {
  if (!TEAMS_NOTIFICATIONS_ENABLED) return;
  fetch(TEAMS_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text })
  }).catch(() => {});
}

// フルネーム(姓　名、全角/半角スペース区切り)から姓だけを取り出す。
// スペースが無ければ文字列全体をそのまま返す。
function surnameOf(fullName) {
  const trimmed = String(fullName ?? '').trim();
  if (!trimmed) return '';
  return trimmed.split(/[\s　]+/)[0];
}

// ISO日時文字列を「yy/m/d」形式(例: 26/7/31)に整形する。
function formatShortDate(isoString) {
  if (!isoString) return '';
  const d = new Date(isoString);
  const yy = String(d.getFullYear()).slice(-2);
  return `${yy}/${d.getMonth() + 1}/${d.getDate()}`;
}

// ---------------- 日常点検イベント(15日・月末点検) ----------------
function lastDayOfMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

function isChecklistComplete(list) {
  return Array.isArray(list) && list.length > 0 && list.every((item) => item && item.result != null);
}

// 「この記録を保存」した日が指定日(15日/末日)以降で、かつ未記入なら点検イベントを発生させる。
// 指定日そのものに運転が無くても、以降で最初に保存された日に発生する(所定日以降直近)。
function checklistEventsDue(record, savedDay) {
  const due = [];
  if (savedDay >= 15 && !isChecklistComplete(record.checklistMid)) {
    due.push({ listKey: 'checklistMid', headerNote: '点検日15日' });
  }
  const lastDay = lastDayOfMonth(record.year, record.month);
  if (savedDay >= lastDay && !isChecklistComplete(record.checklistEnd)) {
    due.push({ listKey: 'checklistEnd', headerNote: '点検日は月の末日' });
  }
  return due;
}

// ---------------- 直近使用した運転者名(入力補助) ----------------
const RECENT_DRIVERS_KEY = 'ug_recent_drivers';

function loadRecentDrivers() {
  try { return JSON.parse(localStorage.getItem(RECENT_DRIVERS_KEY)) || []; }
  catch { return []; }
}

function pushRecentDriver(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return;
  const list = loadRecentDrivers().filter((n) => n !== trimmed);
  list.unshift(trimmed);
  localStorage.setItem(RECENT_DRIVERS_KEY, JSON.stringify(list.slice(0, 8)));
}

// ---------------- ファイルエクスポート/インポート(genka-webappと同じ方式) ----------------
async function saveBlobToFile(blob, filename) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }]
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return filename;
    } catch (err) {
      if (err.name === 'AbortError') return null;
      // 未対応/失敗時は下のフォールバックへ
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
  return filename;
}

// ---------------- マージ(複数端末からの取り込み) ----------------
function dayHasData(day) {
  return !!day && (day.meterReading != null || day.destination || day.driver || day.alcoholCheckBefore != null || day.alcoholCheckAfter != null || day.fuelAdded != null);
}

// マージ単位は車両番号(plateNumber)+車両タイプ(vehicleType)。新規車両は追加、
// 既存車両でフィールドが異なる場合は競合として返す。
function mergeVehicles(localList, importedList) {
  const merged = localList.map((v) => ({ ...v }));
  const keyFor = (v) => `${v.vehicleType || 'company'}::${v.plateNumber}`;
  const byKey = new Map(merged.map((v) => [keyFor(v), v]));
  const conflicts = [];

  importedList.forEach((iv) => {
    const key = keyFor(iv);
    const existing = byKey.get(key);
    if (!existing) {
      const added = { ...iv, id: iv.id || generateId() };
      merged.push(added);
      byKey.set(key, added);
      return;
    }
    // メールアドレスは「Excelへ出力 → 空欄を埋める → 取り込む」という後追いの
    // 埋め方を想定しているため、競合として1台ずつ選ばせず、取込側に値があれば
    // そのまま反映する。空欄は「指定なし」として既存の値を残す(消したい場合は
    // 車両リストの編集画面で消す)。
    if (iv.managerEmail && iv.managerEmail !== existing.managerEmail) {
      existing.managerEmail = iv.managerEmail;
    }

    const fieldsDiffer = existing.nickname !== iv.nickname
      || existing.officeName !== iv.officeName
      || existing.active !== iv.active
      || vehicleManagerOf(existing) !== vehicleManagerOf(iv);
    if (fieldsDiffer) {
      conflicts.push({ plateNumber: iv.plateNumber, local: existing, imported: iv });
    }
  });

  return { merged, conflicts };
}
