// 起動処理・画面ルーティング・共通ヘルパー(モック段階: storage.js未接続)

const VIEWS = ['vehicles', 'trip-entry', 'report'];

// vendor配下の重いライブラリ(ExcelJS/SheetJS)は使う画面でだけ読み込む
// (iPhoneでの運転記録入力が主用途のため、初期読み込みを軽く保つ)
const loadedScripts = new Set();
function loadScriptOnce(src) {
  if (loadedScripts.has(src)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => { loadedScripts.add(src); resolve(); };
    s.onerror = () => reject(new Error(`スクリプトの読み込みに失敗しました: ${src}`));
    document.head.appendChild(s);
  });
}

// 各種保存・提出操作の完了を知らせる、数秒で自動的に消えるトースト通知。
function showToast(message) {
  const container = document.getElementById('toastContainer');
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  container.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('toast-visible'));
  setTimeout(() => {
    toast.classList.remove('toast-visible');
    toast.addEventListener('transitionend', () => toast.remove(), { once: true });
  }, 1800);
}

async function showView(name) {
  VIEWS.forEach((v) => {
    document.getElementById(`view-${v}`).classList.toggle('active', v === name);
    document.querySelector(`.tab-btn[data-view="${v}"]`).classList.toggle('active', v === name);
  });
  document.body.dataset.view = name;
  if (name === 'vehicles') {
    await syncVehiclesFromCloud();
    renderVehiclesView();
  }
  if (name === 'trip-entry') {
    // タブを開き直すたびにクラウドから取り直させる(他の人が入力した分を拾うため)
    tripSyncedLogKey = null;
    renderTripEntryView();
  }
  if (name === 'report') {
    // 印刷用帳票のフッターで使う書体を先に読んでおく。帳票は画面では display:none で、
    // ブラウザは表示されるまでフォントを読みに行かない。印刷の直前に読み始めると
    // 間に合わず、1回目だけ代替の書体で刷られることがあるため、ここで用意しておく。
    if (document.fonts && document.fonts.load) document.fonts.load('800 12pt Montserrat');
    // タブを開くたび(既に開いている状態からの再クリックも含む)にクラウドから
    // 最新の月報データを取り直させるため、直近の同期済みキーの記録をリセットする。
    reportSyncedKey = null;
    reportNextMonthSyncedKey = null;
    reportJustSubmitted = false;
    renderReportView();
  }
}

// 翌月で最初に記録された出庫時メーター指針(無ければnull)。
function nextMonthFirstMeter(nextMonthDays) {
  if (!nextMonthDays) return null;
  for (let d = 1; d <= 31; d++) {
    const next = nextMonthDays[d];
    if (next && next.meterReading != null) return next.meterReading;
  }
  return null;
}

// 月末の入庫時メーター指針(Y-Format 本-安全-A0014 の「月末 入庫時」と同じ欄。2026-11-27 追加)。
// 翌月の出庫時メーター指針が1件でも入っていれば、その最初の値を使う(月末に入庫した値と
// 翌月最初に出庫した値は同じはずなので、翌月の入力を優先して反映する)。翌月がまだなら、
// 月報画面で手入力した値(record.endMeter。未入力は空文字)を使う。
function monthEndMeter(nextMonthDays, manualEndMeter) {
  const fromNext = nextMonthFirstMeter(nextMonthDays);
  if (fromNext != null) return fromNext;
  return typeof manualEndMeter === 'number' ? manualEndMeter : null;
}

// 走行距離 = 次に出庫した日の出庫時メーター指針 - その日の出庫時メーター指針。
// 休日等で翌日以降のメーター指針が未入力の場合は、月末までの間で次に記録されている
// 日まで進んで差分を取る(間の空欄日はスキップする。サンプルExcelのG列と同じ考え方)。
// その月の最後に出庫した日(以降の日に記録が無い日。月末が土日で出庫しない場合も)は、
// 月末の入庫時メーター指針(monthEndMeter)との差にする。それも無ければ空欄。
// 対象日自体が未入力なら空欄。
function computeDistance(days, day, year, month, nextMonthDays, manualEndMeter) {
  const cur = days[day];
  if (!cur || cur.meterReading == null) return '';
  const last = year != null && month != null ? lastDayOfMonth(year, month) : 31;
  if (day > last) return '';
  for (let d = day + 1; d <= last; d++) {
    const next = days[d];
    if (next && next.meterReading != null) {
      return next.meterReading - cur.meterReading;
    }
  }
  if (year == null || month == null) return '';
  const end = monthEndMeter(nextMonthDays, manualEndMeter);
  return end == null ? '' : end - cur.meterReading;
}

