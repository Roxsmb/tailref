# BUGS — bulunan ve kapatılan kayıtlar

Her kayıt: bulmak (nasıl/nezaman) → köken → düzeltme → kanıt.
Bu dosya kamu okur; dil kısa ve maddelidir.

## 2026-11-07 · Performans turu

### B1 · Simetrik vuruşta canlı önizleme koyulaşırdı (çift ağırlık birikimi)
- **Bulmak:** vuruş-ortası byte-parite probe'u (`scripts/_midstroke-parity.js`)
  sym açıkken `previewSkip`'in hiç ilerlemediğini gösterdi — her kare
  yürüyüşü tüm klonları ağırlık tuvaline TEKRAR basıyordu.
- **Etki:** canlı çizgi her karede koyulaştırırdı; commit baskısı da aynı
  çift birikimi kilitleyebilirdi.
- **Düzeltme:** `36-ink-editor.js` — sim devredeyken her çağrıda ağırlık
  tuvali sıfırlanır, tüm dablar TEK geçişte basılır (`skipDabs=0`).
  Simetrili vuruşlar nadirdir; maliyet önemsiz. (`M5`)
- **Kanıt:** `_midstroke-parity` ORTA·mirrorX **diff=0**; `symmetry-test` 16/16.

### B2 · Dirty-rect kompozitte cephe kayması → vuruş-ortası parite ihlali
- **Bulmak:** M2'den sonra vuruş-ortası byte-parite probe'u sym-off'ta
  `diff=4497..12757` (kanal) raporladı; bbox + örnek pikselle teşhis:
  comp'ta pigment **yok**, ref'te damla var (bölge dışında kalan dablar).
- **Köken:** `28-ink-brush.js` `stableOnly` yolunda dab yürüyüşü son 2
  segmenti işlemez (`segmentLimit = len-2`); yani çağrının yeni bastığı
  dablar nokta listesinin sonunun 2 gerisindedir. Delta bölge "son
  eklenen noktalar"dan açıldığı için bu dablar kutu dışında kalıyordu.
- **Düzeltme:** `36-ink-editor.js` — delta bölge başlangıcı **3 nokta
  geriden** açılır (`dualCompPts - 3`); pencere taşması idempotenttir
  (aynı bölge tekrar kompozit edilir, aynı sonucu verir). (`M2b`)
- **Kanıt:** `_midstroke-parity` ORTA·sym-off **diff=0**, ORTA·mirrorX
  **diff=0**; ayrıca `gates` 8/8, `ink-commit-check` 7/7,
  `live-parity-probe` 5×1.00, `test:ink` 233/233.

### B3 · Ölçek kemikleri (bilgi amaçlı, kapatıldı)
- Minyatür overlay senkronu vuruş sırasında her karede oluyordu → **5 sn**
  kısınlama; koordinat X/Y DOM yazımı karede → **~10 Hz**; vuruş sırasında
  resample kalitesi `medium` (commit aynen, parite korunur).

### B4 · Vuruş sırasında sahne render'ı olay-başına yanardı (düşük donanım)
- **Bulmak:** CDP CPU-throttle simülasyonu — ×4 kısım sahne renderını
  kare-başına koşturunca vuruş kare hızı 17.8→11.8 fps'e düşüyordu;
  biseksiyon deneyleri: render sayısını yarıya indirmek ~2× kazanç,
  tuval bitmap'ini yarıya indirmek sadece ~%20 → darboğaz render
  SIKLIĞI (raster/kompozitör), sahne alanı değil.
- **Düzeltme:** `36-ink-editor.js` `inkEditorLoop` — kare süresi 25 ms'yi
  2 kez aşarsa sahne render'ı alternatif karede bir atlanır (M6);
  imleç halkası ayrı rAF döngüsünde tam hızda; dab birikimi artımlı
  olduğundan atlanan karede iş kaybolmaz.
- **Kanıt:** `_lowend-sweep` ×4: 22.4 fps, ×8: 8.3 fps (önce 11.8/2.7),
  ×1: etkisiz; `_midstroke-parity` ×8'de diff=0; full zincir yeşil.

