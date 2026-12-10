// 車両リスト管理画面(社有車・私有車)。データはすべてstorage.js経由(loadVehicles/pushVehicleToCloud/deleteVehicleFromCloud/pushVehiclesToCloud/mergeVehicles)。車両マスタはSharePointの「車両マスタ」リストと同期される。

const VEHICLE_TYPE_LABELS = { company: '社有車', private: '私有車' };

// 書き込み失敗時の表示。一般社員は SharePoint の権限で編集を断られる(403)ので、その旨だけ伝える。
function vehicleWriteErrorMessage(result, action) {
  return result.forbidden ? '管理者のみ編集できます' : `${action}できませんでした(通信エラー)`;
}

// 事業所名の並び順(OFFICE_NAMES = storage.jsの支店プルダウンと同じ順)。
// クラウド同期のたびに返る順序が変わり、車両リストの表示順が
// 意図せず入れ替わってしまうため、常にこの順で並べ直す。未登録の事業所名は末尾。
function officeSortIndex(officeName) {
  const idx = OFFICE_NAMES.indexOf(officeName);
  return idx === -1 ? OFFICE_NAMES.length : idx;
}

function sortVehiclesByOffice(list) {
  return [...list].sort((a, b) => {
    const officeDiff = officeSortIndex(a.officeName) - officeSortIndex(b.officeName);
    if (officeDiff !== 0) return officeDiff;
    return String(a.plateNumber || '').localeCompare(String(b.plateNumber || ''), 'ja');
  });
}

let vehicleActiveTab = 'company'; // 'company' | 'private'
let vehicleFormState = null; // null=非表示, {vehicleType,...}=新規/編集中
let vehicleImportConflicts = null; // インポート後、競合があれば{merged, conflicts}を保持
let vehicleStatusMessage = '';
let vehicleStatusIsError = false;
let vehicleQrState = null; // null=非表示 / {vehicle, url, svg}=QRコード表示中

