/**
 * Golden Ratio Tips — Maç bülteni / canlı skor senkronizasyonu (GitHub Actions ile).
 * SportScore'un ücretsiz API'sinden (https://sportscore.com/developers/) seçili liglerin
 * maçlarını çeker, Firestore'da bulten/{YYYY-MM-DD} belgelerine yazar.
 * Veriler SportScore'dan alınır; uygulamada "SportScore" kaynak bağlantısı gösterilmelidir.
 *
 * Gizli değerler (GitHub → Settings → Secrets and variables → Actions):
 *   FIREBASE_SERVICE_ACCOUNT  Firebase hizmet hesabı JSON dosyasının tamamı
 *
 * Bülten bugün −3 … +3 günlerini kapsar. Bugün her çalışmada (30 dk), diğer günler
 * birkaç saatte bir yenilenir. Belge biçimi uygulamanın beklediği biçimle aynıdır.
 */
const admin = require("firebase-admin");

const SAAT_DILIMI = "Europe/Istanbul";
const GUN_ARALIGI = [-3, -2, -1, 1, 2, 3]; // bugün dışında yenilenen günler
const SAAT_MS = 60 * 60 * 1000;
const yenilemeSuresi = (fark) => (Math.abs(fark) === 1 ? 3 : 8) * SAAT_MS;
const API = "https://sportscore.com/api/v1/fixtures/";
const KAYNAK = "goldenratiotips";
const AYNI_ANDA = 2; // aynı anda en fazla istek (SportScore hız sınırı)
const ARALIK_MS = 300; // her istekten sonra bekleme

// SportScore lig kısa adları; sıra bültendeki sırayı belirler.
// Firestore'da sistem/bulten belgesine { ligSluglari: ["turkish-super-league", ...] } yazarak değiştirilebilir.
const VARSAYILAN_LIGLER = [
  "uefa-champions-league", "uefa-europa-league", "uefa-europa-conference-league",
  "turkish-super-league", "turkish-first-league", "turkish-cup",
  "english-premier-league", "english-football-league-championship",
  "spanish-la-liga", "copa-del-rey",
  "italian-serie-a", "coppa-italia",
  "bundesliga", "dfb-pokal",
  "french-ligue-1", "coupe-de-france",
  "netherlands-eredivisie", "portuguese-primeria-liga", "belgian-pro-league",
  "scottish-premiership", "greek-super-league", "austrian-bundesliga", "danish-superliga",
  "uefa-nations-league",
  "brazilian-serie-a", "argentina-division-1", "conmebol-copa-libertadores",
  "united-states-major-league-soccer", "mexico-liga-mx", "saudi-professional-league",
];

const hesap = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!hesap) {
  console.error("FIREBASE_SERVICE_ACCOUNT gizli değeri tanımlı değil.");
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(hesap)) });
const db = admin.firestore();

// ---- yardımcılar ----------------------------------------------------------

function gunAnahtari(tarih) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SAAT_DILIMI, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(tarih);
}

