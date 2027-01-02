"use strict";
/* コスパ×タイパで選ぶ厳選ポイ活案件: config.json を読み、設定に応じて
   GTM / AdSense を注入し、data/ のv2分割ファイル
   （points-offers.json / benefits.json / meta.json）を描画する。
   描画は textContent ベース（XSS回避）、URL は https のみ許可。 */

// 還元率タイルの修飾（相談9）。データ側は固定enumで、表示文言は
// ページ側で決める（自由文だと headline/特典文と食い違うため）
const RATE_MODIFIER_LABELS = {
  "plus": "＋", "max": "最大", "plus-max": "＋最大",
  "includes-base": "通常還元込み"
};

const DEFAULT_CONFIG = {
  siteTitle: "コスパ×タイパで選ぶ厳選ポイ活案件",
  siteDescription: "",
  dataUrl: "data/points-offers.json",
  gtm: { enabled: false, container_id: "" },
  adsense: { enabled: false, client_id: "" },
  moneytizer: { enabled: false, site_id: "", format_id: "", slot_id: "" },
  blogUrl: "https://happynap.net/",
  blogName: "朝から昼寝",
  xUrl: "https://x.com/happynapx",
  regularOffersUrl: "https://happynap.net/regular-points-offers-list/",
  pastOffersUrl: "https://happynap.net/points-offers-for-time-and-value-picks-2026b/",
  disclaimer: "",
  staleWarningHours: 36,
  // 関連案件カードに載せるトップページへのリンク（config.jsonで上書き可）
  topLinks: {
    amazon: { label: "Amazonトップ", url: "https://www.amazon.co.jp/" },
    rakuten: { label: "楽天市場トップ", url: "https://www.rakuten.co.jp/" },
    yahooShopping: { label: "Yahoo!ショッピングトップ", url: "https://shopping.yahoo.co.jp/" }
  }
};

// 自治体案件も通常の厳選キャンペーンとして扱う（2026-12-31ユーザー
// 決定。旧「自治体キャンペーンまとめ」セクションは廃止）。
// 「とりあエントリー当たればラッキー🎯」（type=pickup）は
// 2026-12-31ユーザー決定で本ページから削除し、別ページ
// points-offers-entry-lottery で表示する。両ページは同じ app.js /
// style.css / data を複製して使い（static-puller仕様で親階層参照が
// 禁止のため、publish.sh が毎回同期する）、index.html の
// window.PAGE_OPTIONS で表示対象 type とタイトルを切り替える
const PAGE_OPTIONS = (typeof window !== "undefined" && window.PAGE_OPTIONS) || {};
const PAGE_ITEM_TYPE = PAGE_OPTIONS.itemType === "pickup" ? "pickup" : "curated";
function isDisplayedOnThisPage(item) {
  return item.type === PAGE_ITEM_TYPE;
}

const CATEGORIES = [
  "決済", "EC", "カード", "銀行・証券", "ギフトカード",
  "店舗・外食", "その他"
];

const CATEGORY_EMOJI = {
  "決済": "📱",
  "EC": "🛒",
  "カード": "💳",
  "銀行・証券": "🏦",
  "ギフトカード": "🎁",
  "店舗・外食": "🍽️",
  "その他": "📌"
};

// ポイ活案件のタイプ（2026-12-31ユーザー決定）。数値から自動判定する
// 4種で、データには保存しない。絞り込みは詳細検索の中に置く
const TYPES = [
  {
    id: "quick",
    label: "数分で数百P",
    test: (item) => item.effortMinutes != null && item.effortMinutes <= 10 &&
      item.maxBenefitYen != null && item.maxBenefitYen >= 300
  },
  {
    id: "thousands",
    label: "数千P～",
    test: (item) => item.maxBenefitYen != null && item.maxBenefitYen >= 3000
  },
  {
    id: "ten-thousand",
    label: "1万P～",
    test: (item) => item.maxBenefitYen != null && item.maxBenefitYen >= 10000
  },
  {
    id: "high-rate",
    label: "高還元",
    test: (item) => item.ratePercent != null && item.ratePercent >= 10
  }
];

let config = { ...DEFAULT_CONFIG };
let allItems = [];
// タグ（詳細下部に表示し、詳細検索で絞り込める。2026-12-31整理で
// 6種類）。対象者・エントリー・クーポン取得・抽選・先着は属性
// タイル側で出すためタグに含めず、構造化フィールド（audience /
// entryRequired / couponRequired / certainties）に持つ。コンボは
// isBenefitDetailCombo フラグ。自治体・ふるさと納税はカテゴリ／
// タイル廃止の受け皿として追加した
const TAGS = ["チャージ系", "紹介", "ポイントサイト経由", "現金還元",
  "自治体", "ふるさと納税", "昼寝の一言あり"];
// 「管理者コメントあり」はデータの tags には保存せず、管理者コメントの
// 有無から表示・絞り込み・検索用に自動で付ける（2027-01-02ユーザー指示）
function itemTags(item) {
  const tags = (Array.isArray(item.tags) ? item.tags : [])
    .filter((tag) => TAGS.includes(tag) && tag !== "昼寝の一言あり");
  if (hasAdminComment(item)) tags.push("昼寝の一言あり");
  return tags;
}
const selectedTags = new Set();
const selectedTypes = new Set();
// 詳細の開閉はカードごとに独立させる。絞り込み・並び替えで再描画しても
// 開いていた詳細が閉じないよう、開いている案件IDを保持する
const openDetailIds = new Set();
const openAdminCommentIds = new Set();

// 詳細表示: スマホ幅（600px以下、カテゴリタイルの境界と同じ）は
// 折りたたみを開く従来表示、幅がある環境（PC・タブレット、
// 601px以上。カードが2列になる幅）ではモーダルでポップアップ表示
// する（2026-12-30ユーザー指示。2列で片方の詳細を開くと隣カードに
// 大きな空白ができるため）。モーダルはネイティブ <dialog> の
// showModal を使い、Esc・背景クリック・×ボタンで閉じられる。
// 詳細の中身は複製せず dialog へ移し、閉じたら元の <details> へ
// 戻す（紹介コードのコピー等のイベントをそのまま活かすため）
const DETAIL_MODAL_QUERY = "(min-width: 601px)";
let detailModal = null;
let detailModalBody = null;
let detailModalTitle = null;
let detailModalClose = null;
let detailModalReturn = null;

function ensureDetailModal() {
  if (detailModal) return detailModal;
  detailModal = el("dialog", "detail-modal");
  detailModal.setAttribute("aria-labelledby", "detail-modal-title");
  const header = el("div", "detail-modal-header");
  detailModalTitle = el("span", "detail-modal-title");
  detailModalTitle.id = "detail-modal-title";
  header.appendChild(detailModalTitle);
  detailModalClose = el("button", "detail-modal-close", "×");
  detailModalClose.type = "button";
  detailModalClose.setAttribute("aria-label", "詳細を閉じる");
  detailModalClose.addEventListener("click", () => closeDetailModal());
  header.appendChild(detailModalClose);
  detailModal.appendChild(header);
  detailModalBody = el("div", "detail-modal-body");
  detailModal.appendChild(detailModalBody);
  // 背景（dialog の外側）クリックで閉じる
  detailModal.addEventListener("click", (event) => {
    if (event.target !== detailModal) return;
    const rect = detailModal.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) {
      closeDetailModal();
    }
  });
  // Esc・×・背景・「詳細を閉じる」のどれで閉じてもここで後始末する
  detailModal.addEventListener("close", () => {
    const back = detailModalReturn;
    detailModalReturn = null;
    document.documentElement.classList.remove("modal-open");
    if (back) {
      while (detailModalBody.firstChild) {
        back.details.appendChild(detailModalBody.firstChild);
      }
      if (!back.skipFocus) back.summaryEl.focus();
    }
  });
  document.body.appendChild(detailModal);
  return detailModal;
}

function openDetailModal(item, details, summaryEl) {
  if (typeof HTMLDialogElement === "undefined") return false;
  ensureDetailModal();
  if (typeof detailModal.showModal !== "function" || detailModal.open) {
    return false;
  }
  detailModalTitle.textContent = item.title;
  // summary 以外の中身を dialog へ移す
  for (const node of [...details.childNodes]) {
    if (node !== summaryEl) detailModalBody.appendChild(node);
  }
  detailModalReturn = { details, summaryEl, skipFocus: false };
  document.documentElement.classList.add("modal-open");
  detailModal.showModal();
  detailModalBody.scrollTop = 0;
  detailModalClose.focus();
  return true;
}

function closeDetailModal(skipFocus) {
  if (detailModal && detailModal.open) {
    if (detailModalReturn) detailModalReturn.skipFocus = !!skipFocus;
    detailModal.close();
  }
}

function detailModalWanted() {
  return window.matchMedia(DETAIL_MODAL_QUERY).matches;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/* 詳細の見出しラベル。先頭の絵文字は固定幅のスロットに入れて
   大きさと位置を揃え、見出しの階層は絵文字でなく文字サイズ・
   太さ・左のバー・余白で表す（絵文字は種類ごとに描画幅が違い、
   そのまま置くと見出しの左端とレベル感がばらつくため。
   2026-12-30ユーザー指示） */
function headingLabel(text) {
  const span = el("span", "detail-heading-label");
  const match = /^(\p{Extended_Pictographic}\uFE0F?)\s*/u.exec(text);
  if (match) {
    const emoji = el("span", "heading-emoji", match[1]);
    emoji.setAttribute("aria-hidden", "true");
    span.appendChild(emoji);
    span.appendChild(document.createTextNode(text.slice(match[0].length)));
  } else {
    span.textContent = text;
  }
  return span;
}

function isHttps(url) {
  return /^https:\/\//.test(url || "");
}

function injectGtm(containerId) {
  /* head の早期ローダーが注入済みなら二重注入しない */
  if (window.__gtmInjected) return;
  if (!/^GTM-[A-Z0-9]+$/i.test(containerId || "")) return;
  window.__gtmInjected = true;
  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
  const script = document.createElement("script");
  script.async = true;
  script.src = "https://www.googletagmanager.com/gtm.js?id=" + encodeURIComponent(containerId);
  document.head.appendChild(script);
}

function injectAdsense(client, autoAds) {
  if (window.__adsenseInjected) return;
  if (!autoAds || !/^ca-pub-\d+$/.test(client || "")) return;
  window.__adsenseInjected = true;
  const script = document.createElement("script");
  script.async = true;
  script.crossOrigin = "anonymous";
  script.src = "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=" + encodeURIComponent(client);
  document.head.appendChild(script);
  window.adsbygoogle = window.adsbygoogle || [];
  window.adsbygoogle.push({ google_ad_client: client, enable_page_level_ads: true });
}

function injectMoneytizer(moneytizer) {
  /* The Moneytizer（DOUBLE SKYRAIL専用）: 広告フォーマットごとにタグの
     書き方が違うため、この組み立ては DOUBLE SKYRAIL 形式に限る。
     他フォーマットを使う場合はコード側の追加対応が必要。
     config.json の構造化フィールドから組み立てる。
     生コードは config に書かない（エスケープ・注入回避）。
     {"moneytizer":{"enabled":true,"site_id":"126461","format_id":"4","slot_id":"26324"}} */
  if (!moneytizer || typeof moneytizer !== "object" || !moneytizer.enabled) return;
  const siteId = String(moneytizer.site_id || "");
  const formatId = String(moneytizer.format_id || "");
  const slotId = String(moneytizer.slot_id || "");
  if (!/^\d+$/.test(siteId) || !/^\d+$/.test(formatId)) return;
  if (slotId && /^\d+$/.test(slotId)) {
    const style = document.createElement("style");
    style.textContent = "@media (min-width: 1024px) { #sas_" + slotId +
      " { position: fixed; right: 0px; top: 90px; z-index: 99999999; } }";
    document.head.appendChild(style);
  }
  const div = document.createElement("div");
  div.id = siteId + "-" + formatId;
  const gen = document.createElement("script");
  gen.src = "https://ads.themoneytizer.com/s/gen.js?type=" + encodeURIComponent(formatId);
  const request = document.createElement("script");
  request.src = "https://ads.themoneytizer.com/s/requestform.js?siteId=" +
    encodeURIComponent(siteId) + "&formatId=" + encodeURIComponent(formatId);
  div.appendChild(gen);
  div.appendChild(request);
  document.body.appendChild(div);
}


function injectLinkSwitch(vcPidValue) {
  /* バリューコマース LinkSwitch: vc_pidはデータ生成時に環境変数から
     データJSONへ埋め込む（config.jsonには書かない）。 */
  const vcPid = String(vcPidValue || "");
  if (!/^\d+$/.test(vcPid)) return;
  window.vc_pid = vcPid;
  const script = document.createElement("script");
  script.src = "https://aml.valuecommerce.com/vcdal.js";
  script.async = true;
  document.body.appendChild(script);
}

function parseDate(value) {
  if (!value) return null;
  const d = new Date(value + "T00:00:00+09:00");
  return Number.isNaN(d.getTime()) ? null : d;
}

function fmtDate(value) {
  const d = parseDate(value);
  if (!d) return "未定";
  return d.toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric" });
}

// 日付文字列（YYYY-MM-DD）は日本時間の暦日そのものなので、
// 年・月・日は文字列から取る。Dateのローカル時刻getterを使うと
// 閲覧者のタイムゾーン次第で前日にずれる
function dateParts(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || "");
  return match ? { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) } : null;
}