function renderVehiclesView() {
  const root = document.getElementById('view-vehicles');
  const allVehicles = loadVehicles();
  const tabLabel = VEHICLE_TYPE_LABELS[vehicleActiveTab];
  const vehicles = sortVehiclesByOffice(allVehicles.filter((v) => (v.vehicleType || 'company') === vehicleActiveTab));

  root.innerHTML = `
    <div class="panel">
      <div class="panel-head ${vehicleQrState ? 'no-print' : ''}">
        <h2>車両リスト</h2>
        <div class="panel-actions">
          <input type="file" id="vehicleExcelInput" accept=".xlsx,.xls" hidden>
          <button class="btn btn-ghost" type="button" id="vehicleExcelImportBtn">Excelから取込</button>
          <button class="btn btn-ghost" type="button" id="vehicleExcelExportBtn">Excelへ出力</button>
          <button class="btn btn-primary" type="button" id="vehicleAddBtn">＋ ${tabLabel}を追加</button>
        </div>
      </div>

      <div class="segmented ${vehicleQrState ? 'no-print' : ''}">
        <button type="button" class="segmented-btn ${vehicleActiveTab === 'company' ? 'active' : ''}" data-vehicle-tab="company">社有車</button>
        <button type="button" class="segmented-btn ${vehicleActiveTab === 'private' ? 'active' : ''}" data-vehicle-tab="private">私有車</button>
      </div>

      ${vehicleFormState ? vehicleFormHtml(vehicleFormState) : ''}
      ${vehicleQrState ? qrPanelHtml(vehicleQrState) : ''}
      ${vehicleImportConflicts ? conflictPanelHtml(vehicleImportConflicts.conflicts) : ''}

      <table class="data-table ${vehicleQrState ? 'no-print' : ''}">
        <thead>
          <tr>
            <th>車両番号</th>
            <th>車種／名称</th>
            <th>事業所名</th>
            <th>車両管理者</th>
            <th>状態</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          ${vehicles.length ? vehicles.map(vehicleRow).join('') : `<tr><td colspan="6" class="hint">まだ${tabLabel}が登録されていません。「＋ ${tabLabel}を追加」またはExcel取込で登録してください。</td></tr>`}
        </tbody>
      </table>
      <p class="status ${vehicleStatusIsError ? 'error' : 'ok'} ${vehicleQrState ? 'no-print' : ''}">${vehicleStatusMessage}</p>
    </div>
  `;

  root.querySelectorAll('[data-vehicle-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      vehicleActiveTab = btn.dataset.vehicleTab;
      vehicleFormState = null;
      vehicleQrState = null;
      vehicleImportConflicts = null;
      renderVehiclesView();
    });
  });

  document.getElementById('vehicleAddBtn').addEventListener('click', () => {
    vehicleFormState = { active: true, vehicleType: vehicleActiveTab };
    renderVehiclesView();
  });
  document.getElementById('vehicleExcelImportBtn').addEventListener('click', async () => {
    await loadScriptOnce('vendor/sheetjs/xlsx.full.min.js');
    document.getElementById('vehicleExcelInput').click();
  });
  document.getElementById('vehicleExcelExportBtn').addEventListener('click', async () => {
    await loadScriptOnce('vendor/sheetjs/xlsx.full.min.js');
    exportVehiclesToExcel();
  });
  document.getElementById('vehicleExcelInput').addEventListener('change', onVehicleExcelSelected);

  root.querySelectorAll('.vehicle-qr-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      let vehicle = allVehicles.find((x) => x.id === btn.dataset.id);
      await loadScriptOnce('vendor/qrcode/qrcode.js');
      // 新規発行分は再発行(旧QR無効化)に対応できるよう、車両ID直付けではなく
      // 個別のqrTokenを使う。まだ発行していない車両はここで初めて発行する。
      if (!vehicle.qrToken) {
        const result = await pushVehicleToCloud({ id: vehicle.id, qrToken: generateId() });
        if (result.ok) vehicle = result.vehicle;
      }
      buildAndShowQr(vehicle);
    });
  });
  root.querySelectorAll('.vehicle-edit-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const v = allVehicles.find((x) => x.id === btn.dataset.id);
      vehicleFormState = { ...v, vehicleType: v.vehicleType || 'company' };
      renderVehiclesView();
    });
  });
  root.querySelectorAll('.vehicle-delete-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const v = allVehicles.find((x) => x.id === btn.dataset.id);
      if (confirm(`「${v.plateNumber}」を削除します。よろしいですか?`)) {
        const result = await deleteVehicleFromCloud(v.id);
        if (!result.ok) {
          setVehicleStatus(vehicleWriteErrorMessage(result, '削除'), true);
          renderVehiclesView();
          return;
        }
        setVehicleStatus(`削除しました(${escapeHtml(v.plateNumber)})`, false);
        renderVehiclesView();
      }
    });
  });

  const form = document.getElementById('vehicleForm');
  if (form) {
    form.addEventListener('submit', onVehicleFormSubmit);
    document.getElementById('vehicleFormCancelBtn').addEventListener('click', () => {
      vehicleFormState = null;
      renderVehiclesView();
    });
  }

  if (vehicleQrState) {
    document.getElementById('qrCopyUrlBtn').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(vehicleQrState.url);
        setVehicleStatus('URLをコピーしました', false);
      } catch {
        setVehicleStatus('コピーできませんでした。手動で選択してコピーしてください', true);
      }
      renderVehiclesView();
    });

    document.getElementById('qrPdfBtn').addEventListener('click', async () => {
      const v = vehicleQrState.vehicle;
      try {
        const pdf = await buildQrPdfBytes(v, vehicleQrState.url, vehicleQrState.qr);
        downloadBytes(pdf, 'application/pdf', qrPdfFileName(v));
        setVehicleStatus('QRコードのPDFを保存しました', false);
      } catch {
        setVehicleStatus('PDFを作成できませんでした', true);
      }
      renderVehiclesView();
    });

    // 入力用URLとQRコードのPDFを車両管理者へ送る。宛先は車両マスタのメールアドレス。
    // mailto:には添付の仕組みが無いため、メール1通をそのまま.emlファイルとして書き出す。
    // 開くと、宛先・件名・本文・PDFが入った送信前の下書きとしてメールソフトが立ち上がる。
    document.getElementById('qrMailUrlBtn').addEventListener('click', async () => {
      const v = vehicleQrState.vehicle;
      const to = vehicleManagerEmailOf(v);
      const label = `${v.plateNumber}${v.nickname ? `(${v.nickname})` : ''}`;
      try {
        const pdf = await buildQrPdfBytes(v, vehicleQrState.url, vehicleQrState.qr);
        const eml = buildQrMailEml({
          to,
          subject: `【運転管理月報】${label} 運転記録入力用URL`,
          body: [
            `${label}の運転記録入力用URLです。`,
            'このURLを開くか、車両に貼付のQRコードを読み取って入力してください。',
            '',
            vehicleQrState.url,
            '',
            '添付のPDFは車両に貼るためのQRコードです。印刷してお使いください。'
          ].join('\r\n'),
          pdfBytes: pdf,
          pdfFileName: qrPdfFileName(v)
        });
        downloadBytes(utf8Bytes(eml), 'message/rfc822', `${label} 運転記録入力用URL.eml`);
        setVehicleStatus(to
          ? 'メールの下書きを保存しました。ファイルを開くと、宛先とQRコードのPDFが入った状態でメールソフトが開きます'
          : 'この車両はメールアドレスが未登録です。下書きは保存しましたが、宛先は開いてから入力してください', !to);
      } catch {
        setVehicleStatus('メールの下書きを作成できませんでした', true);
      }
      renderVehiclesView();
    });
    document.getElementById('qrPrintBtn').addEventListener('click', () => window.print());
    // 再発行は取り消せない操作(押した時点で貼付済みのQRコードが無効になる)なので、
    // このボタンでは実行せず、何が起きるかの注意書きを開くだけにしている。
    document.getElementById('qrReissueBtn').addEventListener('click', () => {
      vehicleQrState.reissueArmed = true;
      renderVehiclesView();
      // 注意書きは印刷用のQR画像より下に出るため、画面外だと気付かれない可能性がある。
      const warn = document.getElementById('qrReissueWarn');
      if (warn) warn.scrollIntoView({ block: 'nearest' });
    });
    if (vehicleQrState.reissueArmed) {
      document.getElementById('qrReissueCancelBtn').addEventListener('click', () => {
        vehicleQrState.reissueArmed = false;
        renderVehiclesView();
      });
      document.getElementById('qrReissueConfirmBtn').addEventListener('click', async () => {
        const result = await pushVehicleToCloud({ id: vehicleQrState.vehicle.id, qrToken: generateId() });
        if (!result.ok) {
          setVehicleStatus(vehicleWriteErrorMessage(result, '再発行'), true);
          renderVehiclesView();
          return;
        }
        showToast('QRコードを再発行しました');
        // vehicleQrStateを作り直すため、注意書きの表示状態もここで解除される。
        buildAndShowQr(result.vehicle);
      });
    }
    document.getElementById('qrCloseBtn').addEventListener('click', () => {
      vehicleQrState = null;
      renderVehiclesView();
    });
  }

  if (vehicleImportConflicts) {
    document.getElementById('conflictApplyBtn').addEventListener('click', applyVehicleConflictResolution);
    document.getElementById('conflictCancelBtn').addEventListener('click', () => {
      vehicleImportConflicts = null;
      setVehicleStatus('取込を取り消しました', false);
      renderVehiclesView();
    });
  }
}