// --- 日本の祝日判定(振替休日込み、春分・秋分は近似式) ---
function dateKey(y, m, d) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function nthMonday(year, month, n) {
  const d = new Date(year, month - 1, 1);
  let count = 0;
  while (true) {
    if (d.getDay() === 1) {
      count += 1;
      if (count === n) return d.getDate();
    }
    d.setDate(d.getDate() + 1);
  }
}

// 春分・秋分の日は太陽の運行によるため官報の正式発表まで確定しないが、
// 実用上はこの近似式(1980-2099年の範囲で有効)で十分な精度が出る。
function vernalEquinoxDay(year) {
  return Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}
function autumnalEquinoxDay(year) {
  return Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
}

function computeJapaneseHolidays(year) {
  const holidays = new Map();
  const add = (m, d, name) => holidays.set(dateKey(year, m, d), name);

  add(1, 1, '元日');
  add(1, nthMonday(year, 1, 2), '成人の日');
  add(2, 11, '建国記念の日');
  add(2, 23, '天皇誕生日');
  add(3, vernalEquinoxDay(year), '春分の日');
  add(4, 29, '昭和の日');
  add(5, 3, '憲法記念日');
  add(5, 4, 'みどりの日');
  add(5, 5, 'こどもの日');
  add(7, nthMonday(year, 7, 3), '海の日');
  add(8, 11, '山の日');
  add(9, nthMonday(year, 9, 3), '敬老の日');
  add(9, autumnalEquinoxDay(year), '秋分の日');
  add(10, nthMonday(year, 10, 2), 'スポーツの日');
  add(11, 3, '文化の日');
  add(11, 23, '勤労感謝の日');

  // 振替休日: 祝日が日曜なら、直後の祝日でない日を休日にする
  Array.from(holidays.keys()).forEach((key) => {
    const [y, m, d] = key.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    if (date.getDay() === 0) {
      const sub = new Date(date);
      do {
        sub.setDate(sub.getDate() + 1);
      } while (holidays.has(dateKey(sub.getFullYear(), sub.getMonth() + 1, sub.getDate())));
      holidays.set(dateKey(sub.getFullYear(), sub.getMonth() + 1, sub.getDate()), '振替休日');
    }
  });

  return holidays;
}

// 曜日・祝日に応じたセルの色分けクラス(日曜・祝日=赤、土曜=青)
function dayColorClass(year, month, day, holidays) {
  if (holidays.has(dateKey(year, month, day))) return 'day-holiday';
  const dow = new Date(year, month - 1, day).getDay();
  if (dow === 0) return 'day-sunday';
  if (dow === 6) return 'day-saturday';
  return '';
}

function computeTotals(days, year, month, nextMonthDays, manualEndMeter) {
  let totalDistance = 0;
  let totalFuel = 0;
  for (let d = 1; d <= 31; d++) {
    const dist = computeDistance(days, d, year, month, nextMonthDays, manualEndMeter);
    if (typeof dist === 'number') totalDistance += dist;
    const fuel = days[d] && days[d].fuelAdded;
    if (typeof fuel === 'number') totalFuel += fuel;
  }
  const fuelEconomy = totalDistance > 0 && totalFuel > 0 ? (totalDistance / totalFuel).toFixed(2) : '0';
  return { totalDistance, totalFuel, fuelEconomy };
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => showView(btn.dataset.view));
});

// ---------------- 管理者パスワード保護(車両リスト) ----------------
const ADMIN_PASSWORD = 'untn';
const ADMIN_UNLOCK_KEY = 'ug_admin_unlocked';

function isAdminUnlocked() {
  return sessionStorage.getItem(ADMIN_UNLOCK_KEY) === '1';
}

function setVehiclesTabVisible(visible) {
  const tabBtn = document.querySelector('.tab-btn[data-view="vehicles"]');
  tabBtn.hidden = !visible;
  if (!visible && document.body.dataset.view === 'vehicles') {
    showView('trip-entry');
  }
}

function openAdminPwOverlay() {
  document.getElementById('adminPwError').textContent = '';
  document.getElementById('adminPwInput').value = '';
  document.getElementById('adminPwOverlay').hidden = false;
  document.getElementById('adminPwInput').focus();
}

function closeAdminPwOverlay() {
  document.getElementById('adminPwOverlay').hidden = true;
}

function confirmAdminPassword() {
  const input = document.getElementById('adminPwInput');
  if (input.value === ADMIN_PASSWORD) {
    sessionStorage.setItem(ADMIN_UNLOCK_KEY, '1');
    closeAdminPwOverlay();
    setVehiclesTabVisible(true);
    document.getElementById('adminModeCheck').checked = true;
    if (document.body.dataset.view === 'report') renderReportView();
    if (document.body.dataset.view === 'trip-entry') renderTripEntryView();
  } else {
    document.getElementById('adminPwError').textContent = 'パスワードが違います';
    input.value = '';
    input.focus();
  }
}