// 詳細の期間は同年なら終了側の年を省く（2027/1/1〜1/3）。
// 両側フル表記だとスマホ幅で折り返し、年も重複する
function fmtDateRange(startValue, endValue) {
  const start = dateParts(startValue);
  const end = dateParts(endValue);
  if (!start && !end) return "";
  if (!start) return "〜" + fmtDate(endValue);
  if (!end) return fmtDate(startValue) + "〜";
  const endText = start.year === end.year
    ? end.month + "/" + end.day : fmtDate(endValue);
  return fmtDate(startValue) + "〜" + endText;
}

// m/dは日付文字列から取る（Dateのローカル時刻getterだと
// 日本より西のタイムゾーンで前日表示になる。期間タイルと同じ理由）
function fmtMonthDay(value) {
  const parts = dateParts(value);
  return parts ? parts.month + "/" + parts.day : "";
}

function fmtDateShort(value, today) {
  const parts = dateParts(value);
  const d = parseDate(value);
  if (!parts || !d) return "未定";
  const md = parts.month + "/" + parts.day;
  const todayYear = Number(new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", year: "numeric"
  }).format(today));
  // 属性タイルは幅が狭いため原則m/d。遠い翌年以降だけ年を付ける
  return parts.year !== todayYear && (d - today) / 86400000 > 60
    ? parts.year + "/" + md : md;
}

function fmtGeneratedAt(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "不明";
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type).value;
  return get("year") + "-" + get("month") + "-" + get("day") + " " +
    get("hour") + ":" + get("minute") + " JST";
}

// ページタイトルの行頭に【x/x更新】を付ける（2026-12-31ユーザー決定）。
// 日付は案件が最後に新たに追加された日（firstReportedAt の最大値、
// JSTの月/日）で、既存案件の更新やデータ生成だけでは進まない
// （2027-01-02ユーザー決定）。静的HTMLの<title>も publish.sh が
// 同じ形に書き換える（JS実行前・検索結果用）。日付が読めなければ付けない
function latestAddedAt(items) {
  let latest = null;
  for (const item of items || []) {
    const d = new Date(item && item.firstReportedAt);
    if (!Number.isNaN(d.getTime()) &&
        (latest === null || d.getTime() > latest.getTime())) {
      latest = d;
    }
  }
  return latest ? latest.toISOString() : null;
}

function titleWithUpdateDate(dateValue, baseTitle) {
  const d = new Date(dateValue);
  if (Number.isNaN(d.getTime())) return baseTitle;
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", month: "numeric", day: "numeric"
  }).formatToParts(d);
  const get = (type) => parts.find((part) => part.type === type).value;
  return "【" + get("month") + "/" + get("day") + "更新】" + baseTitle;
}

// 日本時間の暦日で数えた残日数。時刻で割って丸めると、終了前日の夜に
// 「あと0日」になったり最終日の夜に残日数が消えたりする
function calendarDaysUntil(date, today) {
  if (!date) return null;
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(today);
  const get = (type) => parts.find((p) => p.type === type).value;
  const todayStart = new Date(get("year") + "-" + get("month") + "-" + get("day") + "T00:00:00+09:00");
  return Math.round((date - todayStart) / 86400000);
}

function statusOf(item, today) {
  const start = parseDate(item.startAt);
  const end = parseDate(item.endAt);
  if (end && today > new Date(end.getTime() + 24 * 3600 * 1000 - 1)) return "ended";
  if (start && today < start) return "upcoming";
  if (end && calendarDaysUntil(end, today) <= 3) return "endingSoon";
  return "active";
}

// 中止・早期終了（statusOverride）は期間が残っていても終了扱いにする
// （設計書第7章）。バッジだけ変えて一覧・残日数・薄表示が開催中の
// ままだと、参加できない案件が参加できるように見える
function isEndedLike(item, today) {
  return statusOf(item, today) === "ended" ||
    item.statusOverride === "cancelled" ||
    item.statusOverride === "ended-early";
}

function badge(text, urgent) {
  return el("span", urgent ? "badge urgent" : "badge", text);
}

// バナー画像として表示できる画像を持つか。renderCard 側でも使い、
// 画像なし案件では headline＋タイトルをバナーエリアへ移して
// カード内では重複させない（2026-12-31ユーザー決定）
function hasBannerImage(item) {
  return !!(item.image &&
    (isHttps(item.image.url) ||
      /^images\/[a-z0-9][a-z0-9-]*\.webp$/.test(item.image.url)));
}

function renderBanner(item) {
  const banner = el("div", "banner");
  const labels = el("span", "banner-labels");
  labels.appendChild(el("span", "banner-category-label", (CATEGORY_EMOJI[item.category] || "📌") + " " + item.category));
  // 複数特典の件数はタイトルに入れず、カテゴリラベルの下の
  // ラベルで出す（1件の案件には出さない。2026-12-30変更）。
  // 件数は実数で数える：benefits[] があればその件数、無ければ
  // benefit の行数。ただし行の内訳書きで実数とずれる案件は
  // benefitCount で実数を指定する。同じ条件で金額だけ違う
  // まとめ書き（秋田市の5決済等）や率積み上げ・還元率内訳の
  // 内訳行（楽天リーベイツ・セブン・teppay等）は特典詳細1件扱いで、
  // 件数ラベルも特典番号も使わない（2026-12-30 23:27・23:36
  // ユーザー決定。定義は設計書3.3節）
  const benefitCount = displayedBenefitCount(item);
  if (benefitCount > 1) {
    labels.appendChild(el("span", "banner-benefit-count-label", "特典" + benefitCount + "件"));
  }
  banner.appendChild(labels);
  if (hasBannerImage(item)) {
    const img = el("img", "banner-img");
    img.src = item.image.url;
    img.alt = item.image.alt || "";
    img.loading = "lazy";
    banner.appendChild(img);
  } else {
    // バナーが無いときは、アイコン＋headline＋タイトルをバナー
    // エリアに表示する（2026-12-31ユーザー決定。旧・絵文字＋
    // サービス名プレースホルダから変更）。この場合カード内の
    // headline＋タイトルは非表示にして重複させない（renderCard側）
    banner.classList.add("banner-placeholder");
    banner.appendChild(el("span", "banner-emoji", CATEGORY_EMOJI[item.category] || "📌"));
    if (item.headline) {
      const headline = el("span", "banner-headline");
      appendHeadline(headline, item.headline);
      banner.appendChild(headline);
    }
    banner.appendChild(el("span", "banner-title", item.title));
    if (hasAdminComment(item)) {
      banner.classList.add("has-admin-comment");
      banner.appendChild(adminCommentIcon());
    }
  }
  // 出典はバナーの有無によらず右下に重ねて表示する
  if (item.sourceName) {
    banner.appendChild(el("span", "banner-credit", "出典：" + item.sourceName));
  }
  return banner;
}


// 特典ごとの公式URL・関連URLは小さめのボタンで出す（案件全体の
// キャンペーンページボタンと同格にしない）
function smallLinkButton(label, url, ariaLabel) {
  const a = el("a", "small-link-button", label);
  a.href = url;
  if (!url.startsWith("#")) {
    a.target = "_blank";
    a.rel = "noopener";
  }
  if (ariaLabel) a.setAttribute("aria-label", ariaLabel);
  return a;
}

// 特典レコードの一覧に正規化する。benefits[] があればそれを使い、
// 無ければ従来形式（benefit の行＋benefitLinks）から組み立てる
// 「特典○件」の件数（実数）。benefitCount 指定が最優先、次に
// benefits[] の件数、無ければ benefit の行数
function displayedBenefitCount(item) {
  // v2では参照している特典詳細の件数が実数。1件扱い案件は参照1件で、
  // 件数ラベルも特典番号も出ない（2026-12-30決定）
  if (Array.isArray(item.referencedBenefitIds) &&
      item.referencedBenefitIds.length > 0) {
    return item.referencedBenefitIds.length;
  }
  if (Number.isInteger(item.benefitCount) && item.benefitCount >= 1) {
    return item.benefitCount;
  }
  return benefitEntries(item).length;
}

function benefitEntries(item) {
  if (Array.isArray(item.benefits) && item.benefits.length > 0) {
    return item.benefits.map((entry) => ({
      includeInTotal: entry.includeInTotal !== false,
      label: entry.label || null,
      text: String(entry.benefit || ""),
      cap: entry.cap || null,
      efficientSpend: entry.efficientSpend || null,
      conditions: Array.isArray(entry.conditions) ? entry.conditions : [],
      notes: Array.isArray(entry.notes) ? entry.notes : [],
      cautions: Array.isArray(entry.cautions) ? entry.cautions : [],
      referralCode: entry.referralCode || null,
      referralUrl: isHttps(entry.referralUrl) ? entry.referralUrl : null,
      referralUrlLabel: entry.referralUrlLabel || null,
      payoutTiming: entry.payoutTiming || null,
      pointExpiry: entry.pointExpiry || null,
      // コンボ案件では各特典の中に期間・対象者・付与時期・
      // ポイント有効期限を出す（2027-01-02ユーザー指示）。
      // 期間は特典詳細レコードの validFrom/validUntil、
      // エントリー期間は entryStartAt/entryEndAt、対象者は
      // audienceNote（短い注記）／audience（総称）を使う
      validFrom: entry.validFrom || null,
      validUntil: entry.validUntil || null,
      entryStartAt: entry.entryStartAt || null,
      entryEndAt: entry.entryEndAt || null,
      entryRequired: entry.entryRequired === true,
      audience: entry.audience || null,
      audienceNote: entry.audienceNote || null,
      isPermanent: entry.isPermanent === true,
      referralCodeLabel: entry.referralCodeLabel || null,
      url: isHttps(entry.url) ? entry.url : null,
      // 表示は「公式ページ」に短縮されるが、読み上げではどの特典の
      // ページか分かるよう特典名を残す（同じ文言のボタンが並ぶため）
      urlLabel: entry.label ? "公式ページ（" + entry.label + "）" : "公式ページ",
      // 任意欄: {label, url} リンクと {label?, text} 文字列のみ
      relatedLinks: (Array.isArray(entry.relatedLinks) ? entry.relatedLinks : [])
        .filter((link) => link && (isHttps(link.url) ||
          /^#[a-z0-9][a-z0-9-]*$/.test(link.url || "") ||
          (typeof link.text === "string" && link.text.trim())))
    }));
  }
  const benefitLinks = Array.isArray(item.benefitLinks) ? item.benefitLinks : [];
  return String(item.benefit || "").split("\n")
    .map((line) => line.trim()).filter(Boolean)
    .map((line, index) => {
      const blink = benefitLinks[index];
      return {
        includeInTotal: true,
        label: null, text: line, cap: null, efficientSpend: null,
        conditions: [], notes: [], cautions: [], referralCode: null, referralCodeLabel: null,
        referralUrl: null, referralUrlLabel: null,
        payoutTiming: null, pointExpiry: null,
        validFrom: null, validUntil: null,
        entryStartAt: null, entryEndAt: null, entryRequired: false,
        audience: null, audienceNote: null, isPermanent: false,
        url: blink && isHttps(blink.url) ? blink.url : null,
        urlLabel: (blink && blink.label) || "公式ページ",
        relatedLinks: []
      };
    });
}

// コンボ案件（特典詳細2件以上）の詳細表示（2027-01-02ユーザー指示）:
// 期間・対象者の見出しは残して中身を「各特典を参照」とし、各特典の
// 中に期間・対象者・付与時期・ポイント有効期限を書く。特典ごとに
// 期間・対象者・付与時期が違う案件（ファミマカード特典4等）で、
// 案件側の1行にまとめるとどれのことか分からなくなるため。
// 値の出どころは特典詳細レコード（validFrom/validUntil・
// entryStartAt/entryEndAt・audienceNote/audience・payoutTiming・
// pointExpiry）で、特典側に無い項目は案件側の値を継承する。
// 1⃣と同じ内容の項目は繰り返さず「○○：1⃣と同じ」にまとめる
// （全部同じなら1行、部分的に同じならその項目だけまとめる）
function benefitMetaValues(item, entry) {
  const periodStart = entry.validFrom || item.startAt;
  const periodEnd = entry.validUntil || (entry.isPermanent ? null : item.endAt);
  let period = fmtDateRange(periodStart, periodEnd);
  if (entry.isPermanent && !periodEnd) period += "（常設）";
  // エントリー期間は期間と違う場合だけ併記し、同じ場合はその旨を書く
  const entryStart = entry.entryStartAt ||
    (entry.entryEndAt ? item.entryStartAt : null);
  const entryEnd = entry.entryEndAt ||
    (entry.entryRequired ? item.entryEndAt : null);
  if (entryEnd) {
    if (entryStart === periodStart && entryEnd === periodEnd) {
      period += "（エントリー期間も同じ）";
    } else if (entryStart) {
      period += "（エントリー期間 " + fmtDateRange(entryStart, entryEnd) + "）";
    } else {
      period += "（エントリーは" + fmtDate(entryEnd) + "まで）";
    }
  }
  const audience = entry.audienceNote ||
    (entry.audience && entry.audience !== item.audience
      ? entry.audience
      : (item.audienceNote || entry.audience || item.audience));
  return [
    ["📅期間", period || null],
    ["👤対象者", audience || null],
    ["📥付与時期", entry.payoutTiming || item.payoutTiming || null],
    ["⏳ポイント有効期限", entry.pointExpiry || item.pointExpiry || null]
  ];
}

// 各特典の補足行（期間・対象者・付与時期・ポイント有効期限）。
// 2件目以降で1件目と同じ項目は「ラベル：1⃣と同じ」の1行にまとめる
function benefitMetaLines(item, entries, index) {
  const values = benefitMetaValues(item, entries[index])
    .filter(([, value]) => value);
  if (index === 0) {
    return values.map(([label, value]) => ({ text: label + "：" + value }));
  }
  const first = new Map(benefitMetaValues(item, entries[0]));
  const own = values.filter(([label, value]) => first.get(label) !== value);
  const sameLabels = values
    .filter(([label, value]) => first.get(label) === value)
    .map(([label]) => label);
  const lines = own.map(([label, value]) => ({ text: label + "：" + value }));
  if (sameLabels.length > 0) {
    lines.push({ sameAsFirst: sameLabels.join("・") + "：" });
  }
  return lines;
}

