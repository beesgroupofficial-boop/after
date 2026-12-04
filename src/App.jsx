import React, { useState, useEffect, useMemo, useRef } from "react";

// ───────── Firebase（index.html のCDN compat で初期化済み） ─────────
const db = window._db;
// MASHレジと同じFirebaseを使う。レジのアフター会計(after_casts)は自動でここの集計に出る
// after_casts = MASHレジが書く分(レジに出る)。after_records = このアプリで入力した分(レジには出さない。BEROなど)
const COL = { records: "after_casts", mine: "after_records", config: "app_config", sales: "sales" };
// このアプリ専用の設定(キャスト・バック率・店舗)。MASHレジが使う app_config/main とは別の文書
const CONFIG_DOC = "after";
const MASH_STORE = "BAR MASH"; // MASHレジのアフターと同じ店舗名。この店舗で入力した分はレジ(after_casts)にも出る

async function fsSet(col, id, data) { await db.collection(col).doc(String(id)).set(data); }
async function fsMerge(col, id, data) { await db.collection(col).doc(String(id)).set(data, { merge: true }); }
async function fsDel(col, id) { await db.collection(col).doc(String(id)).delete(); }

// ───────── ヘルパー ─────────
// 営業日：朝9時までは前日扱い（MASHのPOSと同じ日付になる）
function businessDate() {
  const d = new Date(Date.now() - 9 * 60 * 60 * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function yen(n) { return "¥" + Math.round(n || 0).toLocaleString("ja-JP"); }
function periodKeyOf(date) { return parseInt(date.slice(8, 10), 10) <= 15 ? "p1" : "p2"; }
function rateOf(backRates, cast, date) { return backRates?.[cast]?.[periodKeyOf(date)] ?? 0.1; }
// バックは税抜き（総額÷1.1 切り捨て）× バック率
function calcBack(amount, rate) {
  const taxExcluded = Math.floor((Number(amount) || 0) / 1.1);
  return { taxExcluded, backAmount: Math.round(taxExcluded * rate) };
}
function periodRange(month, period) {
  const y = parseInt(month.slice(0, 4), 10);
  const m = parseInt(month.slice(5, 7), 10);
  if (period === "p1") return [`${month}-01`, `${month}-15`];
  const last = new Date(y, m, 0).getDate();
  if (period === "all") return [`${month}-01`, `${month}-${String(last).padStart(2, "0")}`];
  return [`${month}-16`, `${month}-${String(last).padStart(2, "0")}`];
}
function shortDate(d) {
  const w = ["日", "月", "火", "水", "木", "金", "土"][new Date(d + "T12:00:00").getDay()];
  return `${parseInt(d.slice(5, 7), 10)}/${parseInt(d.slice(8, 10), 10)}(${w})`;
}

// 複数キャスト対応：バック率は一番高いキャストに合わせ、バック総額をキャスト人数で折半（1円未満切り捨て）
function computeAfter(amount, castRates) {
  const casts = Object.keys(castRates);
  const backRate = casts.length ? Math.max(...casts.map(c => castRates[c])) : 0;
  const { taxExcluded, backAmount } = calcBack(amount, backRate);
  const share = casts.length ? Math.floor(backAmount / casts.length) : 0;
  return { taxExcluded, backRate, backAmount, share };
}
// 旧形式（cast 1人）の明細も同じ形で扱う
function castsOf(r) { return Array.isArray(r.casts) && r.casts.length ? r.casts : [r.cast]; }
function shareOf(r) { return r.share ?? r.backAmount ?? 0; }
function castRatesOf(r) {
  if (r.castRates) return r.castRates;
  const m = {}; castsOf(r).forEach(c => { m[c] = r.backRate ?? 0.1; }); return m;
}
function toggleIn(list, v) { return list.includes(v) ? list.filter(x => x !== v) : [...list, v]; }

// ───────── MASHレジと共通のデータ形式 ─────────
// MASHは「キャスト1人につき1件(after_casts)」で保存する。折半の伝票は saleId で束ねて、1件の明細として扱う
function normalizeRecords(docs) {
  const groups = {};
  docs.forEach(d => {
    const key = String(d.saleId || d.id);
    (groups[key] = groups[key] || []).push(d);
  });
  return Object.keys(groups).map(key => {
    const g = groups[key].slice().sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    const f = g[0];
    const casts = [], shares = {}, docIds = {}, docCols = {}, castRates = {};
    g.forEach(d => {
      const c = d.cast || (Array.isArray(d.casts) && d.casts[0]) || "不明";
      if (casts.includes(c)) return; // 同じキャストが重複していたら1件目だけ数える
      casts.push(c);
      shares[c] = Number(d.backAmount) || 0;
      docIds[c] = d.id;
      docCols[c] = d._col || COL.records;
      castRates[c] = d.backRate ?? 0.1;
    });
    const amount = Number(f.amount) || 0;
    return {
      id: key, saleId: key, date: f.date, store: f.store || "", casts, cast: casts.join("・"), castRates, shares, docIds, docCols, col: f._col || COL.records,
      backRate: f.backRate ?? 0.1, amount, taxExcluded: Math.floor(amount / 1.1),
      backAmount: casts.reduce((a, c) => a + shares[c], 0),
      customerName: f.customerName || "", memo: f.memo || "", seat: f.seat || "", createdAt: f.createdAt || "",
    };
  }).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}
function shareFor(r, cast) { return r.shares && r.shares[cast] != null ? r.shares[cast] : shareOf(r); }

// 明細を保存する：キャスト1人につき1件(MASHと同じ)。外したキャストの件は削除、他の項目(席など)は残す
async function writeGroup(rec, casts, castRates, fields) {
  const calc = computeAfter(fields.amount, castRates);
  const ids = rec.docIds || {};
  // 新規はこのアプリ専用の保管場所へ。MASHレジ由来の明細を直すときは元の場所へ書く
  const colOf = c => (rec.docCols && rec.docCols[c]) || rec.col || COL.mine;
  const now = new Date().toISOString();
  for (const c of Object.keys(ids)) { if (!casts.includes(c)) await fsDel(colOf(c), ids[c]); }
  for (const c of casts) {
    const id = ids[c] || (Date.now() + "_a_" + c);
    const data = {
      id, saleId: rec.saleId, date: fields.date, store: fields.store || "", cast: c, casts,
      amount: Number(fields.amount), taxExcluded: calc.taxExcluded, backAmount: calc.share, backRate: calc.backRate,
      castCount: casts.length, customerName: fields.customerName || "", memo: fields.memo || "",
    };
    if (!ids[c]) { data.createdAt = rec.createdAt || now; data.seat = rec.seat || ""; data.source = "after-app"; }
    else data.updatedAt = now;
    await fsMerge(colOf(c), id, data);
  }
}
// 二重入力の確認: 同じ日・同じ金額で、同じキャストを含む登録がすでにあるか(MASHレジ由来・このアプリ入力の両方を見る)
function sameEntry(d, amount, casts) {
  const c = d.cast || (Array.isArray(d.casts) && d.casts[0]);
  return Number(d.amount) === Number(amount) && casts.includes(c);
}
async function findDuplicate(date, amount, casts) {
  try {
    const found = [];
    for (const col of [COL.records, COL.mine]) {
      const snap = await db.collection(col).where("date", "==", date).get();
      snap.docs.forEach(x => { const d = x.data(); if (sameEntry(d, amount, casts)) found.push(d); });
    }
    return found[0] || null;
  } catch (e) { return null; } // 確認に失敗しても入力は止めない
}
async function deleteGroup(rec) {
  for (const c of Object.keys(rec.docIds || {})) await fsDel((rec.docCols && rec.docCols[c]) || rec.col || COL.mine, rec.docIds[c]);
}

// ───────── デザイン ─────────
const C = {
  bg: "#F6F4F9", surface: "#FFFFFF", border: "#E4DFEC", text: "#1E1B24",
  mid: "#6B6478", light: "#A39DAE", plum: "#5B21B6", violet: "#7C3AED",
  lilac: "#F1ECFB", danger: "#DC2626",
};
const FONT = "'Noto Sans JP','Hiragino Kaku Gothic ProN',sans-serif";
const card = { background: C.surface, border: `1px solid ${C.border}`, borderRadius: 14, padding: "14px 16px" };
const inp = {
  background: C.surface, border: `1px solid ${C.border}`, color: C.text, borderRadius: 10,
  padding: "11px 14px", fontSize: 16, outline: "none", width: "100%", boxSizing: "border-box",
  fontFamily: FONT,
};
const label = { fontSize: 13, fontWeight: 700, color: C.mid, margin: "16px 0 8px" };
function pill(active) {
  return {
    padding: "9px 14px", borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: "pointer",
    border: `1px solid ${active ? C.violet : C.border}`,
    background: active ? C.violet : C.surface, color: active ? "#fff" : C.mid, fontFamily: FONT,
  };
}
const primaryBtn = {
  width: "100%", padding: "15px 0", borderRadius: 12, border: "none", background: C.plum,
  color: "#fff", fontSize: 16, fontWeight: 700, cursor: "pointer", fontFamily: FONT,
};

// ───────── 明細の印刷（A4に6人分・2列×3段・点線で切って給料袋へ） ─────────
function printAfterSlips(castSummary, month, period) {
  if (!castSummary.length) { alert("この期間のアフターデータはありません"); return; }
  const y = +month.slice(0, 4), m = +month.slice(5, 7), last = new Date(y, m, 0).getDate();
  const label = y + "年" + m + "月 " + (period === "p1" ? "1〜15日" : period === "all" ? "1〜" + last + "日（ひと月）" : "16〜" + last + "日");
  const esc = v => String(v == null ? "" : v).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const list = [...castSummary].sort((a, b) => a.cast.localeCompare(b.cast, "ja"));
  const slip = c => {
    const recs = [...c.records].sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
    const desc = r => {
      const others = castsOf(r).filter(x => x !== c.cast);
      return esc([r.store, r.customerName && r.customerName + "様"].filter(Boolean).join(" ")) + (others.length ? "（" + (others.length + 1) + "名折半）" : "");
    };
    const day = r => esc(String(r.date || "").slice(5).replace("-", "/"));
    const sub = r => r.taxExcluded ?? Math.floor((Number(r.amount) || 0) / 1.1);
    const subTotal = recs.reduce((a, r) => a + sub(r), 0);
    const rate = r => r.backRate == null ? "−" : Math.round(Number(r.backRate) * 1000) / 10 + "%";
    let body;
    if (recs.length <= 14) {
      body = "<table><thead><tr><th>日付</th><th>店・お客様</th><th class=r>小計</th><th class=r>率</th><th class=r>バック</th></tr></thead><tbody>"
        + recs.map(r => "<tr><td>" + day(r) + "</td><td>" + desc(r) + "</td><td class=r>" + yen(sub(r)) + "</td><td class=r>" + rate(r) + "</td><td class=r>" + yen(shareFor(r, c.cast)) + "</td></tr>").join("") + "</tbody></table>";
    } else {
      // 明細が多い人は2列に分けて並べる（小計は下の合計欄に表示）
      const half = Math.ceil(recs.length / 2);
      const t = part => "<table><thead><tr><th>日付</th><th>店・お客様</th><th class=r>率</th><th class=r>バック</th></tr></thead><tbody>"
        + part.map(r => "<tr><td>" + day(r) + "</td><td>" + desc(r) + "</td><td class=r>" + rate(r) + "</td><td class=r>" + yen(shareFor(r, c.cast)) + "</td></tr>").join("") + "</tbody></table>";
      body = "<div class=two>" + t(recs.slice(0, half)) + t(recs.slice(half)) + "</div>";
    }
    return "<div class=cell><div class=head><b>アフターバック明細</b></div><div class=mid>" + esc(label) + "</div><div class=name>" + esc(c.cast) + "<small>様</small></div><div class=rows>" + body + "</div>"
      + "<div class=note>※小計＝税抜。バック＝小計×率（折半は人数で割ります）</div>"
      + "<div class=total><div class=line><span class=mid>" + c.count + "件 ／ 小計 " + yen(subTotal) + "</span><span>合計 <span class=sum>" + yen(c.backAmount) + "</span></span></div></div></div>";
  };
  let sheets = "";
  for (let i = 0; i < list.length; i += 6) {
    let cells = ""; for (let j = 0; j < 6; j++) cells += list[i + j] ? slip(list[i + j]) : "<div class=cell></div>";
    sheets += "<div class=sheet>" + cells + "</div>";
  }
  const css = "*{box-sizing:border-box;margin:0;padding:0}body{font-family:'Noto Sans JP','Hiragino Sans','Hiragino Kaku Gothic ProN',sans-serif;color:#1A1A1A;background:#F2F2F2}"
    + ".sheet{width:210mm;height:297mm;background:#fff;margin:12px auto;display:grid;grid-template-columns:105mm 105mm;grid-template-rows:99mm 99mm 99mm}"
    + ".cell{border-right:.3mm dashed #999;border-bottom:.3mm dashed #999;padding:6mm 6mm 5mm;overflow:hidden;display:flex;flex-direction:column;font-size:10pt}"
    + ".cell:nth-child(2n){border-right:none}.cell:nth-child(n+5){border-bottom:none}"
    + ".head{border-bottom:.4mm solid #1A1A1A;padding-bottom:1.5mm;margin-bottom:2mm}"
    + ".mid{font-size:.85em;color:#595959}.name{font-size:1.6em;font-weight:700;margin:1mm 0 1.5mm}.name small{font-size:.55em;font-weight:400;margin-left:1mm}"
    + "table{width:100%;border-collapse:collapse;font-size:.9em;line-height:1.25}th,td{padding:.2em .35em;border-bottom:.2mm solid #ccc;text-align:left;vertical-align:top}th{color:#595959;font-size:.9em}.r{text-align:right;white-space:nowrap}"
    + ".rows{flex:1;min-height:0;overflow:hidden}.two{display:flex;gap:3mm;align-items:flex-start}.two table{flex:1}"
    + ".note{font-size:.75em;color:#595959;margin-top:1mm}.total{margin-top:1.5mm;border-top:.4mm solid #1A1A1A;padding-top:1mm}"
    + ".line{display:flex;justify-content:space-between;align-items:baseline;line-height:1.35}.line.pay{border-top:.2mm solid #999;margin-top:.8mm;padding-top:.8mm;font-weight:700}.sum{font-size:1.5em;font-weight:700}"
    + "@page{size:A4;margin:0}@media print{body{background:#fff}.sheet{margin:0;break-after:page}.sheet:last-child{break-after:auto}}";
  const fit = "document.querySelectorAll('.cell').forEach(function(c){var r=c.querySelector('.rows');if(!r)return;var f=10;while((r.scrollHeight>r.clientHeight+1||c.scrollHeight>c.clientHeight+1)&&f>4.5){f-=0.5;c.style.fontSize=f+'pt';}});setTimeout(function(){window.print();},300);";
  const html = "<!DOCTYPE html><html lang=ja><head><meta charset=UTF-8><title>アフターバック明細 " + esc(label) + "</title><style>" + css + "</style></head><body>" + sheets + "<script>window.onload=function(){" + fit + "};<\/script></body></html>";
  const w = window.open("", "_blank");
  if (!w) { alert("印刷用の画面を開けませんでした。ポップアップのブロックを解除してください。"); return; }
  w.document.open(); w.document.write(html); w.document.close();
}

// ───────── トースト ─────────
function Toast({ toast }) {
  if (!toast) return null;
  return (
    <div style={{
      position: "fixed", left: "50%", bottom: "calc(84px + env(safe-area-inset-bottom, 0px))",
      transform: "translateX(-50%)", zIndex: 50, padding: "10px 18px", borderRadius: 999,
      background: toast.ok ? C.text : C.danger, color: "#fff", fontSize: 14, fontWeight: 600,
      whiteSpace: "nowrap", boxShadow: "0 6px 20px rgba(30,27,36,.25)",
    }}>{toast.msg}</div>
  );
}

// ───────── 入力タブ ─────────
function InputTab({ config, showToast }) {
  // 店舗は「このアプリの店舗」＋「BAR MASH」。BAR MASHで入力した分はMASHレジの「アフター」タブにも出る
  const stores = [...config.stores.filter(s => s !== MASH_STORE), MASH_STORE];
  const [date, setDate] = useState(businessDate());
  const [store, setStore] = useState(stores[0] || "");
  const eff = store === MASH_STORE ? config.mash : config; // キャスト・バック率は店舗ごと(BAR MASHはMASHレジの設定)
  const castList = eff.castList, backRates = eff.backRates;
  const [casts, setCasts] = useState([]);
  const [customerName, setCustomerName] = useState("");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => { if (!stores.includes(store)) setStore(stores[0] || ""); }, [stores]);

  const castRates = {};
  casts.forEach(c => { castRates[c] = rateOf(backRates, c, date); });
  const { taxExcluded, backRate, backAmount, share } = computeAfter(amount, castRates);
  const canSave = casts.length > 0 && Number(amount) > 0 && date && !saving;

  async function save() {
    if (!canSave) return;
    setSaving(true);
    try {
      const dup = await findDuplicate(date, Number(amount), casts);
      if (dup && !window.confirm("同じ日に、同じ金額（" + yen(dup.amount) + "）で同じキャスト（" + dup.cast + "）の登録がすでにあります（" + (dup.store || "店舗不明") + "）。\nMASHレジで登録済みの場合、二重になります。\nそれでも登録しますか？")) { setSaving(false); return; }
      await writeGroup({ saleId: "after_" + Date.now(), docIds: {}, col: store === MASH_STORE ? COL.records : COL.mine }, casts, castRates,
        { date, store, customerName: customerName.trim(), memo: memo.trim(), amount: Number(amount) });
      showToast(casts.length > 1 ? `登録しました ${casts.length}人で折半 1人${yen(share)}` : `登録しました ${casts[0]} バック${yen(share)}`);
      setCustomerName(""); setAmount(""); setMemo(""); setCasts([]);
    } catch (e) {
      showToast("登録できませんでした。通信状態を確認してください", false);
    }
    setSaving(false);
  }

  if (castList.length === 0) {
    return (
      <div style={{ ...card, textAlign: "center", color: C.mid, fontSize: 14, lineHeight: 1.8 }}>
        キャストが登録されていません。<br />設定タブからキャストを追加してください。
      </div>
    );
  }

  const row = { display: "flex", justifyContent: "space-between", fontSize: 13, color: C.mid, marginTop: 4 };

  return (
    <div>
      <div style={label}>日付</div>
      <input type="date" value={date} onChange={e => setDate(e.target.value)} style={inp} />

      {stores.length > 1 && (
        <>
          <div style={label}>店舗</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {stores.map(s => <button key={s} style={pill(store === s)} onClick={() => { setStore(s); setCasts([]); }}>{s}</button>)}
          </div>
        </>
      )}

      <div style={label}>キャスト（複数選べます）</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {castList.map(c => <button key={c} style={pill(casts.includes(c))} onClick={() => setCasts(toggleIn(casts, c))}>{c}</button>)}
      </div>

      <div style={label}>金額（税込）</div>
      <input type="number" inputMode="numeric" placeholder="例：33000" value={amount}
        onChange={e => setAmount(e.target.value)} style={{ ...inp, fontSize: 22, fontWeight: 700 }} />

      <div style={label}>お客様名（任意）</div>
      <input type="text" value={customerName} onChange={e => setCustomerName(e.target.value)} style={inp} />

      <div style={label}>メモ（任意）</div>
      <input type="text" placeholder="例：〇〇でアフター" value={memo} onChange={e => setMemo(e.target.value)} style={inp} />

      <div style={{ ...card, background: C.lilac, borderColor: "#DCCFF6", marginTop: 20 }}>
        <div style={{ ...row, marginTop: 0 }}><span>税抜</span><span>{yen(taxExcluded)}</span></div>
        <div style={row}>
          <span>バック率{casts.length ? `（${periodKeyOf(date) === "p1" ? "1〜15日" : "16〜末日"}${casts.length > 1 ? "・高い方" : ""}）` : ""}</span>
          <span>{casts.length ? `${Math.round(backRate * 100)}%` : "キャストを選択"}</span>
        </div>
        {casts.length > 1 && (
          <div style={row}><span>バック総額（{casts.length}人で折半）</span><span>{yen(backAmount)}</span></div>
        )}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginTop: 10 }}>
          <span style={{ fontSize: 14, fontWeight: 700, color: C.plum }}>{casts.length > 1 ? "1人あたりバック" : "バック"}</span>
          <span style={{ fontSize: 28, fontWeight: 700, color: C.plum }}>{yen(share)}</span>
        </div>
      </div>

      <button onClick={save} disabled={!canSave}
        style={{ ...primaryBtn, marginTop: 16, opacity: canSave ? 1 : 0.4, cursor: canSave ? "pointer" : "default" }}>
        {saving ? "登録中…" : "アフターを登録"}
      </button>
    </div>
  );
}