// QRコードのURL・SVGを組み立ててパネル表示状態にする(初回発行・再発行の両方から呼ぶ)。
function buildAndShowQr(vehicle) {
  const url = `${location.origin}${location.pathname}?qrToken=${encodeURIComponent(vehicle.qrToken)}`;
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  // qrはPDF書き出しでも使うため保持する(画像ではなく矩形で描き直すのに必要)
  vehicleQrState = { vehicle, url, qr, svg: qr.createSvgTag(6, 8) };
  renderVehiclesView();
}

function setVehicleStatus(message, isError) {
  vehicleStatusMessage = message;
  vehicleStatusIsError = !!isError;
}

// 一覧の状態バッジ。私有車の使用許可期限が過ぎている場合は使用中フラグより優先して
// 「期限切れ(使用不可)」を表示する(運転記録入力の選択肢からも自動的に外れる)。
function vehicleStatusBadge(v) {
  if (isPermitExpired(v)) {
    return { cls: 'badge-inactive', label: `期限切れ(使用不可)　〜${v.permitExpiryDate.replace(/-/g, '/')}` };
  }
  const expiryNote = (v.vehicleType === 'private' && v.permitExpiryDate) ? `(〜${v.permitExpiryDate.replace(/-/g, '/')})` : '';
  return v.active !== false
    ? { cls: 'badge-active', label: `使用中${expiryNote}` }
    : { cls: 'badge-inactive', label: '停止中' };
}