function appendBenefitMeta(parent, item, entries, index, tagName) {
  for (const line of benefitMetaLines(item, entries, index)) {
    const p = el(tagName, "benefit-set-sub");
    if (line.sameAsFirst) {
      p.appendChild(document.createTextNode(line.sameAsFirst));
      p.appendChild(el("span", "benefit-number", "1"));
      p.appendChild(document.createTextNode("と同じ"));
    } else {
      p.textContent = line.text;
    }
    parent.appendChild(p);
  }
}

// 上限の書き方（相談16、2026-12-30ユーザー決定）:
//   🔺上限
//   特典　ｘｘｘ
//   利用金額　ｘｘｘ
// 合計上限を訴求している案件（capScope="total"、メルカード・
// ビックカメラ等）は特典リストの1⃣より上に単に「合計」として出し、
// 個別の上限は特典の最後に「🔺上限」で出す。特典文の言い換えになる
// 上限（App Store PayPay「上限1,000P」等）も、統一的に上限が書いて
// あった方が分かりやすいため残す（削除しない）。
// cap は上限の特典額、efficientSpend は上限到達の利用金額。
// 合計に含む特典が一部だけの案件は、見出しを分ける代わりに
// 「合計」のところで含む特典番号を示す（相談17、2026-12-30
// ユーザー決定。例 エアウォレット合計6,000円相当（1⃣2⃣4⃣5⃣7⃣））。
// データは totalBenefitNumbers（特典リストの番号、1始まり）に持ち、
// benefits構造化では referencedBenefitIds の合計フラグに対応付ける。
// 全部含む場合は番号を並べても情報が増えないため表示しない。
function capBlock(cap, efficientSpend, isTotal, totalNumbers, benefitCount) {
  if (!cap && !efficientSpend) return null;
  const block = el("div", "cap-block" + (isTotal ? " cap-block-total" : ""));
  const heading = el("p", "cap-heading");
  heading.appendChild(headingLabel(isTotal ? "合計" : "🔺上限"));
  block.appendChild(heading);
  const dl = el("dl", "cap-rows");
  if (cap) {
    dl.appendChild(el("dt", null, "特典"));
    const dd = el("dd");
    const numbers = (Array.isArray(totalNumbers) ? totalNumbers : [])
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= benefitCount);
    // 合計の内訳が「（A＋B）」形式で、要素数が合計に含む特典の数と
    // 一致する場合は、各要素の頭に特典番号バッジを付けて
    // 「（1⃣A＋2⃣B）」と出す（2027-01-01ユーザー決定）。
    // 末尾に番号だけを並べる旧表示より、どの特典の分かが読み取れる
    const breakdown = isTotal && numbers.length > 0 &&
      numbers.length < benefitCount
      ? cap.match(/^(.*)（([^（）]*＋[^（）]*)）\s*$/)
      : null;
    const parts = breakdown ? breakdown[2].split("＋") : null;
    if (parts && parts.length === numbers.length) {
      dd.appendChild(document.createTextNode(breakdown[1] + "（"));
      parts.forEach((part, i) => {
        if (i > 0) dd.appendChild(document.createTextNode("＋"));
        dd.appendChild(el("span", "benefit-number", String(numbers[i])));
        dd.appendChild(document.createTextNode(part));
      });
      dd.appendChild(document.createTextNode("）"));
    } else {
      dd.appendChild(document.createTextNode(cap));
      if (isTotal && numbers.length > 0 && numbers.length < benefitCount) {
        const wrap = el("span", "total-benefit-numbers");
        wrap.appendChild(document.createTextNode("（"));
        wrap.appendChild(el("span", "visually-hidden", "合計に含む特典："));
        for (const n of numbers) {
          wrap.appendChild(el("span", "benefit-number", String(n)));
        }
        wrap.appendChild(document.createTextNode("）"));
        dd.appendChild(wrap);
      }
    }
    dl.appendChild(dd);
  }
  if (efficientSpend) {
    dl.appendChild(el("dt", null, "利用金額"));
    dl.appendChild(el("dd", null, efficientSpend));
  }
  block.appendChild(dl);
  return block;
}

// 当サイトの紹介コード（招待コード）は、本文に埋めず太字・等幅・
// 大きめの専用表示にし、コピーボタンを付ける
// （2026-12-30ユーザー決定。PR表記は冒頭の広告表示で包括するため
// 付けない。2026-12-31ユーザー決定）。データは benefits[].referralCode
// （案件全体のコードは item.referralCode）に持ち、表示名が
// 「招待コード」等の場合は referralCodeLabel で指定する
function referralCodeBox(code, label) {
  const box = el("span", "referral-code");
  box.appendChild(el("span", "referral-code-label", label || "紹介コード"));
  const strong = el("strong", "referral-code-value", code);
  box.appendChild(strong);
  const copy = el("button", "referral-code-copy", "コピー");
  copy.type = "button";
  copy.setAttribute("aria-label", (label || "紹介コード") + " " + code + " をコピー");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(code);
      copy.textContent = "コピーしました";
    } catch {
      // clipboard が使えない環境ではコードを選択状態にして手動コピーを促す
      const range = document.createRange();
      range.selectNodeContents(strong);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      copy.textContent = "選択しました";
    }
    setTimeout(() => { copy.textContent = "コピー"; }, 2000);
  });
  box.appendChild(copy);
  return box;
}

// 紹介リンク（2027-01-02ユーザー指示）。紹介コードと同じ専用
// ボックスで、ラベル＋リンクを開くボタン＋コピーボタンを出す。
// データは benefits[].referralUrl（案件全体は item.referralUrl）、
// 表示名は referralUrlLabel（既定「紹介リンク」）
function referralLinkBox(url, label) {
  const box = el("span", "referral-code");
  box.appendChild(el("span", "referral-code-label", label || "紹介リンク"));
  const a = el("a", "referral-link-open", "リンクを開く");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  box.appendChild(a);
  const copy = el("button", "referral-code-copy", "コピー");
  copy.type = "button";
  copy.setAttribute("aria-label", (label || "紹介リンク") + "をコピー");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(url);
      copy.textContent = "コピーしました";
    } catch {
      copy.textContent = "コピーできませんでした";
    }
    setTimeout(() => { copy.textContent = "コピー"; }, 2000);
  });
  box.appendChild(copy);
  return box;
}

// 専用フィールドが無い従来データでも、文中の「紹介コード ○○」
// 「招待コード ○○」はコード部分を太字・等幅で目立たせる
const REFERRAL_CODE_RE = /((?:紹介コード|招待コード)\s+)([A-Za-z0-9][A-Za-z0-9_-]{2,})/g;
function appendWithReferralHighlight(parent, text, appendPlain) {
  let last = 0;
  for (const match of text.matchAll(REFERRAL_CODE_RE)) {
    if (match.index > last) appendPlain(text.slice(last, match.index));
    parent.appendChild(document.createTextNode(match[1]));
    parent.appendChild(el("strong", "referral-code-inline", match[2]));
    last = match.index + match[0].length;
  }
  if (last < text.length) appendPlain(text.slice(last));
}

// 「被紹介者の特典：…」のようなラベル部を太字にして、どの特典の話か
// 行頭で見分けられるようにする。行の途中のラベル
// （「／紹介者の特典：…」）も同じく太字にする。
// ［〜m/d］のような期限・状態はピル表示にして、特典ごとに期限が違う
// 束ね案件でも期限だけ拾い読みできるようにする
function appendBenefitText(parent, line) {
  // 特典詳細1件扱いの内訳行（楽天リーベイツ・セブン・teppay等）は
  // 1レコードの文章に改行で入る。行ごとに分けて改行を保つ
  const lines = String(line || "").split("\n");
  if (lines.length > 1) {
    lines.forEach((part, index) => {
      if (index > 0) parent.appendChild(el("br"));
      appendBenefitText(parent, part);
    });
    return;
  }
  const appendText = (text, isFirst) => {
    let rest = text;
    let first = true;
    while (rest) {
      const labelRe = isFirst && first
        ? /^([^：]{1,30}：)/
        : /(／)([^／：、。]{1,20}：)/;
      const match = labelRe.exec(rest);
      if (!match) {
        parent.appendChild(document.createTextNode(rest));
        break;
      }
      if (isFirst && first) {
        parent.appendChild(el("strong", null, match[1]));
        rest = rest.slice(match[1].length);
      } else {
        parent.appendChild(document.createTextNode(rest.slice(0, match.index) + match[1]));
        parent.appendChild(el("strong", null, match[2]));
        rest = rest.slice(match.index + match[0].length);
      }
      first = false;
    }
  };
  line.split(/(［[^］]*］)/).forEach((part, partIndex) => {
    if (!part) return;
    if (part.startsWith("［")) {
      // ピルの枠と［］が重なると二重の囲みになるため、括弧は外して出す
      parent.appendChild(el("span", "benefit-deadline", part.slice(1, -1)));
    } else {
      let firstPlain = partIndex === 0;
      appendWithReferralHighlight(parent, part, (plain) => {
        appendText(plain, firstPlain);
        firstPlain = false;
      });
    }
  });
}

// headline のマーカーは特典分の数字部分（特典額・還元率・マイル等の
// 数値＋単位）にだけ付ける（2026-12-30 23:37ユーザー決定、特典分だけ
// に絞るのは2027-01-01ユーザー決定）。全文に付けると目立たせたい数字
// が際立たないため。「最大」「上限」等の言葉や「OFF」は数字ではない
// ので付けない。利用金額（「100円利用」「45,000円以上で」等）や回数
// （「×10回分は」等）、決済数（「5決済で」等）のような条件側の数値
// にも付けない。前後の文脈で判定するので、headlineを書くときは条件
// 数値に「利用」「購入」「以上で」等の条件らしい続きを付けること
// （連携手順・設計書1.7節）。「6マイル/100円」のような率の分母は
// 率の表記の一部として付ける
const HEADLINE_NUMBER_RE = /[0-9０-９][0-9０-９,，]*(?:[.．][0-9０-９]+)?(?:円分相当|円分|円相当|円|ポイント分|ポイント|マイル|％|%|P|倍|決済|個|名|人|回|件|枚|泊|日|か月|ヶ月|ヵ月|年|万|億)?(?:以上|以下|まで)?/g;
const HEADLINE_CONDITION_ACTION_RE =
  /^(?:利用|購入|決済|支払い|支払|チャージ|入金|出金|来店|参加|申込み|申込|登録|注文|予約|買い物|お買い物)/;
