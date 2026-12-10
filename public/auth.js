// Microsoft 365 サインイン(MSAL.js、リダイレクト方式)。docs/sharepoint-migration.md の 5-1。
// iPhone / iPad の Safari・ホーム画面アプリではポップアップが使いにくいため、
// loginRedirect / acquireTokenRedirect を基本にする。トークンのキャッシュは localStorage。
//
// クライアントID・テナントIDは秘密の値ではないので、ここにそのまま書いてよい。
// Entra ID アプリ「YEC社内アプリ」(シングルテナント)。空にするとサインイン画面に「設定が未完了」と出る。
const AUTH_CLIENT_ID = '274a5438-f749-42ab-b11a-a32bfe1b2352';
const AUTH_TENANT_ID = 'f7665abf-ef6f-4427-bda0-3700cd192870';

const GRAPH_SCOPES = ['User.Read', 'https://graph.microsoft.com/Sites.Selected'];
const GRAPH_BASE_URL = 'https://graph.microsoft.com/v1.0';

// サインインで Microsoft のページへ移る前の ?qrToken= などを覚えておくキー。
// MSAL v5 は元のページへ戻す機能が無く、戻り先はリダイレクトURI(クエリなし)になるため、
// 自前で保存して戻ってきたら URL に付け直す(QRで車両を固定する仕組みを壊さないため)。
const AUTH_RETURN_SEARCH_KEY = 'ug_auth_return_search';

let msalApp = null;
let authAccount = null;

// リダイレクトURIは「今開いているページのフォルダ」。localhost:5174/ でも Pages の /unten-geppo-webapp/ でも
// 同じコードで動くようにする(Entra ID 側に同じURIの登録が必要)。
function authRedirectUri() {
  return location.origin + location.pathname.replace(/[^/]*$/, '');
}

function rememberReturnSearch() {
  if (location.search) sessionStorage.setItem(AUTH_RETURN_SEARCH_KEY, location.search);
}

function restoreReturnSearch() {
  const saved = sessionStorage.getItem(AUTH_RETURN_SEARCH_KEY);
  if (!saved) return;
  sessionStorage.removeItem(AUTH_RETURN_SEARCH_KEY);
  // 戻ってきた直後(サインイン応答は # 側に付く)で、URL にクエリが無いときだけ付け直す
  if (!location.search) history.replaceState(null, '', location.pathname + saved);
}

function isAuthConfigured() {
  return !!(AUTH_CLIENT_ID && AUTH_TENANT_ID);
}

function showSignInScreen(message, isError) {
  const overlay = document.getElementById('signInOverlay');
  const msg = document.getElementById('signInMessage');
  const btn = document.getElementById('signInBtn');
  msg.textContent = message || '';
  msg.classList.toggle('error', !!isError);
  btn.hidden = !isAuthConfigured();
  overlay.hidden = false;
}

function hideSignInScreen() {
  document.getElementById('signInOverlay').hidden = true;
}

function showSignedInUser(account) {
  const box = document.getElementById('authUserBox');
  document.getElementById('authUserName').textContent = account.name || account.username || '';
  box.hidden = false;
}

async function signIn() {
  if (!msalApp) return;
  rememberReturnSearch();
  await msalApp.loginRedirect({ scopes: GRAPH_SCOPES, prompt: 'select_account' });
}

async function signOut() {
  if (!msalApp) return;
  if (!confirm('サインアウトしますか？')) return;
  await msalApp.logoutRedirect({ account: authAccount, postLogoutRedirectUri: authRedirectUri() });
}

// Graph 用のアクセストークン。期限切れ等で対話が必要なら、サインインし直しのページへ移る
// (その場合このPromiseは解決しないまま画面が切り替わる)。
async function getGraphToken() {
  if (!msalApp || !authAccount) throw new Error('サインインしていません');
  try {
    const result = await msalApp.acquireTokenSilent({ scopes: GRAPH_SCOPES, account: authAccount });
    return result.accessToken;
  } catch (err) {
    if (err instanceof msal.InteractionRequiredAuthError) {
      rememberReturnSearch();
      await msalApp.acquireTokenRedirect({ scopes: GRAPH_SCOPES, account: authAccount });
      return new Promise(() => {});
    }
    throw err;
  }
}

// SharePoint(Graph)の呼び出しは必ずここを通す。path は '/sites/...' のような v1.0 以下のパス、
// または @odata.nextLink のような完全なURL。
async function graphFetch(path, options = {}) {
  const token = await getGraphToken();
  const url = /^https:\/\//.test(path) ? path : GRAPH_BASE_URL + path;
  const headers = Object.assign({}, options.headers, { Authorization: `Bearer ${token}` });
  if (options.body && typeof options.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    options = Object.assign({}, options, { body: JSON.stringify(options.body) });
  }
  return fetch(url, Object.assign({}, options, { headers }));
}

// サインインが済んでから onReady(既存の bootstrapApp)を呼ぶ。
async function startWithSignIn(onReady) {
  document.getElementById('signInBtn').addEventListener('click', () => {
    signIn().catch((err) => showSignInScreen(`サインインを開始できませんでした：${err.message}`, true));
  });
  document.getElementById('signOutBtn').addEventListener('click', () => {
    signOut().catch((err) => alert(`サインアウトできませんでした：${err.message}`));
  });

  if (!isAuthConfigured()) {
    showSignInScreen('サインインの設定が未完了です（auth.js にクライアントIDとテナントIDを記入してください）', true);
    return;
  }

  try {
    msalApp = new msal.PublicClientApplication({
      auth: {
        clientId: AUTH_CLIENT_ID,
        authority: `https://login.microsoftonline.com/${AUTH_TENANT_ID}`,
        redirectUri: authRedirectUri(),
      },
      cache: { cacheLocation: 'localStorage' },
    });
    await msalApp.initialize();
    const result = await msalApp.handleRedirectPromise();
    restoreReturnSearch();
    if (result && result.account) msalApp.setActiveAccount(result.account);
    authAccount = msalApp.getActiveAccount() || msalApp.getAllAccounts()[0] || null;
    if (authAccount) msalApp.setActiveAccount(authAccount);
  } catch (err) {
    restoreReturnSearch();
    showSignInScreen(`サインインでエラーが発生しました：${err.message}`, true);
    return;
  }

  if (!authAccount) {
    showSignInScreen('Microsoft 365 のアカウントでサインインしてください');
    return;
  }

  hideSignInScreen();
  showSignedInUser(authAccount);
  onReady();
}