function vehicleRow(v) {
  const id = escapeHtml(v.id);
  const status = vehicleStatusBadge(v);
  return `
    <tr>
      <td>${escapeHtml(v.plateNumber)}</td>
      <td>${escapeHtml(v.nickname || '')}</td>
      <td>${escapeHtml(v.officeName || '')}</td>
      <td>
        ${escapeHtml(vehicleManagerOf(v))}
        ${vehicleManagerEmailOf(v)
          ? `<div class="cell-sub">${escapeHtml(vehicleManagerEmailOf(v))}</div>`
          : '<div class="cell-sub cell-sub-missing">メール未登録</div>'}
      </td>
      <td><span class="badge ${status.cls}">${escapeHtml(status.label)}</span></td>
      <td class="row-actions">
        <button class="btn btn-text vehicle-qr-btn" type="button" data-id="${id}">QRコード</button>
        <button class="btn btn-text vehicle-edit-btn" type="button" data-id="${id}">編集</button>
        <button class="btn btn-text btn-danger vehicle-delete-btn" type="button" data-id="${id}">削除</button>
      </td>
    </tr>
  `;
}

function qrPanelHtml(state) {
  const { vehicle, url, svg } = state;
  return `
    <div class="panel qr-panel" id="vehicleQrPanel">
      <div class="panel-head no-print">
        <h2>QRコード: ${escapeHtml(vehicle.plateNumber)}</h2>
        <div class="panel-actions">
          <button class="btn btn-ghost" type="button" id="qrCopyUrlBtn">URLをコピー</button>
          <button class="btn btn-ghost" type="button" id="qrPdfBtn">PDFで保存</button>
          <button class="btn btn-ghost" type="button" id="qrMailUrlBtn">メールで送る</button>
          <button class="btn btn-ghost" type="button" id="qrPrintBtn">印刷</button>
          <button class="btn btn-ghost btn-danger" type="button" id="qrReissueBtn">QRコードを再発行</button>
          <button class="btn btn-ghost" type="button" id="qrCloseBtn">閉じる</button>
        </div>
      </div>
      ${state.reissueArmed ? qrReissueWarningHtml(vehicle) : ''}
      <div class="qr-print-area">
        <p class="qr-instruction">運転月報App用QRコードを読取、運転記録を入力してください</p>
        <p class="qr-vehicle-label">${escapeHtml(vehicle.plateNumber)}${vehicle.nickname ? `(${escapeHtml(vehicle.nickname)})` : ''}</p>
        <div class="qr-image">${svg}</div>
        <p class="qr-url hint no-print">${url}</p>
      </div>
    </div>
  `;
}

// 「QRコードを再発行」を押したときに出す注意書き。ボタンが他の操作と同じ見た目で
// 並んでいるため、誤って押しても即座には再発行されないよう、ここで一度止める。
function qrReissueWarningHtml(vehicle) {
  return `
    <div class="qr-reissue-warn no-print" id="qrReissueWarn">
      <h3>本当に再発行しますか?</h3>
      <p>「${escapeHtml(vehicle.plateNumber)}」のQRコードを作り直します。<strong>元に戻せません。</strong></p>
      <ul>
        <li>車両に貼ってある<strong>今のQRコードは読み取れなくなります。</strong>印刷して貼り替えてください。</li>
        <li>今までに配ったURLも使えなくなります。車両管理者へURLを送り直してください。</li>
        <li>すでに入力済みの運転記録は消えません。</li>
      </ul>
      <div class="panel-actions">
        <button class="btn" type="button" id="qrReissueCancelBtn">キャンセル</button>
        <button class="btn btn-danger-solid" type="button" id="qrReissueConfirmBtn">再発行する</button>
      </div>
    </div>
  `;
}