function isHeadlineConditionNumber(text, match) {
  const value = match[0];
  const before = text.slice(Math.max(0, match.index - 8), match.index);
  const after = text.slice(match.index + value.length,
                           match.index + value.length + 12);
  const unitMatch = value.match(
    /(円分相当|円分|円相当|円|ポイント分|ポイント|マイル|％|%|P|倍|決済|個|名|人|回|件|枚|泊|日|か月|ヶ月|ヵ月|年|万|億)(?:以上|以下|まで)?$/);
  const unit = unitMatch ? unitMatch[1] : "";
  // 特典らしい続き（「10回分無料」「100P以上確定」等）は特典分
  if (/^分(?:無料|プレゼント|相当|還元)/.test(after)) return false;
  if (/^(?:還元|確定|無料|プレゼント|相当|OFF)/.test(after)) return false;
  // 「100円利用」「25,000円利用で」「3件購入で」「1,000P利用で」等
  if (HEADLINE_CONDITION_ACTION_RE.test(after)) return true;
  // 「45,000円以上で」「5,000円以上の利用」「5,000円以下で」等
  // （「100P以上確定」のような特典分は上で除外済み）
  if (/(?:以上|以下)$/.test(value) &&
      /^(?:で|の|利用|購入|決済|支払|チャージ|買い物|お買い物|注文)/.test(after)) {
    return true;
  }
  // 「×10回分は」「10回分で」「10回まで還元」等の回数条件
  if (unit === "回" &&
      (/^分(?:は|で|の)/.test(after) || /まで$/.test(value))) return true;
  // 「5決済で」「3件で」等の条件数
  if ((unit === "決済" || unit === "回" || unit === "件") &&
      after.startsWith("で")) return true;
  // 「10,000円で」「100円につき」「100円ごとに」は利用側の金額
  // （「6マイル/100円」の分母は率の表記として付ける）
  if (unit === "円" && /^(?:で|につき|ごとに)/.test(after)) return true;
  // 「利用金額5,000円」のような金額ラベル直後
  if (/(?:利用金額|購入額|決済額|チャージ額|支払額|利用額)$/.test(before)) {
    return true;
  }
  // 「上限10回」「最大10回」のような回数上限
  if ((unit === "回" || unit === "決済" || unit === "件") &&
      /(?:上限|最大)$/.test(before)) return true;
  // 「先着100名」「抽選で100名」のような当選・対象人数
  if ((unit === "名" || unit === "人") &&
      /(?:先着|抽選で|合計)$/.test(before)) return true;
  // 「30日以内に利用」のような期限条件
  if (/^以内/.test(after)) return true;
  return false;
}
function appendHeadline(parent, text) {
  let last = 0;
  for (const match of text.matchAll(HEADLINE_NUMBER_RE)) {
    if (match.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, match.index)));
    }
    if (isHeadlineConditionNumber(text, match)) {
      parent.appendChild(document.createTextNode(match[0]));
    } else {
      parent.appendChild(el("mark", null, match[0]));
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

// 特典の公式URLボタン。label の括弧内（「公式ページ（招待）」等）は
// 行頭の太字ラベルと重複するため表示は「公式ページ」に短縮し、
// 全文は aria-label に残す
function benefitUrlButton(entry) {
  if (!entry.url) return null;
  const fullLabel = entry.urlLabel || "公式ページ";
  const shortLabel = fullLabel.replace(/^公式ページ（[^）]*）$/, "公式ページ");
  return smallLinkButton(shortLabel, entry.url, fullLabel + "（別タブで開く）");
}


// 管理者コメント（2027-01-01ユーザー指示）。コメントが無い案件は
// 非表示。初期表示は枕キャラの右隣の吹き出しに本文2行まで＋
// 画像サムネイル、「もっと見る」で吹き出しが枕キャラの下へ移動
// して全文＋画像を表示する。本文はプレーンテキスト（改行保持）。
function adminCommentParts(item) {
  const comment = item.adminComment;
  if (!comment || typeof comment !== "object") return null;
  const text = typeof comment.text === "string" ? comment.text.trim() : "";
  const images = Array.isArray(comment.images)
    ? comment.images.filter((image) => image &&
        typeof image.url === "string" &&
        /^images\/admin-comment-[a-z0-9][a-z0-9-]*\.webp$/.test(image.url))
    : [];
  if (!text && images.length === 0) return null;
  return { text, images };
}

function hasAdminComment(item) {
  return adminCommentParts(item) !== null;
}

// 管理者コメントがある案件は、headline＋タイトル帯の右下に
// 枕キャラのシルエット＋吹き出しの小さな黄色いアイコンを載せる
// （2027-01-02ユーザー指示。シルエットのみで目や口は描かない）
function adminCommentIcon() {
  const icon = el("span", "admin-comment-icon");
  icon.setAttribute("role", "img");
  icon.setAttribute("aria-label", "昼寝の一言あり");
  icon.title = "昼寝の一言あり";
  icon.innerHTML =
    '<svg viewBox="0 0 60 44" aria-hidden="true" focusable="false">' +
    // 枕キャラの輪郭をそのままシルエット化（2027-01-02ユーザー提示画像）
    '<path class="admin-comment-icon-pillow" d="M18.2 10.8 L25.0 11.1 L29.3 12.2 L31.7 11.1 L33.6 10.9 L35.3 12.0 L35.6 14.0 L34.8 16.6 L35.6 20.6 L35.6 25.6 L38.2 27.5 L39.0 29.4 L38.6 30.5 L37.6 31.1 L35.1 30.5 L34.1 34.4 L34.5 36.9 L33.6 38.2 L31.6 38.4 L29.8 37.5 L27.9 37.9 L27.4 40.1 L25.9 41.2 L24.8 41.1 L23.9 40.4 L23.2 38.4 L16.5 38.4 L15.5 40.8 L13.8 41.2 L12.5 40.2 L12.0 38.0 L10.0 37.5 L8.0 38.5 L6.0 38.1 L5.2 36.7 L5.7 34.5 L4.8 30.5 L2.6 31.2 L1.3 30.4 L1.0 29.0 L1.5 27.8 L4.2 25.6 L4.2 20.8 L5.0 16.7 L4.2 13.1 L4.8 11.7 L5.7 11.1 L7.2 10.9 L10.5 12.2 L14.0 11.2 L18.2 10.8 Z"/>' +
    '<path class="admin-comment-icon-bubble" d="M44 3h7a7 7 0 0 1 7 7a7 7 0 0 1-7 7h-2l-8 6 2-6h-2a7 7 0 0 1-7-7a7 7 0 0 1 7-7z"/>' +
    '<circle class="admin-comment-icon-dot" cx="42.5" cy="10" r="1.6"/>' +
    '<circle class="admin-comment-icon-dot" cx="47" cy="10" r="1.6"/>' +
    '<circle class="admin-comment-icon-dot" cx="51.5" cy="10" r="1.6"/>' +
    "</svg>";
  return icon;
}

function renderAdminComment(item) {
  const parts = adminCommentParts(item);
  if (!parts) return null;
  const { text, images } = parts;

  const section = el("section", "admin-comment");
  section.setAttribute("aria-label", "昼寝の一言");
  const avatar = el("img", "admin-comment-avatar");
  avatar.src = "images/admin-character.webp";
  avatar.alt = "管理者の枕キャラ";
  avatar.loading = "lazy";
  section.appendChild(avatar);

  const bubble = el("div", "admin-comment-bubble");
  bubble.id = "admin-comment-" + item.id;
  bubble.appendChild(el("p", "admin-comment-label", "昼寝の一言"));
  if (text) bubble.appendChild(el("p", "admin-comment-text", text));
  if (images.length > 0) {
    const imageWrap = el("div", "admin-comment-images");
    for (const image of images) {
      const link = el("a", "admin-comment-image-link");
      link.href = image.url;
      link.target = "_blank";
      link.rel = "noopener";
      const img = el("img", "admin-comment-image");
      img.src = image.url;
      img.alt = typeof image.alt === "string" ? image.alt : "";
      img.loading = "lazy";
      link.appendChild(img);
      imageWrap.appendChild(link);
    }
    bubble.appendChild(imageWrap);
  }

  // 2行に収まる短文だけなら開閉ボタンは出さない。画像がある場合と
  // 長文・複数行の場合は「もっと見る」で全文表示に切り替える
  const expandable = images.length > 0 || text.split("\n").length > 2 ||
    text.length > 64;
  if (expandable) {
    const toggle = el("button", "admin-comment-toggle");
    toggle.type = "button";
    toggle.setAttribute("aria-controls", bubble.id);
    const applyState = (expanded) => {
      section.classList.toggle("is-expanded", expanded);
      toggle.textContent = expanded ? "閉じる" : "もっと見る";
      toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      if (expanded) openAdminCommentIds.add(item.id);
      else openAdminCommentIds.delete(item.id);
    };
    toggle.addEventListener("click", () => {
      applyState(!section.classList.contains("is-expanded"));
    });
    bubble.appendChild(toggle);
    applyState(openAdminCommentIds.has(item.id));
  } else {
    // 短文は横並びのまま全文表示（is-expandedの縦並びにしない）
    section.classList.add("is-static");
  }
  section.appendChild(bubble);
  return section;
}

function renderCard(item, today) {
  const status = statusOf(item, today);
  const endedLike = isEndedLike(item, today);
  const card = el("article", endedLike ? "card ended" : "card");
  card.id = item.id;
  // headline＋タイトル帯はバナーの上に置く（2027-01-01ユーザー決定。
  // サンプルで検討し本番反映）。特典の数字と案件名を読んでから
  // バナーを見る流れにする。バナーが無い案件は headline＋タイトルを
  // バナーエリア（濃茶地）に表示するため、カード内では出さない
  if (hasBannerImage(item)) {
    const heading = el("div", "card-heading");
    if (item.headline) {
      const headline = el("p", "headline");
      appendHeadline(headline, item.headline);
      heading.appendChild(headline);
    }
    heading.appendChild(el("h3", null, item.title));
    if (hasAdminComment(item)) {
      heading.classList.add("has-admin-comment");
      heading.appendChild(adminCommentIcon());
    }
    card.appendChild(heading);
  }
  card.appendChild(renderBanner(item));

  const badges = el("p", "badges");
  const entryStart = parseDate(item.entryStartAt);
  const entryEnd = parseDate(item.entryEndAt);
  // バッジは全部「期限の注意喚起」に寄せて統一する
  // （2026-12-30ユーザー決定）。形・色は全て同じ赤いピル型で、
  // 文言は日付が分かるものは期限明示に揃える
  // （「エントリーは○/○まで」「終了は○/○まで」「○/○に終了」）。
  // 中止・早期終了は日付を持たないため状態名だけ出す。
  // 「開始前」「エントリー受付中」「エントリー終了」はバッジにしない
  // （期間タイルのm/d〜m/dと事前手続きタイル「要エントリー／
  // エントリー終了」で足りる）。抽選・先着は属性タイル側に出す
  if (item.statusOverride === "cancelled") {
    badges.appendChild(badge("中止", true));
  } else if (item.statusOverride === "ended-early") {
    badges.appendChild(badge("早期終了", true));
  } else if (status === "endingSoon") {
    badges.appendChild(badge("終了は" + fmtMonthDay(item.endAt) + "まで", true));
  } else if (status === "ended") {
    badges.appendChild(badge(fmtMonthDay(item.endAt) + "に終了", true));
  }
  // 「エントリーは○/○まで」は注意喚起としてバッジに残す
  // （期間終了より早い事前エントリー型のみ。期間タイルだけでは
  // 期限を見落とすため。2026-12-30ユーザー決定）
  const endD = parseDate(item.endAt);
  const entryEnded = entryEnd && today > new Date(entryEnd.getTime() + 24 * 3600 * 1000 - 1);
  if (entryEnd && !entryEnded && status !== "ended" && !item.statusOverride &&
      endD && entryEnd < endD) {
    badges.appendChild(badge(
      "エントリーは" + fmtMonthDay(item.entryEndAt) + "まで", true));
  }
  if (item.ovss && typeof item.ovss.score === "number") {
    badges.appendChild(badge("お得指数 " + item.ovss.score));
  }
  if (badges.childNodes.length > 0) card.appendChild(badges);

  // 属性タイル: アイコン＋値。意味はホバー（title）とタップ／クリックで表示
  const audience = item.audience || null;
  const certainties = Array.isArray(item.certainties) ? item.certainties : [];
  // エントリー要否タイルとクーポン要否タイル（相談13、2026-12-30
  // ユーザー決定。複合表示は不格好なため同日23:58に別タイルへ変更）:
  // エントリー要否は常時、クーポンは必要な案件だけ別タイルで出す。申込み
  // （カード入会・口座開設）は対象者タイルで分かるため分けない。
  // データ側は entryRequired（必須、相談7）と couponRequired の
  // 構造化フィールドで持つ（2026-12-31にタグから移行）。
  // エントリー終了はバッジにせず、エントリータイルの値で示す
  // （2026-12-30ユーザー決定。事前エントリー型で顕在化）
  const entryRequired = item.entryRequired || item.entryEndAt;
  const couponRequired = item.couponRequired;
  // エントリー開始がまだ先の案件は、タイル「要エントリー」だけだと
  // 今すぐできると読めるため開始日をタイルに出す（日付バッジ廃止）。
  // エントリー期限は注意喚起バッジ側で出すためタイルには添えない
  let entryValue = null;
  if (entryRequired && (endedLike || entryEnded)) {
    entryValue = "エントリー終了";
  } else if (entryStart && today < entryStart && (entryRequired || item.entryStartAt)) {
    entryValue = fmtMonthDay(item.entryStartAt) + "からエントリー";
  } else if (item.entryRequired || item.entryEndAt) {
    entryValue = "要エントリー";
  } else if (item.entryRequired === false) {
    entryValue = "エントリー不要";
  }
  // 終了扱いの案件ではクーポン取得も終わっているため出さない。
  // エントリーだけ終わって期間中の案件ではクーポンタイルを残す
  const couponValue = couponRequired && !endedLike ? "要クーポン取得" : null;
  const endDate = parseDate(item.endAt);
  const daysLeft = calendarDaysUntil(endDate, today);
  // 開始前は終了日までの日数ではなく期間そのものを出す
  // 終了扱いでは残日数を出さない（早期終了でも「あと○日」と出ると
  // まだ参加できるように読める）。元の終了日だけ残す
  const period = endedLike
    ? (item.endAt ? fmtDateShort(item.endAt, today) + "まで" : "終了済み")
    : status === "upcoming"
    ? fmtDateShort(item.startAt, today) + "〜" + fmtDateShort(item.endAt, today)
    : fmtDateShort(item.endAt, today) + "まで" +
      (daysLeft === 0 ? "（本日まで）"
        : daysLeft != null && daysLeft > 0 ? "（あと" + daysLeft + "日）" : "");
  // 読み順は「いくら・還元率・上限」→「期限」→「エントリー・対象者」。
  // 作業時間は補助情報なので最後に置く（期間を1行目に残すため）
  // 抽選・先着はバッジでなく属性タイルに出す（2026-12-30ユーザー決定）。
  // 終了扱いの案件では出さない（参加できない案件の性質を並べても
  // 判断材料にならないため。旧バッジ時代の扱いを維持）
  const natureParts = [];
  if (!endedLike && (item.type === "pickup" || certainties.includes("抽選"))) {
    natureParts.push("抽選");
  }
  if (!endedLike && certainties.includes("先着")) natureParts.push("先着");
  const nature = natureParts.length > 0 ? natureParts.join("・") : null;
  const tiles = [
    ["🉐", "還元率", item.ratePercent != null
        ? (RATE_MODIFIER_LABELS[item.rateModifier] || "") + item.ratePercent + "%" : null],
    ["🎁", certainties.includes("抽選") || item.type === "pickup" ? "最大特典（抽選）" : "特典の上限",
      item.maxBenefitYen != null
        ? (certainties.includes("抽選") || item.type === "pickup" ? "最大" : "") +
          Number(item.maxBenefitYen).toLocaleString("ja-JP") + "円分" : null],
    ["📅", status === "upcoming" ? "期間" : "期間（終了日）", period],
    ["🎯", "特典の性質", nature],
    ["✍️", "エントリー", entryValue],
    ["🎟", "クーポン取得", couponValue],
    ["👤", "対象者", audience],
    ["⏱", "作業時間の目安", item.effortMinutes != null ? "約" + item.effortMinutes + "分" : null]
  ].filter((tile) => tile[2]);
  if (tiles.length > 0) {
    const grid = el("div", "attr-grid");
    for (const [icon, label, value] of tiles) {
      const tile = el("button", "attr-tile");
      tile.type = "button";
      tile.title = label;
      tile.setAttribute("aria-label", label + ": " + value);
      tile.appendChild(el("span", "attr-icon", icon));
      tile.appendChild(el("span", "attr-label", label));
      tile.appendChild(el("span", "attr-value", value));
      tile.addEventListener("click", () => {
        // ラベルは1枚だけ開く（複数開くと互いやheadlineに重なる）
        const wasOpen = tile.classList.contains("show-label");
        for (const other of grid.children) other.classList.remove("show-label");
        if (!wasOpen) {
          tile.classList.add("show-label");
          clampPopoverX(tile.querySelector(".attr-label"), "translateX(-50%)");
        }
      });
      attachTipClamp(tile, ".attr-label");
      grid.appendChild(tile);
    }
    card.appendChild(grid);
  }
  // 一言コメント（誰向けか）は詳細の折りたたみ内ではなく初期表示で
  // 属性タイル（パネル）の下、「詳細」より上に出す（相談6、2026-12-30
  // ユーザー決定。位置は同日「パネルの下がいいな」で変更）。
  // 順序は headline→タイトル→属性タイル→一言コメント→詳細
  if (item.comment) {
    // 一言コメント冒頭に💡（2027-01-01ユーザー指示。二重付け防止）
    const commentText = item.comment.startsWith("💡")
      ? item.comment : "💡" + item.comment;
    card.appendChild(el("p", "comment", commentText));
  }

  // コンボ案件（特典詳細2件以上）は、期間・対象者の見出しを残して
  // 中身を「各特典を参照」とし、期間・対象者・付与時期・ポイント
  // 有効期限は各特典の中に書く（2027-01-02ユーザー指示）。
  // エントリー期間・付与時期・ポイント有効期限の案件側の行も
  // 各特典側へ移るため、コンボでは出さない。非コンボは従来どおり
  const detailEntries = benefitEntries(item);
  const isCombo = detailEntries.length > 1 &&
    displayedBenefitCount(item) > 1;
  const rows = isCombo
    ? [
        ["📅期間", "各特典を参照"],
        ["👤対象者", "各特典を参照"],
        ["🎁特典", item.benefit]
      ]
    : [
        ["📅期間", fmtDateRange(item.startAt, item.endAt)],
        ["🎁特典", item.benefit]
      ];
  // 対象者の短い注記は詳細の中だけに出す（初期表示のタイルは
  // 「対象者限定」等の総称のまま。2026-12-30ユーザー決定）
  if (!isCombo && item.audienceNote) {
    rows.splice(1, 0, ["👤対象者", item.audienceNote]);
  }
  // 上限（cap / efficientSpend）は独立行にせず、🎁特典の中で
  // 🔺上限ブロックとして出す（相談16）。合計上限は特典リストの
  // 1⃣より上、個別上限は特典の最後。言い換えの上限も統一的に残す
  // 付与時期・ポイント有効期限は専用行（相談3、2026-12-30決定）。
  // ⚠️注意に埋めず payoutTiming / pointExpiry に持つ。特典ごとに
  // 違う場合は benefits[] 側に持ち、特典セット／一覧の中で出す
  if (!isCombo && item.payoutTiming) rows.push(["📥付与時期", item.payoutTiming]);
  if (!isCombo && item.pointExpiry) rows.push(["⏳ポイント有効期限", item.pointExpiry]);
  if (!isCombo && (item.entryStartAt || item.entryEndAt) &&
      !(item.entryStartAt === item.startAt && item.entryEndAt === item.endAt)) {
    rows.splice(1, 0, ["✍️エントリー期間",
      fmtDateRange(item.entryStartAt, item.entryEndAt)]);
  }
  const details = el("details");
  if (openDetailIds.has(item.id)) details.open = true;
  details.addEventListener("toggle", () => {
    if (details.open) openDetailIds.add(item.id);
    else openDetailIds.delete(item.id);
  });
  const summaryEl = el("summary", "details-summary");
  summaryEl.appendChild(document.createTextNode("詳細"));
  const chevron = el("span", "chevron");
  chevron.setAttribute("aria-hidden", "true");
  chevron.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m5 9 7 7 7-7"/></svg>';
  summaryEl.appendChild(chevron);
  details.appendChild(summaryEl);
  // 幅がある環境では折りたたみを開かずモーダルで出す。既に開いて
  // いる場合（アンカー着地等）は通常の開閉のまま閉じられるようにする
  summaryEl.addEventListener("click", (event) => {
    if (!details.open && detailModalWanted() &&
        openDetailModal(item, details, summaryEl)) {
      event.preventDefault();
    }
  });
  // 詳細の冒頭は概要文（どんなキャンペーンかの一文）→期間の順。
  // 一言コメントは初期表示（属性タイルの下）へ出したため詳細には出さない。
  // 概要文に数字・固有条件は書かず特典・条件側に一本化する決まりなので、
  // 期間より前に置いても数字の繰り返しにならない（2026-12-30ユーザー決定）
  if (item.summary) details.appendChild(el("p", "summary", item.summary));
  // 短い項目はラベル列＋値列のグリッド、長い項目（特典の内訳等）は
  // ラベルを上に置いて全幅で出す。値列はスマホ幅で約200pxしかなく、
  // 長文を入れると何行にも折り返して読みにくいため。
  // 🔺上限は特典の補足なので見出しを一段落とす（capBlock）
  // 全幅項目を挟むとグリッドが分かれるため、ラベル列幅はカード内で
  // 統一する（分かれたグリッドごとに最長ラベルが違うと値の左端がずれる）
  // ラベル列幅は見出しの左バー＋絵文字スロット分も含めて見積もる
  // （絵文字は1文字分でなく固定幅スロット1.25emで描画される）
  const shortLabelEm = Math.max(0, ...rows
    .filter(([term, value]) => value &&
      term !== "🎁特典" &&
      String(value).length <= 36)
    .map(([term]) => [...term.replace(/\uFE0F/g, "")].length + 0.8));
  let metaGrid = null;
  let benefitAnchor = null;
  for (const [term, value] of rows) {
    if (!value) continue;
    const sub = false;
    // 複数特典は特典ごとに分けて出す（混ぜない）。詳細の記載方法は
    // detailMode で指定する:
    //   benefit-sets（デフォルト）: 特典1件ごとに特典・条件・注意等の
    //     セットを記載する（benefits[] がある案件）
    //   benefits-only（まとめる指定）: 特典のみ1件ずつ記載し、条件・
    //     注意は案件側にまとめる（エアウォレット型の束ね案件）
    // benefits[] が無い従来データは1セット相当として従来表示のまま
    const entries = benefitEntries(item);
    // 特典詳細1件で固有の条件・URL等を持たない案件は、従来表示
    // （特典文の行リスト＋案件側🔺上限）のままにする。v2では全案件が
    // 特典詳細レコードを持つため、ここで区別しないと単独特典の
    // 表示だけが変わってしまう
    const plainSingle = entries.length === 1 &&
      item.detailMode !== "benefit-sets" &&
      entries[0].conditions.length === 0 && entries[0].notes.length === 0 &&
      entries[0].cautions.length === 0 && !entries[0].url &&
      !entries[0].referralCode && !entries[0].referralUrl &&
      !entries[0].payoutTiming &&
      !entries[0].pointExpiry && entries[0].relatedLinks.length === 0;
    const hasBenefitRecords = Array.isArray(item.benefits) &&
      item.benefits.length > 0 && !plainSingle;
    const benefitsOnly = item.detailMode === "benefits-only";
    if (term === "🎁特典") {
      metaGrid = null;
      const wide = el("div", "meta-wide");
      benefitAnchor = wide;
      // 件数を出すと、開いた直後に内訳が何件あるか分かる
      const benefitHeading = el("span", "meta-wide-label");
      const shownCount = displayedBenefitCount(item);
      benefitHeading.appendChild(headingLabel(
        term + (shownCount > 1 ? "（" + shownCount + "件）" : "")));
      wide.appendChild(benefitHeading);
      // 合計上限を訴求している案件は、内訳を読む前に合計が分かるよう
      // 特典リストの1⃣より上に置く（相談16）
      const isTotalCap = item.capScope === "total";
      if (isTotalCap) {
        // 合計に含む特典番号は includeInTotal から導出する（v2。
        // 旧 totalBenefitNumbers はフォールバック）
        const totalNumbers = entries.some((entry) => !entry.includeInTotal)
          ? entries.map((entry, index) => entry.includeInTotal ? index + 1 : null)
              .filter((n) => n != null)
          : item.totalBenefitNumbers;
        const totalBlock = capBlock(item.cap, item.efficientSpend, true,
          totalNumbers, entries.length);
        if (totalBlock) wide.appendChild(totalBlock);
      }
      if (hasBenefitRecords && !benefitsOnly) {
        entries.forEach((entry, index) => {
          const set = el("div", "benefit-set");
          // 特典ごとの区切りは、📋条件／⚠️注意の見出し（左バー）より
          // 上位の見出しとして帯状に出す（2026-12-30ユーザー指示。
          // 条件・注意見出しの階層は下げない）。番号は四角い数字
          // バッジで、バナー画像等の番号と対応させる（X投稿の1⃣表記）
          if (entries.length > 1) {
            const setHeading = el("p", "benefit-set-heading");
            setHeading.appendChild(el("span", "benefit-number", String(index + 1)));
            setHeading.appendChild(el("span", null,
              entry.label || "特典" + (index + 1)));
            set.appendChild(setHeading);
          }
          const text = el("p", "benefit-set-text");
          // 複数特典では番号・ラベルは上位見出しに出ているため本文に
          // 重ねない。単独特典では従来どおり本文冒頭にラベルを出す
          // （本文冒頭に既にラベル「被紹介者の特典：」等がある場合は
          // label を重ねない。「招待：被紹介者の特典：…」になるため）
          if (entries.length === 1 && entry.label &&
              !/^[^：]{1,30}：/.test(entry.text)) {
            text.appendChild(el("strong", null, entry.label + "："));
          }
          appendBenefitText(text, entry.text);
          set.appendChild(text);
          if (entry.referralCode) {
            const codeP = el("p", "referral-code-row");
            codeP.appendChild(referralCodeBox(entry.referralCode, entry.referralCodeLabel));
            set.appendChild(codeP);
          }
          if (entry.referralUrl) {
            const linkP = el("p", "referral-code-row");
            linkP.appendChild(referralLinkBox(entry.referralUrl, entry.referralUrlLabel));
            set.appendChild(linkP);
          }
          if (isCombo) {
            // 期間・対象者・付与時期・ポイント有効期限は各特典の中に
            // 書く（2027-01-02ユーザー指示。1⃣と同じ項目はまとめる）
            appendBenefitMeta(set, item, entries, index, "p");
          } else {
            if (entry.payoutTiming) {
              set.appendChild(el("p", "benefit-set-sub", "📥付与時期：" + entry.payoutTiming));
            }
            if (entry.pointExpiry) {
              set.appendChild(el("p", "benefit-set-sub", "⏳ポイント有効期限：" + entry.pointExpiry));
            }
          }
          const addSetList = (heading, list, headingClass) => {
            if (list.length === 0) return;
            const setHeading = el("p", "detail-heading" + (headingClass ? " " + headingClass : ""));
            setHeading.appendChild(headingLabel(heading));
            set.appendChild(setHeading);
            const ul = el("ul");
            for (const line of list) {
              const li = el("li");
              appendWithReferralHighlight(li, String(line),
                (plain) => li.appendChild(document.createTextNode(plain)));
              ul.appendChild(li);
            }
            set.appendChild(ul);
          };
          addSetList("📋条件", entry.conditions);
          // 📌備考（補足）と⚠️注意（落とし穴・警告）は分ける
          // （X投稿案の区分に合わせる。相談11、2026-12-30ユーザー決定）
          addSetList("📌備考", entry.notes);
          addSetList("⚠️注意", entry.cautions, "detail-heading-caution");
          // 個別の上限はその特典の最後に🔺上限ブロックで出す（相談16）
          const entryCapBlock = capBlock(entry.cap, entry.efficientSpend, false);
          if (entryCapBlock) set.appendChild(entryCapBlock);
          const setLinks = el("p", "benefit-set-links");
          const urlButton = benefitUrlButton(entry);
          if (urlButton) setLinks.appendChild(urlButton);
          for (const link of entry.relatedLinks) {
            if (link.url) {
              setLinks.appendChild(smallLinkButton(link.label || "関連リンク", link.url));
            }
          }
          if (setLinks.childNodes.length > 0) set.appendChild(setLinks);
          for (const link of entry.relatedLinks) {
            if (!link.url && link.text) {
              set.appendChild(el("p", "custom-entry",
                (link.label ? link.label + "：" : "") + link.text));
            }
          }
          wide.appendChild(set);
        });
      } else {
        // 特典一覧は四角い数字バッジ付きリストにし、バナー画像の
        // 番号（エアウォレット特典1〜8等）と対応させる。番号表記は
        // X投稿の1⃣に揃える。特典が多い案件は項目の切れ目が
        // 分かりにくいため区切り線も付ける。ただし特典詳細1件扱いの
        // 案件（benefitCount=1。率積み上げ・還元率内訳等の内訳行）は
        // 番号を付けない（benefits[] の特典詳細と区別がつかなくなる
        // ため。2026-12-30 23:36ユーザー決定）
        const showNumbers = entries.length > 1 && shownCount > 1;
        const ul = el("ol", "benefit-list" + (showNumbers && entries.length >= 5 ? " benefit-list-many" : ""));
        // 特典詳細1件扱いの内訳行は行ごとに分ける（番号は付けない）
        const listEntries = plainSingle
          ? entries[0].text.split("\n").map((line) => line.trim())
              .filter(Boolean)
              .map((line) => ({ ...entries[0], text: line }))
          : entries;
        listEntries.forEach((entry, index) => {
          const li = el("li");
          if (showNumbers) {
            li.appendChild(el("span", "benefit-number", String(index + 1)));
            li.appendChild(document.createTextNode(" "));
          }
          appendBenefitText(li, entry.text);
          if (isCombo && !plainSingle) {
            // benefits-only表示でも期間・対象者・付与時期・ポイント
            // 有効期限は各特典の中に書く（2027-01-02ユーザー指示）
            appendBenefitMeta(li, item, listEntries, index, "span");
          } else if (entry.payoutTiming || entry.pointExpiry) {
            const sub = el("span", "benefit-set-sub");
            sub.textContent = [entry.payoutTiming ? "📥付与時期：" + entry.payoutTiming : null,
              entry.pointExpiry ? "⏳ポイント有効期限：" + entry.pointExpiry : null]
              .filter(Boolean).join("／");
            li.appendChild(sub);
          }
          if (entry.referralCode) {
            const codeRow = el("span", "referral-code-row");
            codeRow.appendChild(referralCodeBox(entry.referralCode, entry.referralCodeLabel));
            li.appendChild(codeRow);
          }
          if (entry.referralUrl) {
            const linkRow = el("span", "referral-code-row");
            linkRow.appendChild(referralLinkBox(entry.referralUrl, entry.referralUrlLabel));
            li.appendChild(linkRow);
          }
          // 単独特典の上限は案件側capとしてリストの後に1回だけ出す
          const entryCapBlock = plainSingle ? null
            : capBlock(entry.cap, entry.efficientSpend, false);
          if (entryCapBlock) li.appendChild(entryCapBlock);
          const urlButton = benefitUrlButton(entry);
          if (urlButton) {
            li.appendChild(document.createTextNode(" "));
            li.appendChild(urlButton);
          }
          for (const link of entry.relatedLinks) {
            if (link.url) {
              li.appendChild(document.createTextNode(" "));
              li.appendChild(smallLinkButton(link.label || "関連リンク", link.url));
            } else if (link.text) {
              const row = el("span", "custom-entry");
              row.textContent = (link.label ? link.label + "：" : "") + link.text;
              li.appendChild(row);
            }
          }
          ul.appendChild(li);
        });
        wide.appendChild(ul);
      }
      // 個別上限（合計でない案件側 cap）は特典の最後に🔺上限で出す。
      // benefit-sets表示で特典ごとの cap がある場合は各セット内に出るため、
      // 案件側 cap は合計上限のときだけ（上で表示済み）扱い、ここでは出さない
      if (!isTotalCap && !(hasBenefitRecords && !benefitsOnly &&
          entries.some((entry) => entry.cap || entry.efficientSpend))) {
        const block = capBlock(item.cap, item.efficientSpend, false);
        if (block) wide.appendChild(block);
      }
      details.appendChild(wide);
    } else if (String(value).length > 36) {
      metaGrid = null;
      const wide = el("p", "meta-wide");
      const wideLabel = el("span", "meta-wide-label" + (sub ? " meta-sub" : ""));
      wideLabel.appendChild(headingLabel(term));
      wide.appendChild(wideLabel);
      wide.appendChild(document.createTextNode(value));
      details.appendChild(wide);
    } else {
      if (!metaGrid) {
        metaGrid = el("dl", "meta");
        if (shortLabelEm > 0) {
          metaGrid.style.gridTemplateColumns = (shortLabelEm + 0.4) + "em 1fr";
        }
        details.appendChild(metaGrid);
      }
      const dt = el("dt", sub ? "meta-sub" : null);
      dt.appendChild(headingLabel(term));
      metaGrid.appendChild(dt);
      metaGrid.appendChild(el("dd", null, value));
    }
  }
  // 案件全体の紹介コード（特典に紐づかない場合）。特典側に同じ
  // コードがある場合は重複表示しない
  if (item.referralCode &&
      !benefitEntries(item).some((entry) => entry.referralCode === item.referralCode)) {
    const codeP = el("p", "referral-code-row");
    codeP.appendChild(referralCodeBox(item.referralCode, item.referralCodeLabel));
    details.appendChild(codeP);
  }
  // 案件全体の紹介リンク（特典側に同じリンクがある場合は重複表示しない）
  if (isHttps(item.referralUrl) &&
      !benefitEntries(item).some((entry) => entry.referralUrl === item.referralUrl)) {
    const linkP = el("p", "referral-code-row");
    linkP.appendChild(referralLinkBox(item.referralUrl, item.referralUrlLabel));
    details.appendChild(linkP);
  }
  const addList = (heading, list, headingClass) => {
    if (!Array.isArray(list) || list.length === 0) return;
    const listHeading = el("p", "detail-heading" + (headingClass ? " " + headingClass : ""));
    listHeading.appendChild(headingLabel(heading));
    details.appendChild(listHeading);
    const ul = el("ul");
    for (const entry of list) {
      const li = el("li");
      appendWithReferralHighlight(li, String(entry),
        (plain) => li.appendChild(document.createTextNode(plain)));
      ul.appendChild(li);
    }
    details.appendChild(ul);
  };
  // 「エントリー必須」「エントリー不要」「クーポン取得必須」だけの行は
  // エントリー／クーポンタイルと重複するため出さない。場所や期限を含む文
  // （teppay等）は固有情報なので残す
  const conditions = (Array.isArray(item.conditions) ? item.conditions : [])
    .filter((condition) => !["エントリー必須", "エントリー不要", "クーポン取得必須"]
      .includes(String(condition).trim()));
  // 特典ごとのセットに条件・注意がある案件では、案件側の条件・注意は
  // 全特典共通のものとして見出しで区別する
  const setEntries = benefitEntries(item);
  const setsHaveOwn = item.detailMode !== "benefits-only" &&
    Array.isArray(item.benefits) &&
    setEntries.some((entry) => entry.conditions.length > 0 || entry.notes.length > 0 || entry.cautions.length > 0);
  // 参考特典（includeInTotal=false）がある案件では、案件側の共通
  // 条件・備考・注意は合計に含む特典のものとして番号を添える
  // （2027-01-01ユーザー確認。参考特典の条件は特典側に書く）
  const includedNumbers = setEntries
    .map((entry, index) => entry.includeInTotal ? index + 1 : null)
    .filter((n) => n != null);
  const commonSuffix = setsHaveOwn &&
    includedNumbers.length < setEntries.length
    ? "（" + includedNumbers.map((n) => n + "\uFE0F\u20E3").join("") + "）"
    : "";
  addList(setsHaveOwn ? "📋共通条件" + commonSuffix : "📋条件", conditions);
  // 📌備考は補足、⚠️注意は落とし穴・警告（X投稿案の区分に合わせる。
  // 相談11、2026-12-30ユーザー決定）
  addList(setsHaveOwn ? "📌共通の備考" + commonSuffix : "📌備考", item.notes);
  // 注意は落とし穴（対象外・期限等）なので見出しを赤くし条件と区別する（設計書1.1）
  addList(setsHaveOwn ? "⚠️共通の注意" + commonSuffix : "⚠️注意", item.cautions, "detail-heading-caution");
  // 関連URL（X投稿等）と追加リンク（ダウンロード等）は、どちらも
  // ラベルで中身が分かる小さめボタンなので1行にまとめる
  // （別々の行にすると見出しもないのに縦に2段になる）
  const extraEntries = [
    ...(Array.isArray(item.relatedLinks) ? item.relatedLinks : []),
    ...(Array.isArray(item.additionalLinks) ? item.additionalLinks : [])
  ].filter((link) => link && (isHttps(link.url) ||
    (typeof link.text === "string" && link.text.trim())));
  const extraLinks = extraEntries.filter((link) => isHttps(link.url));
  if (extraLinks.length > 0) {
    const p = el("p", "extra-links");
    for (const link of extraLinks) {
      p.appendChild(smallLinkButton(link.label || "関連リンク", link.url));
    }
    details.appendChild(p);
  }
  for (const link of extraEntries) {
    if (!link.url && link.text) {
      details.appendChild(el("p", "custom-entry",
        (link.label ? link.label + "：" : "") + link.text));
    }
  }
  if (item.ovss && item.ovss.note) details.appendChild(el("p", null, "お得指数: " + item.ovss.note));
  // タグは特典→条件→注意の流れを切らないよう詳細の末尾に置く。
  // 対象者・エントリー・クーポン・抽選・先着は属性タイルで出ているため
  // 詳細では繰り返さず、タグだけ出す。タグはボタンにして
  // 詳細検索のタグ絞り込みと連動させる（押すとそのタグで絞り込む）
  const detailTags = itemTags(item);
  if (detailTags.length > 0) {
    const tags = el("p", "tags");
    for (const tag of detailTags) {
      const btn = el("button", "tag" + (selectedTags.has(tag) ? " selected" : ""), tag);
      btn.type = "button";
      btn.setAttribute("aria-pressed", selectedTags.has(tag) ? "true" : "false");
      btn.title = "タグ「" + tag + "」で絞り込む";
      btn.addEventListener("click", () => {
        // モーダル表示中は先に閉じて中身をカードへ戻してから再描画する
        closeDetailModal(true);
        if (selectedTags.has(tag)) selectedTags.delete(tag);
        else selectedTags.add(tag);
        const search = document.querySelector(".detail-search");
        if (search) search.open = true;
        buildTagChips();
        render();
      });
      tags.appendChild(btn);
    }
    details.appendChild(tags);
  }
  if (item.updatedAt) {
    // 最終確認日は詳細末尾に出す。7日以上経っていれば経過日数も
    // 併記するが、赤字にはしない（再チェックの仕組みがないため、
    // 警告表示にしても解消できない。2026-12-30 23:38ユーザー決定。
    // 初期表示で示す相談もこれで終了）
    const updatedDate = String(item.updatedAt).slice(0, 10);
    const ageDays = -calendarDaysUntil(parseDate(updatedDate), today);
    details.appendChild(el("p", "detail-updated",
      "最終確認：" + fmtDate(updatedDate) + (ageDays >= 7 ? "（" + ageDays + "日前）" : "")));
  }
  // 詳細が長い案件（楽天市場等は本文約400字）では、閉じるために
  // 上の「詳細」まで戻る必要があるため末尾にも閉じる操作を置く
  const closeBtn = el("button", "details-close", "詳細を閉じる");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => {
    if (detailModal && detailModal.open) {
      closeDetailModal();
      return;
    }
    details.open = false;
    if (summaryEl.getBoundingClientRect().top < 0) {
      summaryEl.scrollIntoView({ block: "center" });
    }
  });
  details.appendChild(closeBtn);
  card.appendChild(details);

  // 管理者コメントは詳細欄の下、キャンペーンページリンクの上
  const adminComment = renderAdminComment(item);
  if (adminComment) card.appendChild(adminComment);

  const links = el("p", "card-links");
  if (!isHttps(item.officialUrl) && !isHttps(item.affiliateUrl)) {
    // 案件としてのURLが無い束ね案件（各特典が自分のURLを持つ）は
    // キャンペーンページボタンの代わりに案内文を出す。押すと詳細が開く
    const note = el("button", "no-official-url", "詳細から各特典のURLを参照");
    note.type = "button";
    note.addEventListener("click", () => {
      if (!details.open && detailModalWanted() &&
          openDetailModal(item, details, summaryEl)) {
        (benefitAnchor || summaryEl).scrollIntoView({ block: "start" });
        return;
      }
      details.open = true;
      // 案内文の目的は各特典のURLなので、コメント・期間を挟まず
      // 特典一覧の見出しへ直接送る（スマホ幅では一覧が画面外になる）
      (benefitAnchor || summaryEl).scrollIntoView({ block: "start" });
    });
    links.appendChild(note);
  }
  if (isHttps(item.officialUrl) || isHttps(item.affiliateUrl)) {
    // 終了・中止案件はボタンの赤を落とす（バッジとカードの薄表示だけでは
    // 赤ボタンが現行案件と同じ強さで残り、誤って進みやすい）
    const a = el("a", "cta-button" +
      (status === "ended" || item.statusOverride ? " cta-ended" : ""));
    const host0 = (() => { try { return new URL(item.officialUrl || item.affiliateUrl).hostname; } catch (e) { return ""; } })();
    const brand = host0.endsWith("amazon.co.jp") ? ["brand-amazon", "a"]
      : host0.endsWith("rakuten.co.jp") ? ["brand-rakuten", "R"]
      : host0.endsWith("shopping.yahoo.co.jp") ? ["brand-yahoo", "Y!"] : null;
    if (brand) {
      const icon = el("span", "brand-icon " + brand[0]);
      icon.setAttribute("aria-hidden", "true");
      if (brand[0] === "brand-amazon") {
        icon.innerHTML = '<svg viewBox="0 0 26 26" width="26" height="26" aria-hidden="true">'
          + '<text x="13" y="16" text-anchor="middle" font-size="15" font-weight="700" fill="#fff" font-family="Arial, sans-serif">a</text>'
          + '<path d="M5 19.5 Q13 23.5 20.5 19" fill="none" stroke="#ff9900" stroke-width="2" stroke-linecap="round"/>'
          + '<path d="M18.6 17.6 L21 18.8 L19.7 21" fill="none" stroke="#ff9900" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
          + '</svg>';
      } else if (brand[0] === "brand-rakuten") {
        icon.innerHTML = '<svg viewBox="0 0 26 26" width="26" height="26" aria-hidden="true">'
          + '<text x="13" y="17" text-anchor="middle" font-size="16" font-weight="800" fill="#bf0000" font-family="Arial, sans-serif">R</text>'
          + '<path d="M3.5 20.2 L22.5 20.2 L6 23.2 Z" fill="#bf0000"/>'
          + '</svg>';
      } else {
        icon.textContent = brand[1];
      }
      a.appendChild(icon);
    }
    // 括弧内の出典名はサービス名とずれるため出さない（相談12、
    // 2026-12-30ユーザー決定。serviceName欄も追加しない）
    a.appendChild(document.createTextNode("キャンペーンページ"));
    a.setAttribute("aria-label",
      item.title + "のキャンペーンページ（別タブで開く）");
    a.href = isHttps(item.affiliateUrl) ? item.affiliateUrl : item.officialUrl;
    a.target = "_blank";
    a.rel = "noopener sponsored";
    links.appendChild(a);
  }
  if (isHttps(item.blogUrl)) {
    // 解説ブログ記事は赤ボタンと同格にせず輪郭ボタンにする（現行16件は未設定だが、
    // 素のリンクだとボタン列の中で埋もれて押せる場所に見えない）
    const a = el("a", "cta-button cta-secondary", "解説ブログ記事");
    a.setAttribute("aria-label", "解説ブログ記事（別タブで開く）");
    a.href = item.blogUrl;
    a.target = "_blank";
    a.rel = "noopener";
    links.appendChild(a);
  }
  // Amazon / 楽天 / Yahoo!ショッピング関連案件にはトップページへのリンクも載せる
  const host = (() => { try { return new URL(item.officialUrl || item.affiliateUrl || "").hostname; } catch (e) { return ""; } })();
  const topKey = host.endsWith("amazon.co.jp") ? "amazon"
    : host.endsWith("rakuten.co.jp") ? "rakuten"
    : host.endsWith("shopping.yahoo.co.jp") ? "yahooShopping" : null;
  const top = topKey && config.topLinks ? config.topLinks[topKey] : null;
  if (top && isHttps(top.url)) {
    // トップページは本命（キャンペーンページ）と同格にせず輪郭ボタンに
    // 格下げする（相談10、2026-12-30ユーザー決定）
    const a = el("a", "cta-button cta-secondary");
    const brand2 = topKey === "amazon" ? ["brand-amazon", "a"]
      : topKey === "rakuten" ? ["brand-rakuten", "R"] : ["brand-yahoo", "Y!"];
    const icon2 = el("span", "brand-icon " + brand2[0]);
    icon2.setAttribute("aria-hidden", "true");
    if (brand2[0] === "brand-amazon") {
      icon2.innerHTML = '<svg viewBox="0 0 26 26" width="26" height="26" aria-hidden="true">'
        + '<text x="13" y="16" text-anchor="middle" font-size="15" font-weight="700" fill="#fff" font-family="Arial, sans-serif">a</text>'
        + '<path d="M5 19.5 Q13 23.5 20.5 19" fill="none" stroke="#ff9900" stroke-width="2" stroke-linecap="round"/>'
        + '<path d="M18.6 17.6 L21 18.8 L19.7 21" fill="none" stroke="#ff9900" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
        + '</svg>';
    } else if (brand2[0] === "brand-rakuten") {
      icon2.innerHTML = '<svg viewBox="0 0 26 26" width="26" height="26" aria-hidden="true">'
        + '<text x="13" y="17" text-anchor="middle" font-size="16" font-weight="800" fill="#bf0000" font-family="Arial, sans-serif">R</text>'
        + '<path d="M3.5 20.2 L22.5 20.2 L6 23.2 Z" fill="#bf0000"/>'
        + '</svg>';
    } else {
      icon2.textContent = brand2[1];
    }
    a.appendChild(icon2);
    a.appendChild(document.createTextNode(top.label || "トップページ"));
    a.setAttribute("aria-label", (top.label || "トップページ") + "（別タブで開く）");
    a.href = top.url;
    a.target = "_blank";
    a.rel = "noopener sponsored";
    links.appendChild(a);
  }
  if (links.childNodes.length > 0) card.appendChild(links);

  // シェア: Web Share API（対応端末）＋ X / LINE / リンクコピー
  const shareRow = el("p", "share-row");
  const pageUrl = location.origin + location.pathname + "#" + item.id;
  // シェア文だけが切り取られて流れるため、開始前・終了扱いの状態を
  // 文頭に付ける（付けないと終了済み案件が参加できるように見える）
  const sharePrefix = item.statusOverride === "cancelled" ? "【中止】"
    : item.statusOverride === "ended-early" ? "【早期終了】"
    : status === "ended" ? "【終了】"
    : status === "upcoming" && item.startAt ? "【" + fmtMonthDay(item.startAt) + "開始】"
    : "";
  // headlineとタイトルは改行で分ける（2026-12-31ユーザー指示）。
  // headlineが無い案件はタイトルのみ
  const shareText = sharePrefix + (item.headline ? item.headline + "\n" : "") + item.title;
  const ICONS = {
    x: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M18.9 2H22l-6.8 7.8L23.2 22h-6.3l-4.9-6.4L6.4 22H3.3l7.3-8.3L2.8 2h6.4l4.4 5.9L18.9 2zm-1.1 18h1.7L7.1 3.9H5.3L17.8 20z"/></svg>',
    line: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M12 2C6.5 2 2 5.7 2 10.2c0 4 3.5 7.4 8.2 8.1.3.1.8.2.9.5.1.3.1.7 0 1l-.1 1c0 .3-.2 1 .9.6 1.1-.5 5.9-3.5 8-6 .8-.9 1.1-1.9 1.1-3.2C21 5.7 16.5 2 12 2z"/></svg>',
    link: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M10 14a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 10a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>',
    share: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 13v7a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-7"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 12.5 5 5L20 6.5"/></svg>'
  };
  const mkShare = (icon, label, href) => {
    const a = el("a", "share-btn");
    a.innerHTML = ICONS[icon] + '<span class="share-tip">' + label + "</span>";
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    a.setAttribute("aria-label", label);
    return a;
  };
  shareRow.appendChild(mkShare("x", "Xでシェア",
    "https://twitter.com/intent/tweet?text=" + encodeURIComponent(shareText) +
    "&url=" + encodeURIComponent(pageUrl)));
  // LINEはURLだけ渡す方式（lineit/share）だと文面が載らないため、
  // 文面＋改行＋URLをtextで渡す方式にする（改行は%0Aで保持される）
  shareRow.appendChild(mkShare("line", "LINEでシェア",
    "https://line.me/R/share?text=" + encodeURIComponent(shareText + "\n" + pageUrl)));
  const copyBtn = el("button", "share-btn");
  copyBtn.type = "button";
  copyBtn.innerHTML = ICONS.link + '<span class="share-tip">文面をコピー</span>';
  copyBtn.setAttribute("aria-label", "文面をコピー");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(shareText + "\n" + pageUrl);
      copyBtn.innerHTML = ICONS.check + '<span class="share-tip">コピーしました</span>';
    } catch (e) {
      copyBtn.innerHTML = ICONS.link + '<span class="share-tip">コピーできませんでした</span>';
    }
    setTimeout(() => {
      copyBtn.innerHTML = ICONS.link + '<span class="share-tip">文面をコピー</span>';
    }, 2000);
  });
  shareRow.appendChild(copyBtn);
  if (navigator.share) {
    const nativeBtn = el("button", "share-btn");
    nativeBtn.type = "button";
    nativeBtn.innerHTML = ICONS.share + '<span class="share-tip">その他でシェア</span>';
    nativeBtn.setAttribute("aria-label", "その他でシェア");
    nativeBtn.addEventListener("click", () => {
      // titleを渡すと受け側アプリがタイトルを前置して重複しうるため渡さない
      navigator.share({ text: shareText, url: pageUrl }).catch(() => {});
    });
    shareRow.appendChild(nativeBtn);
  }
  for (const btn of shareRow.querySelectorAll(".share-btn")) {
    attachTipClamp(btn, ".share-tip");
  }
  card.appendChild(shareRow);
  return card;
}