// ───────── 編集モーダル ─────────
function EditModal({ record, config, onClose, showToast }) {
  const [date, setDate] = useState(record.date);
  const [store, setStore] = useState(record.store || "");
  const [castRates, setCastRates] = useState(castRatesOf(record));
  const [customerName, setCustomerName] = useState(record.customerName || "");
  const [amount, setAmount] = useState(String(record.amount));
  const [memo, setMemo] = useState(record.memo || "");
  const casts = Object.keys(castRates);
  const { taxExcluded, backRate, backAmount, share } = computeAfter(amount, castRates);
  const eff = store === MASH_STORE ? config.mash : config; // 店舗ごとのキャスト・バック率
  const extra = castsOf(record).filter(c => !eff.castList.includes(c));
  const castOptions = [...extra, ...eff.castList];
  const storeOptions = [store]; // 保存先が店舗ごとに違うため、編集では店舗は変えられない

  function toggleCast(c) {
    const next = { ...castRates };
    if (c in next) delete next[c]; else next[c] = rateOf(eff.backRates, c, date);
    setCastRates(next);
  }

  async function save() {
    if (casts.length === 0 || !(Number(amount) > 0)) return;
    await writeGroup(record, casts, castRates,
      { date, store, customerName: customerName.trim(), memo: memo.trim(), amount: Number(amount) });
    showToast("変更を保存しました");
    onClose();
  }

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(30,27,36,.45)", zIndex: 40, display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
      <div onClick={e => e.stopPropagation()} style={{
        background: C.bg, width: "100%", maxWidth: 520, maxHeight: "90vh", overflowY: "auto",
        borderRadius: "18px 18px 0 0", padding: "18px 16px calc(24px + env(safe-area-inset-bottom, 0px))", boxSizing: "border-box",
      }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 17, fontWeight: 700 }}>明細を編集</div>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 22, color: C.mid, cursor: "pointer" }}>✕</button>
        </div>
        <div style={label}>日付</div>
        <input type="date" value={date} onChange={e => setDate(e.target.value)} style={inp} />
        {storeOptions.length > 1 && (<>
          <div style={label}>店舗</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {storeOptions.map(s => <button key={s} style={pill(store === s)} onClick={() => setStore(s)}>{s}</button>)}
          </div>
        </>)}
        <div style={label}>キャスト（複数選べます）</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {castOptions.map(c => <button key={c} style={pill(c in castRates)} onClick={() => toggleCast(c)}>{c}</button>)}
        </div>
        <div style={label}>金額（税込）</div>
        <input type="number" inputMode="numeric" value={amount} onChange={e => setAmount(e.target.value)} style={inp} />
        {casts.length > 0 && (<>
          <div style={label}>バック率{casts.length > 1 ? "（高い方に合わせて折半）" : ""}</div>
          {casts.map(c => (
            <div key={c} style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <span style={{ fontSize: 14, fontWeight: 600, color: C.plum, minWidth: 72 }}>{c}</span>
              {[0.1, 0.15].map(r => (
                <button key={r} style={{ ...pill(castRates[c] === r), flex: 1 }} onClick={() => setCastRates({ ...castRates, [c]: r })}>{Math.round(r * 100)}%</button>
              ))}
            </div>
          ))}
        </>)}
        <div style={label}>お客様名</div>
        <input type="text" value={customerName} onChange={e => setCustomerName(e.target.value)} style={inp} />
        <div style={label}>メモ</div>
        <input type="text" value={memo} onChange={e => setMemo(e.target.value)} style={inp} />
        <div style={{ margin: "18px 2px 12px" }}>
          {casts.length > 1 && (
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: C.mid, marginBottom: 4 }}>
              <span>バック総額（{Math.round(backRate * 100)}%・{casts.length}人で折半）</span><span>{yen(backAmount)}</span>
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <span style={{ fontSize: 14, color: C.mid }}>{casts.length > 1 ? "1人あたりバック" : "バック"}</span>
            <span style={{ fontSize: 24, fontWeight: 700, color: C.plum }}>{yen(share)}</span>
          </div>
        </div>
        <button onClick={save} style={primaryBtn}>変更を保存</button>
      </div>
    </div>
  );
}