### B5 — Sahne render'ı vuruş sırasında tüm yüzeyi baştan çiziyordu
- **Bulmak:** M6 sonrası ölçümde ×4 kısıtında render'a ayrılan süre
  hâlâ baskındı; biseksiyon: sahne render'ının maliyeti tam `clearRect`
  + tam `base` blit + önizlemenin her karede fit kutusuna resample'ıydı
  (M2'nin sahne seviyesindeki ikizi).
- **Düzeltme:** `36-ink-editor.js` `inkEditorRender` — M7 sahne
  kirli-kutu kompoziti (kiremit aşama 1): vuruş sırasında yalnızca
  `ui.sceneChip` (değişen önizleme kutusu, M2b pencere kurallarıyla
  üretilir) ekran karşılığı clip edilip bölge içi kompozit yeniden
  yapılır. Güvenceler: yalnız 2D artımlı dual yol chip üretir
  (sym/şekil/smudge/yol-fırçası/GPU/rot≠0 → eski tam yol); fit/offset
  ve katman sırası değişmedikçe devrede; kutu geçersizse tam yola düşer.
  Kiremit aşama 2 (DOM karo ızgarası, Krita kalıbı) ayrı aşamadır.
- **Kanıt:** `_midstroke-parity` ORTA·sym-off ve ORTA·mirrorX
  **diff=0** (`PARITE×8` dahil); `_lowend-sweep` ×4: 63.5 fps,
  ×8: 17.7 fps (B4 sonrası 22.4/8.3), ×1: 84.6 fps; `test:ink` 233/233;
  `ink-commit-check` 7/7 · canlı==commit 0 farklı kanal;
  `gates` 8/8 (build:portable sonrası `PAKET GÜNCEL`).

### B6 — Karo defteri vuruş içinde "boş" karelerle siliniyordu (dilim 3)
- **Bulmak:** kiremit üretimde AÇIK yapıldıktan sonra `_tiles-view-parity`
  A/B fazları tiles=0 dönmeye başladı: chip'i ÖNCEKİ karede tükenmiş,
  yeni dab'ı olmayan kareler (`previewDirty=false` üst kare) tam yola
  düşüyor ve `ui.stroke` dalındaki bayat-silme kuralı taze karo
  defterini dispose ediyordu. `_tile-debug` dökümü: 2 tileFrame çağrısı
  · drawn=6 · takeover wipe=7 — defter her seferinde boştu.
- **Düzeltme:** `36-ink-editor.js` — vuruş başında `ui.tvChipSeen=false`,
  ilk başarılı chip karesinde `true`. Tam yola düşen kare yalnız
  **yapısal** ise (chip karesi hiç görülmedi — GPU/scratch vuruşlar —
  ya da sym açık, rot≠0, anahtar değişimi) defter silinir; "benign"
  kare (chip karesi görülmüş + GPU yok + rot=0 + sym kapalı + anahtar
  aynı) defteri korur — içeriği öteki kareyle aynıdır, karolar güncel.
- **İlgili:** otomatik profil kararı bırakma sonrası hemen
  `setTileSize` ile uygulanıyordu — az önce yakınsanmış taze defteri
  bozuyordu. Karar kaydedilir, SONRAKİ vuruşun başında (ilk kare
  öncesi, vuruşlar-arası nokta) uygulanır.
- **Kanıt:** `_tiles-view-parity` A/B/C diff=0 (karo 4/6/6, maxDelta=0,
  üç koşu istikrarlı); `_midstroke-parity` sym-off+mirrorX diff=0;
  `_lowend-sweep` TV_ON ×1 89.9 / ×4 64.5 fps, ×8 parite biti diff=0;
  `_tiles-view-visual` 3 PNG (on-mid/on-final/off-mid) elle inceleme —
  karo dikişi yok; `run-gates` 9/9 + `test:ink` 233/233.

### B7 · Yeni taban modelde iki arıza: sipsiyah render + patlanmış rig (3D)
- **Bulmak:** kullanıcı Mixamo-rig'li FBX taban modeliyle paneli açtı;
  model düz siyah silüet, poz uygulaması sonrası uzuvlar gövdeye
  çakılmıştı.
- **Köken (iki ayrı kusur):**
  1. **Sipsiyah:** Mixamo FBX ihracatı normal datası yazmamış olabilir.
     Mesh'te `normal` attribute yokken `MeshToonMaterial` ışığı sıfır
     çarpım yapar → malzeme kara kalır (zemin gölgesi pozisyondan
     üretildiği için görünür — tanı yanılması düşük). Tanı:
     `_pose3d-diag-probe` `normal:false` raporladı.
  2. **Patlama:** `applyPose` kayıttaki EKLEM KONUMLARINI (p) koşulsuz
     kopyalıyordu. Farklı rig'den (eski referans iskelet) gelen pozun
     eklem konumları yeni rig'in kemik bağlarına uymaz → uzuvlar
     gövdeye çakılır.
- **Düzeltme:** `SceneGraph.load` FBX yolunda normal eksikse
  `computeVertexNormals` (OBJ yolundaki kuralla aynı);
  `PosingController.applyPose` dönüşleri her zaman, pozisyonları yalnız
  rig imzası aynıysa uygular; `Rig.build` taban konumları da saklar,
  `resetToBase` dönüş + konumu birlikte toparlar.
- **Kanıt:** `_pose3d-diag-probe` sonrası `normal:true`, şotta açık gri
  toon gölgelendirme; `_pose3d-base-probe` patlanma senaryosu — farklı
  rig + `p:[0,0,0]` poza `eklemKayma: 0`, kasıtlı sıfırlama sonrası
  `resetToBase` ile `resetPozKayip: 0`.

### B8 · Lineart silüette bloklu siyah dilimler (3D)
- **Bulmak:** kullanıcı pozu görüntüledi; karakter silüet boyunca
  çokgen, bloklu siyah kara dilimler (`facet` görünüm) taşıyordu;
  T-poz'a alındıktan sonra bile geri geliyordu.
- **Köken:** `_pose3d-lineart-probe` aynı yakın kamerada lineart
  AÇIK/KAPALI şotları nokta-atış ayıkladı: KAPALI şotta gövde pürüzsüz
  → sorunu `OutlineEffect` taşıyordu. Effect'in
  `calculateOutline` formülü silüet adımını **vec4'ü (z+w dahil)
  normalize** ediyordu; perspektifteki `w` farkı yönü bozup kontrol
  dışına taşan dilimlere yol açıyordu. (İkincil: Mixamo FBX non-indexed
  geometri + yüz-başına normal, facet'e katkı yapar — konum-weld ile
  yumuşatıldı.)
- **Düzeltme:** `vendor/OutlineEffect.js` formülü NDC'ye taşındı:
  `d = pos.xy/pos.w − pos2.xy/pos2.w`, 2D normalize, `dl>1e-7`
  korunması (NaN koruması) ve `pos.xy + dir*thickness*pos.w` — ekran
  kesri incecik ve sabit. Ayrıca `SceneGraph.weldVertexNormals`
  (konum-weld) FBX/OBJ yollarına eklendi.
- **Kanıt:** `_pose3d-lineart-probe` — ON şotunda ince düzgün kenar
  çizgisi, hilaller yok; OFF şotu yine pürüzsüz. `weldVertexNormals`
  FBX yolunda çağrılıyor (kod zinciri).

### Bilinen açık (bilinçli)
- GPU önizleme yeniden bağlama (madde 6) ayrı oturuma bırakıldı — yüksek risk.

## 2026-11-25 · Paketli exe renderer çökmesi (Windows)

### B9 · Paketlenmiş uygulama hiç açılmıyordu: renderer süreci doğar doğmaz ölüyordu
- **Bulmak:** Kurulu 1.4.4 (`%LOCALAPPDATA%\TailRefStudioTest`) saatlerce
  sorunsuz çalıştıktan sonra açılmamaya başladı. Süreç ağacı yalnızca
  `main + gpu-process + utility`; `renderer` hiç doğmuyor,
  `MainWindowHandle=0`, stdout'ta `Renderer process crashed` ×4.
  `render-process-gone` → `{"reason":"crashed","exitCode":-2147483645}`
  (0x80000003 = `STATUS_BREAKPOINT`, yani Chromium `CHECK`'i).
  `--no-sandbox` ile pencere açılıyordu (geçici çare olarak kullanıldı).
- **Köken:** exe'nin kendisi. Aynı klasör, aynı `resources`, aynı kod:
  `TailRef Studio.exe` (electron-builder'ın rcedit + fuse adımından geçmiş
  hâli) → renderer ölür; aynı dizine **ham `electron.exe`** konunca → sayfa
  yüklenir (`did-finish-load`). Yani hata uygulama kodunda, ayarlarda veya
  kullanıcı verisinde değil; **paketleme sonrası exe düzenlemesinde**.
  Elenenler: manifest silindi → düzelmedi. 5 fuse tek tek denendi →
  `enableCookieEncryption` ve `onlyLoadAppFromAsar` tek başına çökme
  tetikliyor, ama hepsi stock değerine çevrilmiş paketli exe de çöküyor
  ⇒ asıl kırılma rcedit'in yazdığı kaynak bölümünde (ikon/sürüm/asar damgası).
- **Düzeltme (kullanıcı makinesi, geçici):** kurulu klasördeki
  `TailRef Studio.exe` ham Electron 45.4.1 çalıştırıcısıyla değiştirildi
  (yedek: `TailRef Studio.exe.bak-fuses`). Uygulama bayraksız, sandbox açık
  hâlde normal açılıyor. Bedeli: exe simgesi/sürüm bilgisi ve exe fuse'ları.
- **Düzeltme (yayın, 1.4.5):** `package.json` → `win.signAndEditExecutable:
  false`; `electronFuses.enableCookieEncryption: false`,
  `electronFuses.onlyLoadAppFromAsar: false`. Her build'den sonra doğrula:
  `dist/win-unpacked` exe'si bayraksız açılmalı, `--type=renderer` süreci
  görünmeli; görünmüyorsa `--no-sandbox` ile karşılaştır.
- **Kanıt:** ham exe + aynı `app.asar` → `renderer` + `did-finish-load`;
  paketli exe → `render-process-gone` ×2, `exitCode -2147483645`;
  `--no-sandbox` → pencere açılır.
- **Not:** exe dosyası değişmedi (24.11 21:13 tarihli); aynı exe saatler önce
  çalışıyordu ⇒ tetikleyen ortam değişikliği (25.11 14:18 Windows Update
  indirmeleri, 15:19 GPU Tweak III çökmesi). Kesin ortam tetikleyicisi
  kanıtlanmadı; kalıcı çözüm exe düzenlemesini kaldırmak.

- **Test reconciliation:** `tests/security-static-test.js`, mevcut güvenlik
  zayıflamasını yok saymaz ve `false` değerleri `true` kabul etmez. B9'da
  belgelenen Windows istisnasını yalnız **mevcut `onlyLoadAppFromAsar=false` +
  `enableCookieEncryption=false` + `win.signAndEditExecutable=false`**,
  kalıcı B9 kaydı ve packaged Windows renderer/`--type=renderer` doğrulama
  gereksinimi birlikte varsa kabul eder. Source-dev (`npm start`, `npm test`)
  ile electron-builder packaged production akışı ayrıdır. Bu saf Node testi,
  Windows renderer startup'ını kendisi kanıtlamaz; `gates`/`gates:full`
  yeşili, B9'daki packaged Windows smoke testinin yerini tutmaz. Hiçbir
  kullanıcı verisi, cookie veya `.tail` formatı migration'ı yapılmaz.
  1.4.6'da B9 çözüldüğü için test artık istisna kabul etmez; üç değer de
  `true` olmalıdır.

- **Windows simge düzeltmesi (1.4.6):** NSIS `customInstall`, Start menüsü/masaüstü kısayollarını, görev çubuğu AUMID'sini, `DisplayIcon` değerini ve `.tail` ProgId'sinin `DefaultIcon` kaydını `resources\icon.ico`ya bağlar; `SHChangeNotify` ile Explorer yenilenir. Exe'nin gömülü simgesi ve portable exe simgesi B9 nedeniyle Electron'da kalır. Güvenli rcedit deneyi [`WINDOWS_ICON_TEST.md`](WINDOWS_ICON_TEST.md) içinde; `win.signAndEditExecutable` bu kontrol listesi Windows'ta tamamlanmadan değiştirilmez.

- **Çözüm (1.4.6, 2026-12-13):** B9'un kök nedeni doğrulandı: rcedit'in
  yazdığı kaynak bölümü (ikon/sürüm/asar damgası) bu Windows yapısında
  renderer'ı düşürüyordu; fuse'lar tek başına suçlu değildi. Deney Windows 11
  (10.0.26300) üzerinde `build/icon.ico` ile `signAndEditExecutable:true` ve
  üç fuse birden açılarak (`enableCookieEncryption:true`,
  `onlyLoadAppFromAsar:true`) tekrarlandı: `dist/win-unpacked/TailRef Studio.exe`
  bayraksız açıldı, `--type=renderer` süreci göründü, pencere 12 sn sonra
  yanıt veriyordu ve `render-process-gone` yoktu. Exe'den çıkarılan 256×256
  simge TailRef tilkisiydi. Bu nedenle 1.4.5 istisnası kaldırıldı:
  `signAndEditExecutable:true` ve tüm fuse'lar güvenli değerlerinde. 1.4.6
  Setup ve Portable paketleri aynı sürüm altında bu düzeltmeyle yeniden
  üretildi; hem exe hem portable simgesi artık TailRef. Ayrıntılı kontrol
  listesi ve kanıt: [`WINDOWS_ICON_TEST.md`](WINDOWS_ICON_TEST.md).

## 2026-12-04 · 3D posing kararlılığı ve performansı

### B10 · Rig sürüklerken sıçrıyor/katlanıyor, uzuvlar gövdeye giriyordu
- **Kökenler:** ilk tıklamadan sonra her `pointermove` iki kez IK
  çalıştırıyordu; kol/bacak CCD'si her olayda önceki poz üstüne
  çözüyordu; bel zinciri hedefi mutlak alıp göğsü çekiyordu; dirsek/diz
  halkası rotate modunda eklemi serbest katlıyordu; `pointercancel`
  sürükleme oturumunu kapatmıyordu.
- **Düzeltme:** iki kemikli kol/bacak için kapalı-form IK, bel için
  sürükleme başlangıcından mutlak dağıtılmış bükülme, eksik/kopuk
  zincirlerin IK'ya alınmaması, pole halkalarının daima pole yolu,
  FK kemiklerinin öteleme yerine otomatik rotate yolu ve
  `pointercancel`/capture kaybı temizliği.
- **Kanıt:** `tests/pose3d-torture.js` 17/17; 24 tur rastgele sürükleme
  sonrası NaN/bozuk quaternion/çöken zincir = 0. `tests/pose3d-matrix.js`
  48/48; aynı hedef ikinci kez uygulandığında poz değişmiyor, ters
  hareket başlangıca birebir dönüyor; skin index/weight verisi normalize.

### B11 · 3D sürükleme/kamera hareketinde gereksiz GPU/CPU yükü
- **Kökenler:** varsayılan görünümde bile composer + grade pass çalışıyor,
  AO/DoF yardımcı hedefleri tam çözünürlükte, gölge aynı görsel karede
  birden fazla pass'te yeniden üretiliyor, panel kapalıyken render
  zamanlayıcıları sürüyordu, capture her yardımcı pass'te composer'ı
  yeniden boyutlandırıyordu.
- **Düzeltme:** efekt yokken doğrudan render yolu, grade yalnız ihtiyaçta,
  AO/DoF yarı ölçek, gölge görsel kare başına bir kez, panel gizliyken
  render durdurma, capture'da yalnız beauty composer dokunuyor,
  DPI/kalite seviyeleri ayrıştı.
- **Kanıt:** `tests/pose3d-smoke.js` 110/110; model/churn testinde GPU
  geometri/doku sayısı sabit; kapatma sonrası kaynaklar tabana dönüyor.

## 2026-12-08 — Windows'ta dosya bırakınca sessizce hiçbir şey olmuyordu

### B12 — MIME'ı boş gelen görseller ve çözülemeyen dosyalar sessizce eleniyordu
- **Bulmak:** Windows'ta `Input.dispatchDragEvent` ile gerçek dosya yolu
  bırakıldı. Tuvale PNG/JPG/WebP/GIF/AVIF/TIFF/BMP/JXL/ICO normal ekleniyor;
  ancak Windows'un MIME üretmediği uzantılar (ör. `.heic`) ve içeriği
  çözülemeyen dosyalar ne öğe ekliyor ne de uyarı gösteriyordu.
  `addFiles` filtresi `f.type && f.type.startsWith('image/')` olduğu için
  tipi boş dosyalar `decodeImage`'a hiç ulaşmıyordu; decode hatası da
  yalnızca `console.warn` idi. iPhone HEIC fotoğrafları bu yüzden
  "attım, hiçbir şey olmadı" davranışı gösteriyordu.
- **Düzeltme:** Tipi boş dosyalar da decode denenir (tarayıcı içeriği
  sniff eder); hiçbiri eklenemezse `These files could not be added...`
  uyarısı gösterilir. Uyarı 9 dile eklendi ve `01c-locale-data.js`
  yeniden üretildi.
- **Kanıt:** Aynı CDP drop probunda `.heic` (MIME boş) artık ekleniyor;
  çözülemeyen SVG'de uyarı çıkıyor. `gates:pure` 31/31, `gates:full`
  86/86 yeşil; paketli exe sandbox açık/bayraksız 5/5 ve `launch-smoke`
  6/6 geçti.
- **Kalan kapsam:** Bırakma yalnızca `#stage` üzerinde çalışır; üst çubuk
  veya yüzen panel üzerine bırakılan dosya hâlâ sessiz no-op'tur. Bu bir
  ürün/etkileşim kararıdır; global drop yakalayıcı `.tail`, fırça ve
  katman sürükleme yollarını ezmemek için bilinçli olarak eklenmedi.

## 2026-12-11 — Video referansları: poster ve paketli medya araçları

### B13 — FLV'de ilk kare posteri boş kalıyor, paketli sürümde ffprobe bulunamıyordu
- **Kökenler:** Poster komutu her zaman `-ss 0` içeriyordu. İlk video
  zaman damgası 25 ms olan FLV akışında ffmpeg sıfır kare yazmasına rağmen
  0 ile çıkıyor; `_ensurePoster` da boş çıktıyı başarı sayabiliyordu. Ayrıca
  sınırlı aralıklı FLV/MPEG YUV verisi yeni ffmpeg sürümlerinde MJPEG
  kodlayıcı tarafından "non full-range YUV" nedeniyle reddediliyordu.
  Video özelliğinin ilk taslağı ffprobe'u yalnız geliştirme makinesindeki
  PATH'ten buluyordu; paketli uygulamada doğrulama yapılamayacağı için hiçbir
  video içe aktarılamıyordu.
- **Düzeltme:** Varsayılan ilk-kare posterinde seek atlanır; pozitif poster
  konumlarında seek korunur. JPEG çıktısı tam aralıklı `yuvj420p` olarak
  sabitlenir. `ffmpeg-static` ve `@ffprobe-installer/ffprobe` üretim
  bağımlılığıdır; ikililer `app.asar.unpacked` altından, yalnız ana süreçte,
  shell olmadan çalışır. Paket denetimi iki aracın varlığını ve PE/ELF/Mach-O
  biçimini doğrular.
- **Kanıt:** ffmpeg/ffprobe ile üretilmiş bir saniyelik sentetik kliplerin
  10 kapsayıcısı (MP4, M4V, MOV, WebM, MKV, AVI, WMV, FLV, MPEG, 3GP) için
  magic-byte algılama, içe aktarma, H.264/yuv420p/AAC proxy ve poster yeşil.
  Linux unpacked pakette native MP4 ve MKV proxy playback/seek dahil 23/23
  Electron kontrolü geçti; `npm run test:package` her iki aracı da ELF
  olarak doğruladı.
- **Kalan sınır:** Bu kayıt Linux paketini kanıtlar; Windows ve macOS
  ikilileri kendi platform paketlerinde aynı `verify-package` denetiminden
  geçmelidir. Sistem ffmpeg'i artık gerekli değildir.

### B14 — Video import/proxy oturum yarışları ve çevrimdışı Flatpak bağımlılığı
- **Kökenler:** Başarısız yeniden içe aktarım mevcut hash kaynağını silebiliyor,
  bozuk manifest sessizce boş kütüphaneye düşüyor ve undo/redo sırasında tamamlanan
  import ayrılmış öğe nesnesine yazıyordu. Proxy invoke yanıtı kapanan oturumdan
  sonra sahipsiz transcode bırakabiliyor; terminal olaylar eski işi yeni oturuma
  uygulayabiliyor; dequeue ile spawn arasındaki iptal ffmpeg'i yine başlatıyor ve
  `error`+`close` çift finalize üretebiliyordu. İlk poster ile seçilen kare de
  bağımsız ffmpeg süreçlerinde son yazanın belirsiz olduğu bir yarışa sahipti.
- **Düzeltme:** Kaynak yalnız yeni ve referanssızsa geri alınır; manifest
  okuma/yazma hataları fail-closed davranır. Import/relink işlemleri item id ve
  operation token kullanır. Playback oturumu proxy bekleme/sonuç ve jobId
  kimliğini doğrular; başlangıç iptali, idempotent finalize ve varlık başına seri
  poster yazımı uygulanır. Poster route `no-store`, byte import önce tür/uzunluk
  denetimi, streamed path import sırasında gerçek 4 GiB sınırı uygular. Board
  export artık poster/aktif kareyi zoom/pan ile çizer; board reset oynatıcıyı
  hemen kapatır. Flatpak için tüm yeni npm tarballs cache'e eklendi ve ffmpeg
  binary ayrı pinned kaynak olarak çevrimdışı açılır.
- **Kanıt:** `tests/video-integration-test.js` 155/155 (reimport koruması,
  manifest yazım hatası, başlangıç iptali, tek finalize, poster sıralaması,
  `no-store`, IPC path sızıntısı ve renderer sözleşmeleri). Geliştirme ve
  Linux paketli Electron video duman testi 26/26; 10 gerçek kapsayıcı için
  import/proxy/poster tekrar yeşil.

## 2026-12-13 — Panel dock kaydırması ve video kullanılabilirliği

### B15 — Geri takılan panelin kaydırması rAF donunca geri gelmiyordu
- **Bulmak:** `panel-window-test` aralıklı olarak `settingsPages.scrollTop`
  değerini 420 yerine 0 okuyordu. `dockScroll` oluşuyordu; ancak
  `handleDetachedPanelClosed` geri yüklemeyi yalnız `requestAnimationFrame`
  zincirinden zamanlıyordu. Wayland/Electron'da rAF durduğunda bağımsız
  zamanlayıcılar da bu zincirin içinde kaldığı için geri yükleme hiç
  çalışmıyordu.
- **Düzeltme:** `17b-panel-dock.js` — restore hemen bir kez uygulanır;
  rAF'a ek olarak 60/120/250 ms bağımsız zamanlayıcılarla tekrarlanır.
  İşlem idempotent olduğundan olası çift çağrılar zararsızdır. Ayrıca
  kapanış tabanı ve hedef değer karşılaştırılır; arada farklı bir kaydırma
  değeri varsa kullanıcı müdahalesi sayılır ve zamanlanmış tekrarlar onu ezmez.
- **Kanıt:** `panel-window-test` art arda üç kez 31/31; `npm run
  gates:full` 88/88 ve `npm run test:package` → `PAKET GÜNCEL`.
  `tests/_qa/ux-edge-probes.js`: rAF=0 geri yükleme, kullanıcı kaydırmasını
  koruma, karışık/tamamen başarısız import özeti ve retry/seek 12/12.
- **Aynı turdaki video UX iyileştirmeleri:** Kartta süre/format rozeti,
  kapalı/açık duruma göre çift-tık/kapat ipucu, seek hedef-zaman baloncuğu,
  hazırlık hatasında "Try again" ve toplu importta tek özet. Yeni metinler
  9 dile eklendi (`MAX_UNTRANSLATED=0` korunur); video torture 116/116.

### B16 — Ard arda video import'u tek video gösteriyordu; oynatıcı seçime bağlıydı
- **Kökenler:** Ayrı ayrı içe aktarılan videolar gerçek boyutlarına göre aynı
  merkeze yerleşiyor, farklı boyutlu kartlar birbirini tamamen örtüyordu;
  kullanıcı yeni videoyu "eklenmemiş" sanıyordu. Denetim çubuğu seçime bağlı
  olduğu için panoda başka bir öğe seçmek veya çizim yapmak oynatmayı
  durduruyor, ikinci çift tık da videoyu yeniden açıyordu. Ayrıca paketlenen
  ffmpeg 6.1.1 açık `-autorotate` bayrağını reddettiğinden proxy gerektiren
  tüm kaplar ve poster üretimi `video-error-transcode` ile düşüyordu.
- **Düzeltme:** Yeni öğe gerçek boyutuyla en yakın boş alana taşınır; tam
  görünür yer yoksa görünüm tüm öğeleri sığdıracak şekilde ölçeklenir. Kullanıcı
  bekleyen kartı taşıdıysa otomatik yerleştirme ona dokunmaz. Denetimler
  videonun alt kenarına yerleşen YouTube tarzı katmana dönüştü; oynatırken
  2,4 sn sonra kaybolur, fare videoya gelince geri gelir. Oynatma seçimden
  bağımsızdır; ikinci çift tık veya Esc kapatır. `-autorotate` kaldırıldı
  (varsayılan açık), dönüş meta verisi korunur.
- **Kanıt:** `video-torture` 116/116, `ux-edge-probes` 12/12,
  `video-integration-test` 156/156, paketli Windows proxy/poster smoke 7/7.
  Üç gerçek video art arda tek tek içe aktarıldı: 0 örtüşme, görünüm %74'e
  sığdı. `npm test` 26/26, `npm run gates` 33/33, `gates:full` 88/88.

### B17 — Tek decoder sınırı, sıkışık video ayarları ve kareyi panoya alma eksikliği
- **Kökenler:** Oynatıcı bilinçli olarak tek decoder'a kilitliydi; ikinci videoyu
  açmak birincisini kapatıyordu, bu yüzden iki kareyi yan yana karşılaştırmak
  imkânsızdı. Taşma menüsü tek sütunda üst üste yığılmış, etiketsiz ve dar bir
  panel açıyordu. Geçerli kareyi panoya görsel olarak alma yolu yoktu; poster
  değiştirme tek kare eylemiydi ve kaynak videoyu değiştiriyordu.
- **Düzeltme:** `videoState.sessions` öğe kimliği → oturum eşlemesine geçildi;
  `videoState.active` artık çubuğu ve klavyeyi sahiplenen odaklı oturum. Aynı
  anda en fazla `VIDEO_MAX_SESSIONS = 6` decoder açılır; sınır aşılırsa en eski
  odaklanan oturum kapatılır ve kullanıcıya bildirilir. Çubuk, rozetler ve
  ilerleme odaklı oturuma göre çizilir; diğer videolar oynamaya devam eder.
  Proxy işi ve IPC yanıtları oturum kimliğiyle korunur; aynı kaynağı bekleyen
  başka bir canlı oturum varsa kapanan oturum transkodu iptal etmez. Ayarlar
  paneli Oynatma/Görünüm/Kare bölümlerine ayrıldı; hız seçimi, segmentli kare
  adımı, döngü çipi, zoom kontrolleri, poster ve yeni kare eylemi gruplandı;
  üst kenara yakın paneller çubuğun altına açılır; ana araç çubuğunun
  (`#barDock`) altına girecek paneller de aşağı açılır ve kısa pencerelerde
  yükseklikleri kırpılır. Yeni `#videoAddFrame`
  eylemi `/__media/` videosundan `canvas.drawImage()` ile kareyi PNG `File`
  yapar, `addFiles()` ile panoya ekler ve görseli kaynak videonun sağına
  hizalar; poster eylemi ayrı kalır.
- **Kanıt:** `video-torture` 131/131 (üç eşzamanlı decoder, odak devri, 7.
  videoda LRU tahliyesi, kare yakalama, görünür alana kaydırma ve dar/üst
  konumda ana araç çubuğunun altında kalan ayarlar paneli sondaları dahil),
  `ux-edge-probes` 12/12, `video-integration-test` 164/164, `npm test` 26/26.