// シェアリンク（#案件ID）で来た人は、そのカードの詳細を開いた状態で
// 見せ、対象カードが分かるようにする。閉じたままだと16件の中から
// 該当カードを探すところから始まる
function openAnchoredCard() {
  const id = decodeURIComponent(location.hash.slice(1));
  if (!id) return;
  const card = document.getElementById(id);
  if (!card || !card.classList.contains("card")) return;
  const details = card.querySelector("details");
  if (details) details.open = true;
  card.scrollIntoView({ block: "start" });
}

function currentFilters() {
  return {
    query: document.getElementById("search").value.trim().toLowerCase(),
    category: selectedCategory,
    sort: document.getElementById("sort").value,
    showEnded: document.getElementById("show-ended").checked,
    audience: document.getElementById("filter-audience").value,
    entry: document.getElementById("filter-entry").value,
    coupon: document.getElementById("filter-coupon").value,
    rate: document.getElementById("filter-rate").value,
    cap: document.getElementById("filter-cap").value,
    effort: document.getElementById("filter-effort").value,
    deadline: document.getElementById("filter-deadline").value
  };
}

function sortItems(items, sort) {
  const byDate = (key, fallback) => (a, b) => {
    const da = parseDate(a[key]) || fallback;
    const db = parseDate(b[key]) || fallback;
    return da - db;
  };
  const far = new Date("2999-01-01T00:00:00+09:00");
  if (sort === "deadline") items.sort(byDate("endAt", far));
  else if (sort === "start") items.sort(byDate("startAt", far));
  else if (sort === "newest") items.sort((a, b) => new Date(b.firstReportedAt) - new Date(a.firstReportedAt));
  else if (sort === "ovss") items.sort((a, b) => ((b.ovss && b.ovss.score) || -Infinity) - ((a.ovss && a.ovss.score) || -Infinity));
  return items;
}