/** "YYYY-MM-DD" + n gün (takvim aritmetiği, UTC üzerinden) */
function gunEkle(gun, n) {
  const t = new Date(`${gun}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Metinden kararlı 53 bitlik sayı (uygulama tamsayı kimlik bekliyor). */
function sayiKimlik(metin) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < metin.length; i++) {
    const c = metin.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function skor(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

/** SportScore durumunu uygulamanın kullandığı kısa kodlara çevirir. */
function durumKodu(m) {
  const metin = (m.status_text || "").toLowerCase();
  if (m.status === "finished") {
    if (metin.includes("pen")) return "PEN";
    if (metin.includes("extra") || metin.includes("aet")) return "AET";
    return "FT";
  }
  if (m.status === "live") {
    if (metin.includes("half time") || metin === "ht") return "HT";
    if (metin.includes("1st")) return "1H";
    if (metin.includes("2nd")) return "2H";
    if (metin.includes("pen")) return "P";
    if (metin.includes("extra")) return "ET";
    return "LIVE";
  }
  if (metin.includes("postpon") || metin.includes("delay")) return "PST";
  if (metin.includes("cancel")) return "CANC";
  if (metin.includes("cut off") || metin.includes("abandon") || metin.includes("interrupt")) return "ABD";
  return "NS";
}

function sadelestir(m, slug) {
  const kod = (m.url || "").split("/").filter(Boolean).pop() || `${m.home}-${m.away}-${m.time}`;
  const durum = durumKodu(m);
  const canli = m.status === "live";
  return {
    id: sayiKimlik(kod),
    kod, // SportScore maç kodu (uygulama canlı skoru bununla eşleştirir)
    ts: Math.floor(Date.parse(m.time) / 1000),
    durum,
    dk: canli && durum !== "HT" ? skor(m.live_minute) : null,
    ligId: sayiKimlik(slug),
    ligSlug: slug,
    lig: m.competition || slug,
    ligLogo: m.competition_logo || "",
    ulke: m.country || "",
    ev: m.home || "",
    dep: m.away || "",
    evLogo: m.home_logo || "",
    depLogo: m.away_logo || "",
    gEv: durum === "NS" || durum === "PST" || durum === "CANC" ? null : skor(m.home_score),
    gDep: durum === "NS" || durum === "PST" || durum === "CANC" ? null : skor(m.away_score),
  };
}

async function istek(utcGun, slug, deneme = 0) {
  const url = `${API}?sport=football&date=${utcGun}&competition=${encodeURIComponent(slug)}&limit=200&src=${KAYNAK}`;
  const yanit = await fetch(url, { headers: { Accept: "application/json" } });
  if ((yanit.status === 429 || yanit.status >= 500) && deneme < 4) {
    await new Promise((r) => setTimeout(r, 2000 * 2 ** deneme)); // 2, 4, 8, 16 sn
    return istek(utcGun, slug, deneme + 1);
  }
  if (!yanit.ok) throw new Error(`SportScore HTTP ${yanit.status} (${slug} ${utcGun})`);
  const veri = await yanit.json();
  return Array.isArray(veri.matches) ? veri.matches : [];
}

/** İşleri en fazla AYNI_ANDA paralel çalıştırır. */
async function sinirliCalistir(isler) {
  const sonuc = new Array(isler.length);
  let sira = 0;
  async function isci() {
    while (sira < isler.length) {
      const i = sira++;
      try {
        sonuc[i] = { ok: true, deger: await isler[i]() };
      } catch (e) {
        sonuc[i] = { ok: false, hata: e };
      }
      await new Promise((r) => setTimeout(r, ARALIK_MS));
    }
  }
  await Promise.all(Array.from({ length: AYNI_ANDA }, isci));
  return sonuc;
}

async function ligleriAl() {
  try {
    const belge = await db.collection("sistem").doc("bulten").get();
    const ligler = belge.exists ? belge.get("ligSluglari") : null;
    if (Array.isArray(ligler) && ligler.length) return ligler.map(String);
  } catch (e) {
    console.warn("sistem/bulten okunamadı, varsayılan ligler kullanılıyor:", e.message);
  }
  return VARSAYILAN_LIGLER;
}

/**
 * Verilen İstanbul günlerinin maçlarını çeker. API UTC takvim günüyle çalıştığı için
 * her gün için bir önceki UTC günü de istenir (İstanbul 00:00–03:00 arası).
 */
async function gunleriCek(gunler, ligler) {
  const utcGunler = [...new Set(gunler.flatMap((g) => [gunEkle(g, -1), g]))];
  const isler = [];
  for (const u of utcGunler) for (const slug of ligler) isler.push({ u, slug });
  const sonuc = await sinirliCalistir(isler.map(({ u, slug }) => () => istek(u, slug)));

  const hatali = sonuc.filter((s) => !s.ok);
  if (hatali.length) console.warn(`${hatali.length}/${isler.length} istek başarısız; ilki:`, hatali[0].hata.message);
  if (hatali.length === isler.length) throw new Error("SportScore'a hiç ulaşılamadı");

  const sira = new Map(ligler.map((s, i) => [s, i]));
  const kovalar = new Map(gunler.map((g) => [g, new Map()]));
  sonuc.forEach((s, i) => {
    if (!s.ok) return;
    const slug = isler[i].slug;
    for (const m of s.deger) {
      const mac = sadelestir(m, slug);
      if (!mac.ts) continue;
      const gun = gunAnahtari(new Date(mac.ts * 1000));
      const kova = kovalar.get(gun);
      if (kova) kova.set(mac.id, { ...mac, _sira: sira.get(slug) ?? 999 });
    }
  });

  const tamam = new Set(); // en az bir isteği başarılı olan günler
  isler.forEach((is, i) => {
    if (!sonuc[i].ok) return;
    for (const g of gunler) if (is.u === g || is.u === gunEkle(g, -1)) tamam.add(g);
  });

  for (const [gun, kova] of kovalar) {
    if (!tamam.has(gun)) {
      console.warn(`bulten/${gun} atlandı (veri alınamadı)`);
      continue;
    }
    const maclar = [...kova.values()]
      .sort((a, b) => (a._sira - b._sira) || (a.ts - b.ts) || (a.id - b.id))
      .map(({ _sira, ...m }) => m);
    await db.collection("bulten").doc(gun).set({
      tarih: gun,
      maclar,
      kaynak: "sportscore",
      guncellendi: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`bulten/${gun}: ${maclar.length} maç yazıldı`);
  }
}

async function eskiMi(gun, sure) {
  const belge = await db.collection("bulten").doc(gun).get();
  const t = belge.exists ? belge.get("guncellendi") : null;
  const kaynak = belge.exists ? belge.get("kaynak") : null;
  return !t || kaynak !== "sportscore" || Date.now() - t.toMillis() > sure;
}

(async () => {
  const ligler = await ligleriAl();
  const simdi = Date.now();
  const gunler = [gunAnahtari(new Date(simdi))];
  for (const fark of GUN_ARALIGI) {
    const gun = gunAnahtari(new Date(simdi + fark * 864e5));
    if (process.env.HEPSINI_YENILE === "1" || (await eskiMi(gun, yenilemeSuresi(fark)))) gunler.push(gun);
  }
  console.log("Yenilenecek günler:", gunler.join(", "));
  await gunleriCek(gunler, ligler);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
