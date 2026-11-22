/**
 * Golden Ratio Tips — Maç bülteni / canlı skor senkronizasyonu (GitHub Actions ile).
 * API-Football'dan seçili liglerin maçlarını çeker, Firestore'da bulten/{YYYY-MM-DD} belgelerine yazar.
 *
 * Gizli değerler (GitHub → Settings → Secrets and variables → Actions):
 *   API_FOOTBALL_KEY          API-Football anahtarı
 *   FIREBASE_SERVICE_ACCOUNT  Firebase hizmet hesabı JSON dosyasının tamamı
 *
 * Ücretsiz plan yalnızca dün–bugün–yarın tarihlerine izin verir. Daha eski günler,
 * "dün" iken yazılan belgelerden (arşiv) gösterilir; uygulama bugün −3 … +1 aralığını gösterir.
 * Ücretli plana geçilirse GUN_ARALIGI'na 2, 3 eklenip uygulamada _sonGun büyütülebilir.
 * İstek bütçesi (günde 100): bugün her 30 dk = 48, dün/yarın 6 saatte bir ≈ 8  →  günde ≈ 56.
 */
const admin = require("firebase-admin");

const SAAT_DILIMI = "Europe/Istanbul";
const GUN_ARALIGI = [-1, 1]; // bugün dışında API'den yenilenen günler
const SAAT_MS = 60 * 60 * 1000;
const yenilemeSuresi = (fark) => (Math.abs(fark) === 1 ? 6 : 12) * SAAT_MS;

// API-Football lig kimlikleri; sıra bültendeki sırayı belirler.
// Firestore'da sistem/bulten belgesine { ligler: [203, 39, ...] } yazarak değiştirilebilir.
const VARSAYILAN_LIGLER = [
  2, 3, 848,            // Şampiyonlar Ligi, Avrupa Ligi, Konferans Ligi
  203, 204, 206,        // Süper Lig, 1. Lig, Türkiye Kupası
  39, 40, 45, 48,       // Premier League, Championship, FA Cup, League Cup
  140, 143,             // La Liga, Copa del Rey
  135, 137,             // Serie A, Coppa Italia
  78, 81,               // Bundesliga, DFB Pokal
  61, 66,               // Ligue 1, Coupe de France
  88, 94, 144, 179,     // Eredivisie, Primeira Liga, Belçika, İskoçya
  197, 218, 207, 119,   // Yunanistan, Avusturya, İsviçre, Danimarka
  1, 4, 5, 32, 10,      // Dünya Kupası, EURO, Uluslar Ligi, DK Avrupa Elemeleri, Hazırlık
  71, 128, 13,          // Brezilya, Arjantin, Copa Libertadores
  253, 262, 307,        // MLS, Liga MX, Suudi Pro Lig
];

const anahtar = process.env.API_FOOTBALL_KEY;
const hesap = process.env.FIREBASE_SERVICE_ACCOUNT;
if (!anahtar || !hesap) {
  console.error("API_FOOTBALL_KEY ve FIREBASE_SERVICE_ACCOUNT gizli değerleri tanımlı değil.");
  process.exit(1);
}
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(hesap)) });
const db = admin.firestore();

function gunAnahtari(tarih) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SAAT_DILIMI, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(tarih);
}

async function ligleriAl() {
  try {
    const belge = await db.collection("sistem").doc("bulten").get();
    const ligler = belge.exists ? belge.get("ligler") : null;
    if (Array.isArray(ligler) && ligler.length) return ligler.map(Number);
  } catch (e) {
    console.warn("sistem/bulten okunamadı, varsayılan ligler kullanılıyor:", e.message);
  }
  return VARSAYILAN_LIGLER;
}

async function maclariCek(gun) {
  const url = `https://v3.football.api-sports.io/fixtures?date=${gun}&timezone=${encodeURIComponent(SAAT_DILIMI)}`;
  const yanit = await fetch(url, { headers: { "x-apisports-key": anahtar } });
  if (!yanit.ok) throw new Error(`API-Football HTTP ${yanit.status}`);
  const veri = await yanit.json();
  const hatalar = veri.errors && (Array.isArray(veri.errors) ? veri.errors : Object.values(veri.errors));
  if (hatalar && hatalar.length) throw new Error(`API-Football hata: ${JSON.stringify(veri.errors)}`);
  return veri.response || [];
}

function sadelestir(f) {
  return {
    id: f.fixture.id,
    ts: f.fixture.timestamp,
    durum: f.fixture.status.short,
    dk: f.fixture.status.elapsed ?? null,
    ligId: f.league.id,
    lig: f.league.name,
    ligLogo: f.league.logo || "",
    ulke: f.league.country || "",
    ev: f.teams.home.name,
    dep: f.teams.away.name,
    evLogo: f.teams.home.logo || "",
    depLogo: f.teams.away.logo || "",
    gEv: f.goals.home ?? null,
    gDep: f.goals.away ?? null,
  };
}

async function gunuGuncelle(gun, ligler) {
  const ham = await maclariCek(gun);
  const sira = new Map(ligler.map((id, i) => [id, i]));
  const maclar = ham
    .filter((f) => sira.has(f.league.id))
    .map(sadelestir)
    .sort((a, b) => (sira.get(a.ligId) - sira.get(b.ligId)) || (a.ts - b.ts) || (a.id - b.id));
  await db.collection("bulten").doc(gun).set({
    tarih: gun,
    maclar,
    guncellendi: admin.firestore.FieldValue.serverTimestamp(),
  });
  console.log(`bulten/${gun}: ${maclar.length} maç yazıldı (API'den gelen toplam ${ham.length})`);
}

async function eskiMi(gun, sure) {
  const belge = await db.collection("bulten").doc(gun).get();
  const t = belge.exists ? belge.get("guncellendi") : null;
  return !t || Date.now() - t.toMillis() > sure;
}

(async () => {
  const ligler = await ligleriAl();
  const simdi = Date.now();
  const bugun = gunAnahtari(new Date(simdi));
  await gunuGuncelle(bugun, ligler);
  for (const fark of GUN_ARALIGI) {
    const gun = gunAnahtari(new Date(simdi + fark * 864e5));
    if (process.env.HEPSINI_YENILE === "1" || (await eskiMi(gun, yenilemeSuresi(fark)))) {
      try {
        await gunuGuncelle(gun, ligler);
      } catch (e) {
        console.warn(`bulten/${gun} atlandı:`, e.message);
      }
    }
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