function matchesFilters(item, filters, today) {
  if (!filters.showEnded && isEndedLike(item, today)) return false;
  if (filters.category && item.category !== filters.category) {
    return false;
  }
  for (const tag of selectedTags) {
    if (!itemTags(item).includes(tag)) return false;
  }
  if (filters.audience && item.audience !== filters.audience) return false;
  if (filters.entry === "エントリー必須" && !item.entryRequired) return false;
  if (filters.entry === "エントリー不要" && item.entryRequired) return false;
  // クーポン取得は couponRequired で判定する
  // （エントリー要否とは独立で、両方で絞り込める）
  if (filters.coupon === "required" && !item.couponRequired) return false;
  if (filters.coupon === "not-required" && item.couponRequired) return false;
  if (filters.rate && !(item.ratePercent != null && item.ratePercent >= Number(filters.rate))) return false;
  if (filters.cap && !(item.maxBenefitYen != null && item.maxBenefitYen >= Number(filters.cap))) return false;
  if (filters.effort && !(item.effortMinutes != null && item.effortMinutes <= Number(filters.effort))) return false;
  if (filters.deadline) {
    if (isEndedLike(item, today)) return false;
    const days = calendarDaysUntil(parseDate(item.endAt), today);
    if (days == null || days < 0 || days > Number(filters.deadline)) return false;
  }
  if (selectedTypes.size > 0 &&
      !TYPES.some((type) => selectedTypes.has(type.id) && type.test(item))) return false;
  if (filters.query) {
    const haystack = [
      item.title, item.category, item.summary, item.benefit, item.sourceName,
      item.headline, item.comment, item.audienceNote, item.payoutTiming, item.pointExpiry,
      item.adminComment && typeof item.adminComment.text === "string"
        ? item.adminComment.text : "",
      item.referralCode || "",
      Array.isArray(item.benefits)
        ? item.benefits.map((entry) =>
            [entry.label, entry.benefit, entry.referralCode,
             entry.audienceNote, entry.payoutTiming, entry.pointExpiry,
             entry.pointType, entry.note].join(" ")).join(" ") : "",
      itemTags(item).join(" "),
      item.audience || "",
      Array.isArray(item.certainties) ? item.certainties.join(" ") : ""
    ].join(" ").toLowerCase();
    if (!haystack.includes(filters.query)) return false;
  }
  return true;
}