function vehicleFormHtml(v) {
  const isPrivate = v.vehicleType === 'private';
  return `
    <form class="inline-form" id="vehicleForm">
      <div class="field">
        <label>車両番号(必須)</label>
        <input type="text" class="input-lg" name="plateNumber" value="${escapeHtml(v.plateNumber || '')}" required>
      </div>
      <div class="field">
        <label>車種／名称</label>
        <input type="text" class="input-lg" name="nickname" value="${escapeHtml(v.nickname || '')}">
      </div>
      <div class="field">
        <label>事業所名</label>
        <select class="input-lg" name="officeName">
          <option value="">未選択</option>
          ${OFFICE_NAMES.map((name) => `<option value="${name}" ${v.officeName === name ? 'selected' : ''}>${name}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label>車両管理者${isPrivate ? '(必須)' : ''}</label>
        <input type="text" class="input-lg" name="vehicleManager" value="${escapeHtml(vehicleManagerOf(v))}" ${isPrivate ? 'required' : ''}>
      </div>
      <div class="field">
        <label>車両管理者のメールアドレス</label>
        <input type="email" class="input-lg" name="managerEmail" value="${escapeHtml(vehicleManagerEmailOf(v))}" placeholder="example@yudensha.co.jp">
        <p class="hint">差戻しメールの宛先と、運転記録入力用URLの送付先に使います。</p>
      </div>
      ${isPrivate ? `
        <div class="field">
          <label>使用許可期限</label>
          <input type="date" class="input-lg" name="permitExpiryDate" value="${escapeHtml(v.permitExpiryDate || '')}">
          <p class="hint">期限を過ぎると自動的に運転記録の車両選択に表示されなくなります。延長する場合はここで新しい期限を入力して保存してください(QRコードのURLは変わりません)。</p>
        </div>
      ` : ''}
      <div class="field">
        <label class="toggle-label"><input type="checkbox" name="active" ${v.active !== false ? 'checked' : ''}> 使用中</label>
      </div>
      <div class="form-actions">
        <button type="submit" class="btn btn-primary">${v.id ? '更新する' : '追加する'}</button>
        <button type="button" class="btn btn-ghost" id="vehicleFormCancelBtn">キャンセル</button>
      </div>
    </form>
  `;
}

async function onVehicleFormSubmit(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const plateNumber = String(fd.get('plateNumber') || '').trim();
  if (!plateNumber) return;
  const vehicleType = vehicleFormState.vehicleType;
  const existing = loadVehicles();
  const dup = existing.find((v) => v.plateNumber === plateNumber && (v.vehicleType || 'company') === vehicleType && v.id !== vehicleFormState.id);
  if (dup) {
    setVehicleStatus(`車両番号「${plateNumber}」は既に登録されています`, true);
    renderVehiclesView();
    return;
  }
  const vehicleManager = String(fd.get('vehicleManager') || '').trim();
  if (vehicleType === 'private' && !vehicleManager) {
    setVehicleStatus('車両管理者を入力してください', true);
    renderVehiclesView();
    return;
  }
  const vehicle = {
    id: vehicleFormState.id,
    vehicleType,
    plateNumber,
    nickname: String(fd.get('nickname') || '').trim(),
    officeName: String(fd.get('officeName') || ''),
    vehicleManager,
    managerEmail: String(fd.get('managerEmail') || '').trim(),
    active: fd.get('active') === 'on',
    permitExpiryDate: vehicleType === 'private' ? String(fd.get('permitExpiryDate') || '').trim() : ''
  };
  const result = await pushVehicleToCloud(vehicle);
  if (!result.ok) {
    vehicleFormState = vehicle;
    setVehicleStatus(vehicleWriteErrorMessage(result, '保存'), true);
    renderVehiclesView();
    return;
  }
  setVehicleStatus(`保存しました(${plateNumber})`, false);
  showToast('保存しました');
  vehicleFormState = null;
  renderVehiclesView();
}

// ---------------- Excelインポート/エクスポート ----------------
function findColumnValue(row, patterns) {
  const key = Object.keys(row).find((k) => patterns.some((p) => p.test(k)));
  return key ? String(row[key]).trim() : '';
}

// シート内で「車両番号」列を含む最初の行を見出し行とみなす(タイトル行が上に
// 何行あってもそこを飛ばして正しく読めるようにする)。見つからなければ1行目を使う。
function findVehicleHeaderRowIndex(ws) {
  const rows2d = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const idx = rows2d.findIndex((row) => row.some((cell) => /車両番号/.test(String(cell))));
  return idx === -1 ? 0 : idx;
}

function onVehicleExcelSelected(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const vehicleType = vehicleActiveTab;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const wb = XLSX.read(reader.result, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const headerRowIndex = findVehicleHeaderRowIndex(ws);
      const rows = XLSX.utils.sheet_to_json(ws, { range: headerRowIndex, defval: '' });
      const seenPlates = new Set();
      const importedList = [];
      rows.forEach((row) => {
        const plateNumber = findColumnValue(row, [/車両番号/, /ナンバー/, /プレート/]);
        if (!plateNumber) return;
        const nickname = findColumnValue(row, [/車種/, /車両名称/, /名称/]);
        const officeName = findColumnValue(row, [/事業所/]);
        const entry = {
          plateNumber, nickname, officeName, vehicleType, active: true,
          vehicleManager: findColumnValue(row, [/管理者/, /使用者/]),
          managerEmail: findColumnValue(row, [/メール/, /mail/i])
        };
        if (seenPlates.has(plateNumber)) {
          const idx = importedList.findIndex((v) => v.plateNumber === plateNumber);
          importedList[idx] = entry;
        } else {
          seenPlates.add(plateNumber);
          importedList.push(entry);
        }
      });
      if (!importedList.length) {
        setVehicleStatus('「車両番号」列が見つかりませんでした。ヘッダー行を確認してください。', true);
        renderVehiclesView();
        return;
      }
      applyVehicleImport(importedList, `Excelから${importedList.length}件読み込みました`);
    } catch (err) {
      setVehicleStatus('Excelファイルを読み込めませんでした: ' + err.message, true);
      renderVehiclesView();
    }
  };
  reader.readAsArrayBuffer(file);
}

function exportVehiclesToExcel() {
  const vehicleType = vehicleActiveTab;
  const vehicles = loadVehicles().filter((v) => (v.vehicleType || 'company') === vehicleType);
  const sheetName = VEHICLE_TYPE_LABELS[vehicleType] + 'リスト';
  const rows = vehicles.map((v) => ({
    車両番号: v.plateNumber,
    車種_名称: v.nickname || '',
    事業所名: v.officeName || '',
    車両管理者: vehicleManagerOf(v),
    状態: v.active ? '使用中' : '停止中',
    // メールアドレスは印刷時に外しやすいよう最後の列に置く
    メールアドレス: vehicleManagerEmailOf(v)
  }));
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  XLSX.writeFile(wb, `${sheetName}_${todayIso()}.xlsx`);
  setVehicleStatus('Excelへ出力しました', false);
  renderVehiclesView();
}

async function applyVehicleImport(importedList, successMessage) {
  const { merged, conflicts } = mergeVehicles(loadVehicles(), importedList);
  if (conflicts.length) {
    vehicleImportConflicts = { merged, conflicts };
    setVehicleStatus(`${conflicts.length}件の車両で内容の食い違いがあります。下で選んで適用してください。`, true);
  } else {
    const result = await pushVehiclesToCloud(merged);
    if (!result.ok) {
      setVehicleStatus(vehicleWriteErrorMessage(result, '保存'), true);
      renderVehiclesView();
      return;
    }
    setVehicleStatus(successMessage, false);
  }
  renderVehiclesView();
}

function conflictPanelHtml(conflicts) {
  return `
    <div class="conflict-panel">
      <h3>取込内容が既存データと異なります(${conflicts.length}件)</h3>
      ${conflicts.map((c, i) => {
        return `
        <div class="conflict-row">
          <span class="conflict-label">${escapeHtml(c.plateNumber)}</span>
          <span>この端末: ${escapeHtml(c.local.nickname || '(空)')} / ${escapeHtml(c.local.officeName || '(空)')} / ${escapeHtml(vehicleManagerOf(c.local) || '(空)')}</span>
          <span>取込データ: ${escapeHtml(c.imported.nickname || '(空)')} / ${escapeHtml(c.imported.officeName || '(空)')} / ${escapeHtml(vehicleManagerOf(c.imported) || '(空)')}</span>
          <span class="conflict-choice">
            <label><input type="radio" name="conflict-${i}" value="local" checked> この端末を残す</label>
            <label><input type="radio" name="conflict-${i}" value="imported"> 取込データで更新</label>
          </span>
        </div>
      `;
      }).join('')}
      <div class="form-actions" style="margin-top:0.75rem;">
        <button class="btn btn-primary" type="button" id="conflictApplyBtn">選択内容を適用</button>
        <button class="btn btn-ghost" type="button" id="conflictCancelBtn">取込を取り消す</button>
      </div>
    </div>
  `;
}

async function applyVehicleConflictResolution() {
  const { merged, conflicts } = vehicleImportConflicts;
  conflicts.forEach((c, i) => {
    const choice = document.querySelector(`input[name="conflict-${i}"]:checked`).value;
    if (choice === 'imported') {
      const target = merged.find((v) => v.plateNumber === c.plateNumber && (v.vehicleType || 'company') === (c.imported.vehicleType || 'company'));
      if (target) {
        target.nickname = c.imported.nickname;
        target.officeName = c.imported.officeName;
        target.active = c.imported.active;
        target.vehicleManager = vehicleManagerOf(c.imported);
      }
    }
  });
  const result = await pushVehiclesToCloud(merged);
  if (!result.ok) {
    setVehicleStatus(vehicleWriteErrorMessage(result, '保存'), true);
    renderVehiclesView();
    return;
  }
  vehicleImportConflicts = null;
  setVehicleStatus('取込内容を適用しました', false);
  renderVehiclesView();
}