// ───────── 集計タブ ─────────
// 年・月を選んで指定する（Safariなどで type="month" が文字入力になるため）
function MonthPicker({ value, onChange }) {
  const y = parseInt(value.slice(0, 4), 10);
  const m = parseInt(value.slice(5, 7), 10);
  const nowY = new Date().getFullYear();
  const years = [];
  for (let i = Math.min(y, nowY - 3); i <= Math.max(y, nowY + 1); i++) years.push(i);
  const sel = { ...inp, width: "auto", fontSize: 15, padding: "9px 8px", cursor: "pointer" };
  const set = (yy, mm) => onChange(`${yy}-${String(mm).padStart(2, "0")}`);
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
      <select value={y} onChange={e => set(e.target.value, m)} style={sel} aria-label="年">
        {years.map(v => <option key={v} value={v}>{v}年</option>)}
      </select>
      <select value={m} onChange={e => set(y, e.target.value)} style={sel} aria-label="月">
        {Array.from({ length: 12 }, (_, i) => i + 1).map(v => <option key={v} value={v}>{v}月</option>)}
      </select>
    </div>
  );
}

function SummaryTab({ records, noSale, month, setMonth, isAdmin, onEdit, showToast }) {
  const now = businessDate();
  const [period, setPeriod] = useState(periodKeyOf(now));
  const [openCast, setOpenCast] = useState(null);
  const [detailCast, setDetailCast] = useState(null); // キャスト別件数の表で開いているキャスト

  const periodData = useMemo(() => {
    const [s, e] = periodRange(month, period);
    return records.filter(r => r.date >= s && r.date <= e);
  }, [records, month, period]);

  // 折半した明細は、参加したキャストそれぞれに1人分のバックを計上
  const castSummary = useMemo(() => {
    const m = {};
    periodData.forEach(r => {
      castsOf(r).forEach(c => {
        if (!m[c]) m[c] = { cast: c, count: 0, backAmount: 0, records: [] };
        m[c].count++;
        m[c].backAmount += shareFor(r, c);
        m[c].records.push(r);
      });
    });
    Object.values(m).forEach(x => x.records.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)));
    return Object.values(m).sort((a, b) => b.backAmount - a.backAmount);
  }, [periodData]);

  const totalBack = periodData.reduce((a, r) => a + castsOf(r).reduce((s, c) => s + shareFor(r, c), 0), 0);
  const totalAmount = periodData.reduce((a, r) => a + (r.amount || 0), 0);
  const periodLabel = period === "p1" ? "1〜15日" : period === "all" ? "ひと月" : "16〜末日";

  // キャスト単位の削除：1人の明細は削除、折半の明細はそのキャストだけ外して再計算
  async function removeCastFrom(r, cast) {
    const rates = { ...castRatesOf(r) };
    delete rates[cast];
    const rest = Object.keys(rates);
    if (rest.length === 0) return deleteGroup(r);
    return writeGroup(r, rest, rates, { date: r.date, store: r.store, customerName: r.customerName, memo: r.memo, amount: r.amount });
  }
  async function delCast(cast, recs) {
    const shared = recs.filter(r => castsOf(r).length > 1).length;
    const note = shared ? `\n（折半の${shared}件は${cast}だけ外し、残りのキャストで再計算します）` : "";
    if (!window.confirm(`${cast}の${month.replace("-", "年")}月 ${periodLabel}分を全部削除しますか？${note}`)) return;
    for (const r of recs) await removeCastFrom(r, cast);
    showToast(`${cast}の明細を削除しました`);
  }
  async function delOne(r) {
    const who = castsOf(r).join("・");
    if (!window.confirm(`${shortDate(r.date)} ${who} ${yen(r.amount)} を削除しますか？`)) return;
    await deleteGroup(r);
    showToast("削除しました");
  }

  return (
    <div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 14 }}>
        <MonthPicker value={month} onChange={setMonth} />
        {[["p1", "1〜15日"], ["p2", "16〜末日"], ["all", "ひと月"]].map(([v, l]) => (
          <button key={v} style={{ ...pill(period === v), flex: 1 }} onClick={() => setPeriod(v)}>{l}</button>
        ))}
      </div>
      <button onClick={() => printAfterSlips(castSummary, month, period)} disabled={castSummary.length === 0}
        style={{ width: "100%", marginBottom: 14, padding: "11px 0", borderRadius: 10, border: `1.5px solid ${C.plum}`, background: C.surface, color: C.plum,
          fontSize: 15, fontWeight: 700, cursor: "pointer", fontFamily: FONT, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
          opacity: castSummary.length === 0 ? 0.4 : 1 }}>
        {/* Tabler Icons: printer (MIT) */}
        <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M17 17h2a2 2 0 0 0 2 -2v-4a2 2 0 0 0 -2 -2h-14a2 2 0 0 0 -2 2v4a2 2 0 0 0 2 2h2" /><path d="M17 9v-4a2 2 0 0 0 -2 -2h-6a2 2 0 0 0 -2 2v4" /><path d="M7 15a2 2 0 0 1 2 -2h6a2 2 0 0 1 2 2v4a2 2 0 0 1 -2 2h-6a2 2 0 0 1 -2 -2l0 -4" /></svg>
        明細を印刷（A4・6人）
      </button>

      <div style={{ background: C.plum, color: "#fff", borderRadius: 16, padding: "18px 18px 16px", marginBottom: 14 }}>
        <div style={{ fontSize: 13, color: "#D9CCF5" }}>{parseInt(month.slice(5, 7), 10)}月 {periodLabel}のバック合計</div>
        <div style={{ fontSize: 34, fontWeight: 700, marginTop: 2 }}>{yen(totalBack)}</div>
        <div style={{ fontSize: 13, color: "#D9CCF5", marginTop: 2 }}>{periodData.length}件　売上 {yen(totalAmount)}</div>
      </div>

      {(() => {
        const miss = records.filter(r => noSale[r.saleId] === true);
        if (!miss.length) return null;
        return (
          <div style={{ background: "#FEF3C7", border: "1px solid #F59E0B", borderRadius: 12, padding: "10px 14px", marginBottom: 14, fontSize: 13, color: "#78350F", lineHeight: 1.7 }}>
            <div style={{ fontWeight: 700, fontSize: 14 }}>レジに売上がないアフター {miss.length}件</div>
            <div>レジで売上が削除された可能性があります。不要なら、下のキャストのカードを開いて削除してください。</div>
            {miss.map(r => <div key={r.id}>・{shortDate(r.date)}　{r.cast}　{yen(r.amount)}（{r.store || "店舗不明"}）</div>)}
          </div>
        );
      })()}

      {(() => {
        // キャスト別のアフター件数。キャストをタップすると、金額・店舗別・明細が開く。折半の伝票は、参加した各キャストに1件ずつ数える(MASHレジの数え方と同じ)
        const cm = {};
        records.forEach(r => {
          const st = r.store || "店舗不明";
          castsOf(r).forEach(c => {
            const pk = periodKeyOf(r.date), amt = shareFor(r, c);
            if (!cm[c]) cm[c] = { cast: c, p1: 0, p2: 0, b1: 0, b2: 0, stores: {}, list: [] };
            cm[c][pk]++;
            cm[c][pk === "p1" ? "b1" : "b2"] += amt;
            if (!cm[c].stores[st]) cm[c].stores[st] = { n: 0, back: 0 };
            cm[c].stores[st].n++; cm[c].stores[st].back += amt;
            cm[c].list.push({ r, amt });
          });
        });
        const rows = Object.values(cm).sort((a, b) => (b.p1 + b.p2) - (a.p1 + a.p2) || a.cast.localeCompare(b.cast, "ja"));
        if (!rows.length) return null;
        const tot = rows.reduce((a, x) => ({ p1: a.p1 + x.p1, p2: a.p2 + x.p2 }), { p1: 0, p2: 0 });
        const cell = (on) => ({ textAlign: "right", padding: "12px 6px", fontSize: 15, fontWeight: on ? 700 : 500, color: on ? C.plum : C.text, whiteSpace: "nowrap" });
        const head = { textAlign: "right", padding: "4px 6px 8px", fontSize: 12, color: C.mid, fontWeight: 600, whiteSpace: "nowrap" };
        const box = { flex: 1, background: C.surface, border: "1px solid " + C.border, borderRadius: 10, padding: "8px 6px", textAlign: "center" };
        return (
          <div style={{ ...card, marginBottom: 14 }}>
            <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 2 }}>{parseInt(month.slice(5, 7), 10)}月 キャスト別アフター件数</div>
            <div style={{ fontSize: 12, color: C.light, marginBottom: 6 }}>キャストをタップすると、金額・店舗別・明細が開きます</div>
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={{ ...head, textAlign: "left", paddingLeft: 0 }}>キャスト</th>
                  <th style={head}>1〜15日</th>
                  <th style={head}>16〜末日</th>
                  <th style={head}>月計</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(x => {
                  const op = detailCast === x.cast;
                  return (
                    <React.Fragment key={x.cast}>
                      <tr onClick={() => setDetailCast(op ? null : x.cast)} style={{ borderTop: "1px solid " + C.border, cursor: "pointer", background: op ? C.lilac : "transparent" }}>
                        <td style={{ ...cell(false), textAlign: "left", paddingLeft: 4, fontWeight: 700, color: C.plum }}>
                          {x.cast}<span style={{ marginLeft: 6, fontSize: 11, color: C.light }}>{op ? "▲" : "▼"}</span>
                        </td>
                        <td style={cell(period === "p1")}>{x.p1}件</td>
                        <td style={cell(period === "p2")}>{x.p2}件</td>
                        <td style={{ ...cell(true), fontSize: 17 }}>{x.p1 + x.p2}件</td>
                      </tr>
                      {op && (
                        <tr>
                          <td colSpan={4} style={{ background: C.lilac, padding: "4px 8px 12px" }}>
                            <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
                              <div style={box}><div style={{ fontSize: 11, color: C.mid }}>1〜15日</div><div style={{ fontSize: 15, fontWeight: 700 }}>{yen(x.b1)}</div></div>
                              <div style={box}><div style={{ fontSize: 11, color: C.mid }}>16〜末日</div><div style={{ fontSize: 15, fontWeight: 700 }}>{yen(x.b2)}</div></div>
                              <div style={{ ...box, borderColor: C.violet }}><div style={{ fontSize: 11, color: C.mid }}>月計バック</div><div style={{ fontSize: 15, fontWeight: 700, color: C.plum }}>{yen(x.b1 + x.b2)}</div></div>
                            </div>
                            <div style={{ fontSize: 12, fontWeight: 700, color: C.mid, marginBottom: 4 }}>店舗別</div>
                            {Object.keys(x.stores).sort((a, b) => x.stores[b].n - x.stores[a].n).map(s => (
                              <div key={s} style={{ display: "flex", justifyContent: "space-between", fontSize: 14, padding: "3px 0" }}>
                                <span style={{ fontWeight: 600 }}>{s}</span><span>{x.stores[s].n}件　<b>{yen(x.stores[s].back)}</b></span>
                              </div>
                            ))}
                            <div style={{ fontSize: 12, fontWeight: 700, color: C.mid, margin: "10px 0 4px" }}>明細</div>
                            {x.list.slice().sort((a, b) => (a.r.date < b.r.date ? 1 : a.r.date > b.r.date ? -1 : 0)).map(({ r, amt }) => (
                              <div key={r.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, padding: "6px 0", borderTop: "1px solid " + C.border }}>
                                <div style={{ minWidth: 0 }}>
                                  <div>{shortDate(r.date)}　{r.store || "店舗不明"}</div>
                                  {noSale[r.saleId] === true && <div style={{ fontSize: 12, color: C.danger, fontWeight: 700 }}>レジに売上がありません（削除された可能性）</div>}
                                  <div style={{ fontSize: 12, color: C.mid }}>
                                    {[r.customerName && r.customerName + "様", "売上" + yen(r.amount), castsOf(r).length > 1 ? castsOf(r).length + "名折半" : ""].filter(Boolean).join("　")}
                                  </div>
                                </div>
                                <div style={{ fontWeight: 700, whiteSpace: "nowrap" }}>{yen(amt)}</div>
                              </div>
                            ))}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                <tr style={{ borderTop: "2px solid " + C.border }}>
                  <td style={{ ...cell(false), textAlign: "left", paddingLeft: 4, color: C.mid }}>合計（のべ）</td>
                  <td style={cell(false)}>{tot.p1}件</td>
                  <td style={cell(false)}>{tot.p2}件</td>
                  <td style={{ ...cell(true), fontSize: 17 }}>{tot.p1 + tot.p2}件</td>
                </tr>
              </tbody>
            </table>
          </div>
        );
      })()}

      {castSummary.length === 0 && (
        <div style={{ textAlign: "center", color: C.light, padding: "36px 0", fontSize: 14 }}>この期間のアフターはまだありません</div>
      )}

      {castSummary.map(({ cast, count, backAmount, records: recs }) => {
        const open = openCast === cast;
        const sharedCount = recs.filter(r => castsOf(r).length > 1).length;
        return (
          <div key={cast} style={{ ...card, marginBottom: 10, padding: 0, overflow: "hidden" }}>
            <button onClick={() => setOpenCast(open ? null : cast)} style={{
              width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center",
              background: "none", border: "none", padding: "14px 16px", cursor: "pointer", fontFamily: FONT, textAlign: "left",
            }}>
              <div>
                <div style={{ fontSize: 16, fontWeight: 700, color: C.text }}>{cast}</div>
                <div style={{ fontSize: 12, color: C.light, marginTop: 2 }}>{count}件{sharedCount ? `（うち折半${sharedCount}件）` : ""}</div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span style={{ fontSize: 20, fontWeight: 700, color: C.plum }}>{yen(backAmount)}</span>
                <span style={{ color: C.light, fontSize: 12, transform: open ? "rotate(180deg)" : "none", transition: "transform .15s" }}>▼</span>
              </div>
            </button>
            {open && (
              <div style={{ padding: "0 16px 12px" }}>
                {recs.map(r => {
                  const others = castsOf(r).filter(c => c !== cast);
                  return (
                    <div key={r.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "9px 0", borderTop: `1px solid ${C.border}`, fontSize: 13 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ color: C.text }}>
                          {shortDate(r.date)}　{yen(r.amount)}
                          <span style={{ color: C.light }}>（{Math.round((r.backRate ?? 0) * 100)}%）</span>
                        </div>
                        {others.length > 0 && (
                          <div style={{ color: C.violet, fontSize: 12, fontWeight: 600 }}>{others.join("・")}と折半（総額{yen(r.backAmount)}）</div>
                        )}
                        {noSale[r.saleId] === true && <div style={{ fontSize: 12, color: C.danger, fontWeight: 700 }}>レジに売上がありません（削除された可能性）</div>}
                        <div style={{ color: C.light, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {[r.store, r.customerName && `${r.customerName}様`, r.memo].filter(Boolean).join("／")}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                        <span style={{ fontWeight: 700 }}>{yen(shareFor(r, cast))}</span>
                        {isAdmin && (<>
                          <button onClick={() => onEdit(r)} style={{ background: C.lilac, border: "none", borderRadius: 6, padding: "4px 8px", fontSize: 12, color: C.plum, cursor: "pointer" }}>編集</button>
                          <button onClick={() => delOne(r)} style={{ background: "none", border: "none", color: C.light, cursor: "pointer", fontSize: 15 }}>✕</button>
                        </>)}
                      </div>
                    </div>
                  );
                })}
                {isAdmin && (
                  <button onClick={() => delCast(cast, recs)} style={{ marginTop: 8, background: "none", border: `1px solid ${C.danger}`, borderRadius: 8, padding: "6px 12px", fontSize: 12, color: C.danger, cursor: "pointer" }}>
                    {cast}のこの期間を全部削除
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ───────── 設定タブ（管理者） ─────────
function SettingsTab({ config, showToast }) {
  const { castList, backRates, stores } = config;
  const [castName, setCastName] = useState("");
  const [storeName, setStoreName] = useState("");

  function addCast() {
    const n = castName.trim();
    if (!n) return;
    if (castList.includes(n)) return showToast("すでに登録されています", false);
    fsMerge(COL.config, CONFIG_DOC, { castList: [...castList, n] });
    setCastName("");
  }
  function removeCast(c) {
    if (!window.confirm(`${c}をキャスト一覧から外しますか？（過去の明細は残ります）`)) return;
    fsMerge(COL.config, CONFIG_DOC, { castList: castList.filter(x => x !== c) });
  }
  function setRate(cast, pk, r) {
    const next = { ...backRates, [cast]: { ...(backRates[cast] || {}), [pk]: r } };
    fsMerge(COL.config, CONFIG_DOC, { backRates: next });
  }
  function addStore() {
    const n = storeName.trim();
    if (!n) return;
    if (stores.includes(n)) return showToast("すでに登録されています", false);
    fsMerge(COL.config, CONFIG_DOC, { stores: [...stores, n] });
    setStoreName("");
  }
  function removeStore(s) {
    if (stores.length <= 1) return showToast("店舗は1つ以上必要です", false);
    fsMerge(COL.config, CONFIG_DOC, { stores: stores.filter(x => x !== s) });
  }

  const chip = { display: "flex", alignItems: "center", gap: 4, background: C.lilac, border: "1px solid #DCCFF6", borderRadius: 8, padding: "5px 10px" };

  return (
    <div>
      <div style={card}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>キャスト</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "12px 0" }}>
          {castList.map(c => (
            <div key={c} style={chip}>
              <span style={{ fontSize: 14, fontWeight: 600, color: C.plum }}>{c}</span>
              <button onClick={() => removeCast(c)} style={{ background: "none", border: "none", color: C.light, cursor: "pointer", fontSize: 13 }}>✕</button>
            </div>
          ))}
          {castList.length === 0 && <div style={{ fontSize: 13, color: C.light }}>まだ登録がありません</div>}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <input type="text" placeholder="キャスト名" value={castName} onChange={e => setCastName(e.target.value)}
            onKeyDown={e => e.key === "Enter" && addCast()} style={{ ...inp, flex: 1, minWidth: 0 }} />
          <button onClick={addCast} style={{ ...primaryBtn, width: "auto", padding: "0 18px", fontSize: 15 }}>追加</button>
        </div>
      </div>

      {castList.length > 0 && (
        <div style={{ ...card, marginTop: 12 }}>
          <div style={{ fontSize: 15, fontWeight: 700 }}>バック率</div>
          <div style={{ fontSize: 12, color: C.mid, margin: "4px 0 12px" }}>税抜金額に対する率。期ごとに設定できます。</div>
          <div style={{ display: "grid", gridTemplateColumns: "auto 1fr 1fr", gap: "8px 10px", alignItems: "center" }}>
            <div />
            <div style={{ fontSize: 12, color: C.mid, textAlign: "center", fontWeight: 600 }}>1〜15日</div>
            <div style={{ fontSize: 12, color: C.mid, textAlign: "center", fontWeight: 600 }}>16〜末日</div>
            {castList.map(cast => (
              <React.Fragment key={cast}>
                <div style={{ fontSize: 14, fontWeight: 600, color: C.plum, whiteSpace: "nowrap" }}>{cast}</div>
                {["p1", "p2"].map(pk => {
                  const cur = backRates?.[cast]?.[pk] ?? 0.1;
                  return (
                    <div key={pk} style={{ display: "flex", gap: 4 }}>
                      {[0.1, 0.15].map(r => (
                        <button key={r} onClick={() => setRate(cast, pk, r)} style={{ ...pill(cur === r), flex: 1, padding: "7px 0", fontSize: 13 }}>
                          {Math.round(r * 100)}%
                        </button>
                      ))}
                    </div>
                  );
                })}
              </React.Fragment>
            ))}
          </div>
        </div>
      )}

      <div style={{ ...card, marginTop: 12 }}>
        <div style={{ fontSize: 15, fontWeight: 700 }}>店舗</div>
        <div style={{ fontSize: 12, color: C.mid, marginTop: 4 }}>2店舗以上あると入力画面で選べるようになります。</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "12px 0" }}>
          {stores.map(s => (
            <div key={s} style={chip}>
              <span style={{ fontSize: 14, fontWeight: 600, color: C.plum }}>{s}</span>
              <button onClick={() => removeStore(s)} style={{ background: "none", border: "none", color: C.light, cursor: "pointer", fontSize: 13 }}>✕</button>
            </div>
          ))}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <input type="text" placeholder="店舗名" value={storeName} onChange={e => setStoreName(e.target.value)}
            onKeyDown={e => e.key === "Enter" && addStore()} style={{ ...inp, flex: 1, minWidth: 0 }} />
          <button onClick={addStore} style={{ ...primaryBtn, width: "auto", padding: "0 18px", fontSize: 15 }}>追加</button>
        </div>
      </div>
    </div>
  );
}

// ───────── App ─────────
const DEFAULT_CONFIG = { castList: [], backRates: {}, stores: ["BEROBEROBAR"] };

export default function App() {
  const [tab, setTab] = useState("input");
  const [mashCfg, setMashCfg] = useState({ castList: [], backRates: {} }); // MASHレジの設定(afterCastList / afterBackRates)
  const [noSale, setNoSale] = useState({}); // {saleId: true} = レジの売上が見つからないアフター
  const checkedSales = useRef({});
  const [rawA, setRawA] = useState([]); // MASHレジ由来(after_casts)
  const [rawB, setRawB] = useState([]); // このアプリで入力した分(after_records)
  const records = useMemo(() => normalizeRecords(rawA.concat(rawB)), [rawA, rawB]);
  const [config, setConfig] = useState(DEFAULT_CONFIG);
  const [loaded, setLoaded] = useState(false);
  const [editing, setEditing] = useState(null);
  const [toast, setToast] = useState(null);
  const [month, setMonth] = useState(businessDate().slice(0, 7));

  function showToast(msg, ok = true) {
    setToast({ msg, ok });
    clearTimeout(window.__afterToast);
    window.__afterToast = setTimeout(() => setToast(null), 2200);
  }

  // 選んだ月の分だけ読む（Firebaseの読み取り回数を抑える）
  useEffect(() => {
    if (!db) return;
    const from = month + "-01";
    const to = month + "-31";
    const u1 = db.collection(COL.records).where("date", ">=", from).where("date", "<=", to).onSnapshot(
      snap => setRawA(snap.docs.map(d => ({ ...d.data(), id: d.id, _col: COL.records }))),
      () => showToast("データを読み込めません。通信状態を確認してください", false)
    );
    const u1b = db.collection(COL.mine).where("date", ">=", from).where("date", "<=", to).onSnapshot(
      snap => setRawB(snap.docs.map(d => ({ ...d.data(), id: d.id, _col: COL.mine }))),
      () => showToast("データを読み込めません。通信状態を確認してください", false)
    );
    return () => { u1(); u1b(); };
  }, [month]);

  // キャスト・バック率・店舗はこのアプリ専用の設定(MASHレジの設定とは別)
  useEffect(() => {
    if (!db) return;
    const u2 = db.collection(COL.config).doc(CONFIG_DOC).onSnapshot(snap => {
      const d = snap.data() || {};
      setConfig({
        castList: Array.isArray(d.castList) ? d.castList : [],
        backRates: d.backRates || {},
        stores: Array.isArray(d.stores) && d.stores.length ? d.stores : DEFAULT_CONFIG.stores,
      });
      setLoaded(true);
    }, () => showToast("設定を読み込めません。通信状態を確認してください", false));
    // BAR MASHで入力するとき用に、MASHレジのキャスト・バック率を読む(読むだけ。書き換えない)
    const u3 = db.collection(COL.config).doc("main").onSnapshot(snap => {
      const d = snap.data() || {};
      setMashCfg({
        castList: Array.isArray(d.afterCastList) ? d.afterCastList : [],
        backRates: d.afterBackRates || {},
      });
    }, () => {});
    return () => { u2(); u3(); };
  }, []);

  // MASHレジ由来のアフターについて、元の売上がレジに残っているか確かめる(売上が削除されたアフターを見つける)。売上1件=読み取り1回、確かめた分は再確認しない
  useEffect(() => {
    if (!db) return;
    const ids = [...new Set(records.filter(r => r.col === COL.records && /^\d+$/.test(String(r.saleId))).map(r => String(r.saleId)))]
      .filter(id => !(id in checkedSales.current));
    if (!ids.length) return;
    ids.forEach(id => { checkedSales.current[id] = "pending"; });
    Promise.all(ids.map(async id => {
      try { const s = await db.collection(COL.sales).doc(id).get(); return [id, !s.exists]; }
      catch (e) { return [id, null]; }
    })).then(res => {
      const add = {};
      res.forEach(([id, missing]) => {
        if (missing === null) delete checkedSales.current[id];
        else { checkedSales.current[id] = missing; if (missing) add[id] = true; }
      });
      if (Object.keys(add).length) setNoSale(p => ({ ...p, ...add }));
    });
  }, [records]);

  const fullConfig = { ...config, mash: mashCfg };

  if (!db) {
    return <div style={{ padding: 24, fontFamily: FONT }}>Firebaseが初期化されていません。index.html の firebaseConfig を確認してください。</div>;
  }
  const isAdmin = true; // 管理者専用アプリ：ログインなしで全機能を使う
  const tabs = [["input", "入力"], ["summary", "集計"], ["settings", "設定"]];

  return (
    <div style={{ minHeight: "100vh", background: C.bg, fontFamily: FONT, color: C.text, paddingTop: "env(safe-area-inset-top, 0px)" }}>
      <div style={{ maxWidth: 520, margin: "0 auto", padding: "14px 16px calc(96px + env(safe-area-inset-bottom, 0px))" }}>
        <div style={{ fontSize: 20, fontWeight: 700, color: C.plum, marginBottom: 8 }}>アフターバック</div>

        {!loaded ? (
          <div style={{ textAlign: "center", color: C.light, padding: "60px 0" }}>読み込み中…</div>
        ) : (
          <>
            {tab === "input" && <InputTab config={fullConfig} showToast={showToast} />}
            {tab === "summary" && <SummaryTab records={records} noSale={noSale} month={month} setMonth={setMonth} isAdmin={isAdmin} onEdit={setEditing} showToast={showToast} />}
            {tab === "settings" && isAdmin && <SettingsTab config={config} showToast={showToast} />}
          </>
        )}
      </div>

      <div style={{
        position: "fixed", left: 0, right: 0, bottom: 0, background: C.surface, borderTop: `1px solid ${C.border}`,
        paddingBottom: "env(safe-area-inset-bottom, 0px)", zIndex: 30,
      }}>
        <div style={{ maxWidth: 520, margin: "0 auto", display: "flex" }}>
          {tabs.map(([k, l]) => (
            <button key={k} onClick={() => setTab(k)} style={{
              flex: 1, padding: "14px 0", background: "none", border: "none", cursor: "pointer", fontFamily: FONT,
              fontSize: 15, fontWeight: tab === k ? 700 : 500, color: tab === k ? C.plum : C.light,
              borderTop: `3px solid ${tab === k ? C.plum : "transparent"}`,
            }}>{l}</button>
          ))}
        </div>
      </div>

      {editing && <EditModal record={editing} config={fullConfig} onClose={() => setEditing(null)} showToast={showToast} />}
      <Toast toast={toast} />
    </div>
  );
}