function render() {
  const filters = currentFilters();
  const today = new Date();
  // カテゴリタイルの件数は検索・絞り込み状態に応じた表示件数に
  // 合わせる（2026-12-30 23:37ユーザー決定）。初期表示は終了扱いを
  // 除いた件数、「終了済みも表示」ON時は終了扱い込み、詳細検索・
  // タイプ等の絞り込み中はその状態で表示される件数にする
  updateCategoryCounts(filters, today);
  const container = document.getElementById("sections");
  container.textContent = "";
  let shown = 0;

  const items = sortItems(
    allItems.filter((item) => isDisplayedOnThisPage(item) &&
      matchesFilters(item, filters, today)),
    filters.sort
  );
  if (items.length > 0) {
    const grid = el("div", "card-grid");
    for (const item of items) {
      grid.appendChild(renderCard(item, today));
      shown += 1;
    }
    container.appendChild(grid);
  }
  document.getElementById("status").textContent =
    shown === 0 ? "条件に合うキャンペーンはありません。" : shown + "件を表示中";
}

function buildChips(containerId, entries, selected) {
  const container = document.getElementById(containerId);
  container.textContent = "";
  for (const entry of entries) {
    const chip = el("button", "chip", entry.label);
    chip.type = "button";
    chip.setAttribute("aria-pressed", selected.has(entry.id) ? "true" : "false");
    if (selected.has(entry.id)) chip.classList.add("selected");
    chip.addEventListener("click", () => {
      if (selected.has(entry.id)) selected.delete(entry.id);
      else selected.add(entry.id);
      chip.classList.toggle("selected", selected.has(entry.id));
      chip.setAttribute("aria-pressed", selected.has(entry.id) ? "true" : "false");
      render();
    });
    container.appendChild(chip);
  }
}