document.getElementById('adminModeCheck').addEventListener('change', (e) => {
  if (e.target.checked) {
    if (isAdminUnlocked()) {
      setVehiclesTabVisible(true);
      if (document.body.dataset.view === 'report') renderReportView();
      if (document.body.dataset.view === 'trip-entry') renderTripEntryView();
      return;
    }
    e.target.checked = false;
    openAdminPwOverlay();
  } else {
    sessionStorage.removeItem(ADMIN_UNLOCK_KEY);
    setVehiclesTabVisible(false);
    if (document.body.dataset.view === 'report') renderReportView();
    if (document.body.dataset.view === 'trip-entry') renderTripEntryView();
  }
});
document.getElementById('adminPwConfirmBtn').addEventListener('click', confirmAdminPassword);
document.getElementById('adminPwCancelBtn').addEventListener('click', () => {
  closeAdminPwOverlay();
  document.getElementById('adminModeCheck').checked = false;
});
document.getElementById('adminPwInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); confirmAdminPassword(); }
  if (e.key === 'Escape') { document.getElementById('adminPwCancelBtn').click(); }
});

setVehiclesTabVisible(isAdminUnlocked());
document.getElementById('adminModeCheck').checked = isAdminUnlocked();

// 開発中はService Workerを一時的に無効化している(更新のたびに手動Unregisterが必要になり、
// 動作確認の妨げになるため)。既に登録されている端末があれば自動的に解除・キャッシュ削除して、
// 通常の再読み込みだけで最新版が反映されるようにする。PWA仕上げの段階で再度有効化する。
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then((regs) => {
    regs.forEach((reg) => reg.unregister());
  });
}
if (window.caches) {
  caches.keys().then((keys) => keys.forEach((key) => caches.delete(key)));
}

// アプリ起動処理: 車両マスタをSharePointから同期してから、QRパラメータの解決・初期画面表示を行う
// (社有車・私有車問わず?vehicle=<id>(旧方式)または?qrToken=<トークン>(再発行対応の新方式)を
// 読み取り、運転記録入力へ車両自動選択で遷移する)

// QRで選ばれた車両の固定。localStorageに置いているのは、QRを読んだ画面をブックマークして
// 後日そこから開いたときも同じ車両に固定したままにするため(sessionStorageだとブラウザを
// 閉じた時点で消え、他の車両を選べる状態に戻ってしまう)。別の車両のQRを読めばそちらへ
// 切り替わり、管理者モードでは固定自体がかからない。
const QR_VEHICLE_LOCK_KEY = 'ug_qr_vehicle_id';
const QR_BLOCKED_VEHICLE_KEY = 'ug_qr_blocked_vehicle_id';

// QR対象の車両が現在使用不可(期限切れ・停止中)の場合に表示する案内文を組み立てる。
function buildQrBlockedMessage(v) {
  const reason = isPermitExpired(v) ? '使用許可期限切れ' : '停止中';
  const label = `${v.plateNumber}（${v.nickname || (v.vehicleType === 'private' ? '私有車' : '車種未設定')}）`;
  return `${label}は${reason}のため使用できません。車両管理者にご連絡ください。`;
}

// 私有車の使用許可期限が1週間以内に迫っている場合、その車両を実際に使おうとしている人にだけ
// 一度知らせる(端末のlocalStorageに車両ID+期限日付で記録する。期限を延長すると日付が変わる
// ため、新しい期限に対してまた1度だけ警告できるようになる)。
// 全車両を毎回チェックすると無関係な車両の警告まで表示されてしまうため、呼び出し側は
// 「今まさに使おうとしている車両ID」だけを渡すこと(運転記録入力画面から呼ばれる)。
function checkPermitExpiryWarning(vehicleId) {
  if (!vehicleId) return;
  const v = loadVehicles().find((veh) => veh.id === vehicleId);
  if (!v || v.vehicleType !== 'private' || v.active === false || !v.permitExpiryDate) return;

  const today = todayIso();
  const soon = new Date();
  soon.setDate(soon.getDate() + 7);
  const soonIso = isoDateOf(soon);
  if (v.permitExpiryDate < today || v.permitExpiryDate > soonIso) return;

  const key = `ug_permit_warned_${v.id}_${v.permitExpiryDate}`;
  if (localStorage.getItem(key)) return;
  localStorage.setItem(key, '1');
  alert(`${v.plateNumber}（${v.nickname || '私有車'}）の使用許可期限が${v.permitExpiryDate.replace(/-/g, '/')}に迫っています。期限内に更新・延長の手続きをお願いします。`);
}