let selectedCategory = "";
const categoryTiles = new Map();

// カテゴリタイルの件数は、そのタイルを選んだときに現在の検索・
// 絞り込み状態（カテゴリ選択自体は除く）で表示される件数にする
// （2026-12-30 23:37ユーザー決定）。終了扱いの表示有無・詳細検索・
// タイプ・タグ・文字列検索のすべてに追随する
function updateCategoryCounts(filters, today) {
  for (const [id, tile] of categoryTiles) {
    const count = allItems.filter((item) => isDisplayedOnThisPage(item) &&
      matchesFilters(item, { ...filters, category: id }, today)).length;
    tile.countEl.textContent = String(count);
    tile.chip.classList.toggle("chip-zero", count === 0);
    tile.chip.disabled = count === 0 && selectedCategory !== id;
  }
}

function buildControls() {
  const container = document.getElementById("category-chips");
  const entries = [{ id: "", label: "すべて" }]
    .concat(CATEGORIES.map((cat) => ({ id: cat, label: cat })));
  for (const entry of entries) {
    const chip = el("button", "category-tile");
    const emoji = entry.id === "" ? "📋" : (CATEGORY_EMOJI[entry.id] || "📌");
    const iconCol = el("span", "category-tile-icon");
    iconCol.appendChild(el("span", "category-tile-emoji", emoji));
    const countEl = el("span", "category-tile-count", "0");
    iconCol.appendChild(countEl);
    chip.appendChild(iconCol);
    chip.appendChild(el("span", "category-tile-label", entry.label));
    chip.type = "button";
    categoryTiles.set(entry.id, { chip, countEl });
    chip.setAttribute("aria-pressed", selectedCategory === entry.id ? "true" : "false");
    if (selectedCategory === entry.id) chip.classList.add("selected");
    chip.addEventListener("click", () => {
      selectedCategory = entry.id;
      for (const c of container.children) {
        c.classList.remove("selected");
        c.setAttribute("aria-pressed", "false");
      }
      chip.classList.add("selected");
      chip.setAttribute("aria-pressed", "true");
      render();
    });
    container.appendChild(chip);
  }

  buildChips("type-chips", TYPES, selectedTypes);
  buildTagChips();
}

// 詳細検索のタグ絞り込み。複数選んだ場合はすべてに当てはまる
// 案件だけ残す（AND）。詳細下部のタグボタンと同じ selectedTags を使う
function buildTagChips() {
  buildChips("tag-chips",
    TAGS.map((tag) => ({ id: tag, label: tag })), selectedTags);
}

// ツールチップ／ポップアップが画面左右からはみ出さないよう寄せる
// （2027-01-01ユーザー指摘: スマホで「選ぶ基準の目安」の
// ポップオーバーが左端で切れていた）。表示した直後に実測し、
// 画面端から8px以内に収まる分だけ横へずらす。PCで収まっている
// 場合はずらさないので見た目は変わらない
function popoverShiftX(left, right, viewportWidth, margin) {
  const m = margin == null ? 8 : margin;
  if (left < m) return m - left;
  if (right > viewportWidth - m) return (viewportWidth - m) - right;
  return 0;
}
function clampPopoverX(element, baseTransform) {
  if (!element) return;
  element.style.transform = baseTransform || "";
  const rect = element.getBoundingClientRect();
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const shift = popoverShiftX(rect.left, rect.right, viewportWidth, 8);
  if (shift) {
    element.style.transform =
      (baseTransform ? baseTransform + " " : "") + "translateX(" + shift + "px)";
  }
}
// 属性タイル・シェアボタンのラベル（中央寄せ表示）用
function attachTipClamp(button, tipSelector) {
  const clamp = () => clampPopoverX(button.querySelector(tipSelector), "translateX(-50%)");
  button.addEventListener("mouseenter", clamp);
  button.addEventListener("focus", clamp);
}

function setupCriteriaPopover() {
  const button = document.getElementById("criteria-button");
  const popover = document.getElementById("criteria-popover");
  if (!button || !popover) return;
  const setOpen = (open) => {
    popover.hidden = !open;
    button.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) clampPopoverX(popover, "");
  };
  window.addEventListener("resize", () => {
    if (!popover.hidden) clampPopoverX(popover, "");
  });
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    setOpen(popover.hidden);
  });
  button.addEventListener("mouseenter", () => setOpen(true));
  button.addEventListener("focus", () => setOpen(true));
  popover.addEventListener("mouseenter", () => setOpen(true));
  document.addEventListener("click", (event) => {
    if (!popover.hidden && !popover.contains(event.target) && event.target !== button) {
      setOpen(false);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setOpen(false);
  });
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(url + ": HTTP " + res.status);
  return res.json();
}

// v2データ読み込み（設計書5.2節）。config.dataUrl はデータ置き場の
// 指定として解釈する: 旧指定 data/campaigns.json でも、そのフォルダの
// v2ファイルを読むため、サーバ側 config.json の変更なしで切替できる。
// benefits.json / meta.json が読めなくても案件だけは出す
// （pull途中の混在や一部欠落で真っ白にしない）
// コンボは2種類（2026-12-31ユーザー決定）: 特典詳細コンボは案件側
// isBenefitDetailCombo フラグ＋referencedBenefitIds.includeInTotal で
// 表し表示は案件側で完結する。構造は非コンボ=1:1（特典詳細1件）、
// コンボ=1:N（2件以上）で、複数特典の案件は全部コンボ。合計訴求が
// デフォルトだが、同一人物で合計できない場合は合計表現を外してよい。
// 複数案件を組み合わせるポイ活案件コンボは将来拡張で、現時点では
// 定義のみ（実装ファイルは置かない）
function dataBaseDir(dataUrl) {
  const url = String(dataUrl || "data/points-offers.json");
  if (url.endsWith("/")) return url;
  const slash = url.lastIndexOf("/");
  return slash >= 0 ? url.slice(0, slash + 1) : "";
}

async function fetchJsonOrNull(url) {
  try {
    return await fetchJson(url);
  } catch (e) {
    return null;
  }
}

// 特典詳細の現在有効な版を解決する（設計書6.4節）。参照がレコードid
// 直接ならそのレコード、lineageIdならhead（子を持たないレコード）の
// うち施行済みで記録が最も新しいもの。施行前しかない場合は最も
// 新しいheadを使う（開始前案件の特典詳細も表示するため）
function resolveBenefitRecords(benefits, deletedIds) {
  const byId = new Map();
  const byLineage = new Map();
  const hasChild = new Set();
  for (const record of benefits) {
    if (!record || !record.id) continue;
    byId.set(record.id, record);
    if (!byLineage.has(record.lineageId)) byLineage.set(record.lineageId, []);
    byLineage.get(record.lineageId).push(record);
    for (const parent of record.parents || []) hasChild.add(parent);
  }
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const currentByLineage = new Map();
  for (const [lineageId, records] of byLineage) {
    const heads = records.filter((r) => !hasChild.has(r.id) &&
      !deletedIds.has(r.id) && !deletedIds.has(lineageId));
    if (heads.length === 0) continue;
    const effective = heads.filter((r) => !r.effectiveFrom || r.effectiveFrom <= today);
    const pool = effective.length > 0 ? effective : heads;
    pool.sort((a, b) => String(b.recordedAt || "").localeCompare(String(a.recordedAt || "")));
    currentByLineage.set(lineageId, pool[0]);
  }
  return (refId) => {
    if (deletedIds.has(refId)) return null;
    return byId.get(refId) || currentByLineage.get(refId) || null;
  };
}

async function loadV2Data(dataUrl) {
  const base = dataBaseDir(dataUrl);
  const [points, benefitsDoc, meta] = await Promise.all([
    fetchJson(base + "points-offers.json"),
    fetchJsonOrNull(base + "benefits.json"),
    fetchJsonOrNull(base + "meta.json")
  ]);
  const items = Array.isArray(points.items) ? points.items : [];
  const deletedIds = new Set(
    (meta && Array.isArray(meta.deletedBenefitIds)) ? meta.deletedBenefitIds : []);
  const resolve = resolveBenefitRecords(
    (benefitsDoc && Array.isArray(benefitsDoc.benefits)) ? benefitsDoc.benefits : [],
    deletedIds);
  for (const item of items) {
    const refs = Array.isArray(item.referencedBenefitIds)
      ? item.referencedBenefitIds : [];
    const records = [];
    for (const ref of refs) {
      const refId = ref && typeof ref === "object" ? ref.id : ref;
      const record = resolve(refId);
      if (record) {
        records.push({
          ...record,
          includeInTotal: !(ref && typeof ref === "object") ||
            ref.includeInTotal !== false
        });
      }
    }
    // 特典詳細が引けない案件は benefits を付けず、案件側の benefit
    // 文章で表示する（フォールバック）
    if (records.length > 0) item.benefits = records;
  }
  // カテゴリ改名・統合（2026-12-31）: 旧名のデータが混ざっても
  // 新名で扱う（ギフトカード等→ギフトカード、各種サービス→その他、
  // ふるさと納税→EC、ポイント交換→その他）
  for (const item of items) {
    if (item.category === "ギフトカード等") item.category = "ギフトカード";
    if (item.category === "各種サービス") item.category = "その他";
    if (item.category === "ふるさと納税") item.category = "EC";
    if (item.category === "ポイント交換") item.category = "その他";
  }
  const generatedValues = [points, benefitsDoc, meta]
    .filter((doc) => doc && doc.generatedAt)
    .map((doc) => doc.generatedAt);
  return {
    items,
    generatedAt: (meta && meta.generatedAt) || points.generatedAt,
    linkswitchVcPid: (meta && meta.linkswitchVcPid) || points.linkswitchVcPid,
    versionMismatch: new Set(generatedValues).size > 1
  };
}

async function init() {
  try {
    config = { ...DEFAULT_CONFIG, ...(await fetchJson("config.json")) };
  } catch (e) {
    /* config が読めなくても既定値で表示する */
  }
  /* config.json の GTM / AdSense は NYAN 等の他コンテンツと同じ入れ子形式のみ:
     {"gtm":{"enabled":true,"container_id":"GTM-..."},
      "adsense":{"enabled":true,"client_id":"ca-pub-..."}}
     adsense.enabled=true は自動広告ONとして扱う。 */
  const gtm = (config.gtm && typeof config.gtm === "object") ? config.gtm : {};
  const adsense = (config.adsense && typeof config.adsense === "object") ? config.adsense : {};
  injectGtm(gtm.enabled ? gtm.container_id : "");
  injectAdsense(adsense.enabled ? adsense.client_id : "", !!adsense.enabled);
  injectMoneytizer(config.moneytizer);

  // ページ固有のタイトル・説明は config.json（両ページ共通の実値を
  // 置く想定）より PAGE_OPTIONS を優先する
  if (PAGE_OPTIONS.siteTitle) config.siteTitle = PAGE_OPTIONS.siteTitle;
  if (PAGE_OPTIONS.siteDescription != null) {
    config.siteDescription = PAGE_OPTIONS.siteDescription;
  }
  document.title = config.siteTitle + "｜朝から昼寝";
  document.getElementById("site-title").textContent = config.siteTitle;
  document.getElementById("site-description").textContent = config.siteDescription || "";
  document.getElementById("disclaimer").textContent = config.disclaimer || "";
  const blogLink = document.getElementById("blog-link");
  blogLink.href = config.blogUrl;
  document.getElementById("blog-link-footer").href = config.blogUrl;
  document.getElementById("x-link").href = config.xUrl;
  const regularLink = document.getElementById("regular-offers-link");
  if (regularLink) {
    if (isHttps(config.regularOffersUrl)) regularLink.href = config.regularOffersUrl;
    else regularLink.hidden = true;
  }
  const pastLink = document.getElementById("past-offers-link");
  if (pastLink) {
    if (isHttps(config.pastOffersUrl)) pastLink.href = config.pastOffersUrl;
    else pastLink.hidden = true;
  }
  setupCriteriaPopover();

  try {
    const data = await loadV2Data(config.dataUrl);
    allItems = data.items;
    document.getElementById("generated-at").textContent = fmtGeneratedAt(data.generatedAt);
    document.title = titleWithUpdateDate(
      latestAddedAt(data.items) || data.generatedAt,
      config.siteTitle + "｜朝から昼寝");
    const generated = new Date(data.generatedAt);
    const staleHours = Number(config.staleWarningHours) || 36;
    if (data.versionMismatch ||
        (!Number.isNaN(generated.getTime()) && Date.now() - generated.getTime() > staleHours * 3600000)) {
      document.getElementById("stale-warning").hidden = false;
    }
    buildControls();
    render();
    openAnchoredCard();
    injectLinkSwitch(data.linkswitchVcPid);
  } catch (e) {
    document.getElementById("status").textContent =
      "データを読み込めませんでした。時間をおいて再読み込みしてください。";
    document.getElementById("generated-at").textContent = "取得失敗";
  }

  for (const id of ["search", "sort", "show-ended", "filter-audience", "filter-entry", "filter-coupon", "filter-rate", "filter-cap", "filter-effort", "filter-deadline"]) {
    document.getElementById(id).addEventListener("input", render);
    document.getElementById(id).addEventListener("change", render);
  }
}

document.addEventListener("DOMContentLoaded", init);
window.addEventListener("hashchange", openAnchoredCard);