async function bootstrapApp() {
  await syncVehiclesFromCloud();
  flushPendingLogSync();

  const params = new URLSearchParams(location.search);
  const vehicleParam = params.get('vehicle');
  const qrToken = params.get('qrToken');
  const hasQrParam = !!(vehicleParam || qrToken);

  // URLに?vehicle=/?qrToken=が直接付いている場合は、そのパラメータだけで厳密に解決する
  // (無効なトークンを保存済みの古いロックでこっそり救済しない)。付いていない場合(通常の
  // 更新・ブックマーク以外からの起動)だけ、前回ロックしていた車両・ブロック状態を復元する。
  let qrVehicleId;
  let qrBlockedVehicleId = null;
  if (hasQrParam) {
    qrVehicleId = vehicleParam || (loadVehicles().find((v) => v.qrToken === qrToken) || {}).id || null;
  } else {
    qrVehicleId = localStorage.getItem(QR_VEHICLE_LOCK_KEY);
    qrBlockedVehicleId = localStorage.getItem(QR_BLOCKED_VEHICLE_KEY);
  }

  if (qrVehicleId) {
    const rawMatch = loadVehicles().find((v) => v.id === qrVehicleId);
    const matched = rawMatch && isVehicleUsable(rawMatch) ? rawMatch : null;
    if (matched) {
      tripUsePrivateCar = matched.vehicleType === 'private';
      tripQrVehicleId = qrVehicleId;
      localStorage.setItem(QR_VEHICLE_LOCK_KEY, qrVehicleId);
      localStorage.removeItem(QR_BLOCKED_VEHICLE_KEY);
    } else if (rawMatch) {
      // 車両自体は存在するが使用不可(期限切れ・停止中)。「見つかりませんでした」として
      // 開放的な車両選択画面に落とすと誰でも他の車両を選べてしまうため、そうはせず
      // 理由を明示して入力そのものをブロックする(管理者モードのみ例外的に通常表示へ)。
      localStorage.removeItem(QR_VEHICLE_LOCK_KEY);
      localStorage.setItem(QR_BLOCKED_VEHICLE_KEY, qrVehicleId);
      tripQrBlockedMessage = buildQrBlockedMessage(rawMatch);
    } else {
      localStorage.removeItem(QR_VEHICLE_LOCK_KEY);
      localStorage.removeItem(QR_BLOCKED_VEHICLE_KEY);
      // URLに直接付いていたパラメータが無効だった場合のみエラー表示する
      // (保存済みロックからの復元に失敗した場合は静かに諦め、通常の選択画面に戻す)。
      if (hasQrParam) {
        tripUsePrivateCar = false;
        tripStatusMessage = 'QRコードに対応する車両が見つかりませんでした。車両を選び直してください';
        tripStatusIsError = true;
      }
    }
  } else if (qrBlockedVehicleId) {
    // 更新前がブロック状態だった場合、期限延長等で解消されていないか再確認してから復元する。
    const rawMatch = loadVehicles().find((v) => v.id === qrBlockedVehicleId);
    if (rawMatch && !isVehicleUsable(rawMatch)) {
      tripQrBlockedMessage = buildQrBlockedMessage(rawMatch);
    } else {
      localStorage.removeItem(QR_BLOCKED_VEHICLE_KEY);
    }
  } else if (hasQrParam) {
    // qrTokenがどの車両にも一致しなかった場合(再発行で無効化された旧トークン等)
    localStorage.removeItem(QR_VEHICLE_LOCK_KEY);
    tripUsePrivateCar = false;
    tripStatusMessage = 'QRコードに対応する車両が見つかりませんでした。車両を選び直してください';
    tripStatusIsError = true;
  }
  // ?qrToken=はURLに残す。ここで消すと、QRを読んだ画面をブックマークしても保存されるのは
  // トークンの無いURLになり、そこから開いたときに車両を固定できなくなるため
  // (ブックマークがQRコードの代わりとして機能するようにしている)。

  // Teams通知のリンクから開いた場合、該当の車両・年月を選択した状態で
  // 運転月報を自動的に開く(発行者確認イベント用)。
  const reportVehicleId = params.get('reportVehicle');
  const reportYearParam = params.get('reportYear');
  const reportMonthParam = params.get('reportMonth');
  let openReportDirectly = false;
  if (reportVehicleId && reportYearParam && reportMonthParam) {
    reportSelectedRef = reportVehicleId;
    reportSelectedYear = Number(reportYearParam);
    reportSelectedMonth = Number(reportMonthParam);
    openReportDirectly = true;
    history.replaceState(null, '', location.pathname);
  }

  // 同期待ちの間にユーザーが別タブ(運転月報など)を手動でクリックしていた場合、
  // それを上書きして運転記録入力に戻さないようにするためのガード
  if (!document.body.dataset.view) {
    showView(openReportDirectly ? 'report' : 'trip-entry');
  }
}

// Microsoft 365 のサインインが済んでから起動する(auth.js)
startWithSignIn(bootstrapApp);
