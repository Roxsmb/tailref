# Video torture / bug-hunt raporu — 2026-12-13

## Koşu

```powershell
node tests/_qa/video-torture.js
```

- Windows 11, Node 26, Electron 45.4.1, paketli ffmpeg/ffprobe 6.1.1.
- Gerçek Electron, gerçek ffmpeg/ffprobe, taze `userData` profili.
- Sonuç: **131/131, 0 kırmızı**.
- Betik zincir dışı QA probudur (`tests/_qa/video-torture.js`); 88 kapılık zincirin parçası değildir.
- İlk Windows koşusunda 11 kırmızı çıktı. Kök neden ürün kodundaydı: paketlenen ffmpeg 6.1.1 açık `-autorotate` bayrağını reddediyor, bu yüzden proxy gerektiren tüm container'lar ve poster üretimi `video-error-transcode` ile düşüyordu. Bayrak kaldırıldı (autorotate varsayılan açık); ardından 116/116 geçti.
- Dönüş doğrulaması: `-display_rotation 90` ile varsayılan çıktı **240×320**, `-noautorotate` ile **320×240**. Yani bayrağın kaldırılması telefon/MOV dönüşünü kapatmıyor.

## Kapsam

- **10 gerçek container:** MP4, M4V, MOV, WebM, MKV, AVI, WMV, FLV, MPEG, 3GP. Her biri ayrı SHA-256 media kimliğiyle import edildi.
- **Native yol:** MP4/M4V/MOV H.264+AAC, WebM VP9+Opus; `usingProxy=false`, `readyState>=2`, oynatma ilerlemesi.
- **Proxy yol:** MKV/AVI/WMV/FLV/MPEG/3GP; H.264/AAC proxy ile oynatma.
- **Kontroller:** play/pause, frame ileri/geri, hız, ses, mute, loop, zoom, pointer ile pan, fit/reset.
- **Oturum yarışları:** 4 tur × 10 video hızlı aç/kapat; tüm oturumların kapanması, `src` ve kontrol çubuğu temizliği.
- **Çoklu oturum:** Üç video aynı anda açıldı; üç decoder birlikte ilerledi, çubuk son odaklanan videoyu izledi, odaklı oynatıcı kapanınca diğerleri oynamaya devam etti. LRU üst sınırı (6) ve en eski oturumun tahliyesi ayrıca ölçüldü.
- **Proxy kuyruğu:** 5 büyük MKV; olay aralıklarından ölçülen maksimum eşzamanlı transcode **2**. İptal UI durumu ve `Media/tmp` içinde yarım dosya kalmaması.
- **Toplu yük:** 24 benzersiz video; DOM/video elementi/pending/import token tutarlılığı, toplu duplicate/delete/undo/redo, heap gözlemi.
- **Bozuk girişler:** metin `.mp4`, audio-only `.mp4`, kesik `.webm`, olmayan path, `.wmv` uzantılı MP4 içeriği (magic-byte üstün).
- **Undo/redo yarışı:** Import placeholder'ı `undo` ile kaldırılıp `redo` ile geri getirilirken importun doğru asset ile tamamlanması; redo için bekleyen diğer import sonuçlarının korunması.
- **Aktif oynatma:** Oynatırken duplicate, aktif videoyu silme, decoder/src/bar temizliği ve undo.
- **Pano değiştirme:** Proxy hazırlanırken yeni pano; player kapanır, öğe taşınmaz, eski panoda proxy yeniden hazırlanır/oynar.
- **HTTP/poster/relink:** Range isteğinde `206` ve `Content-Range`, mevcut kareden poster, poster yanıtında `no-store`, kopan kaynağı relink ile yeni asset'e bağlama.
- **Kare yakalama:** Geçerli kare PNG olarak panoya ayrı görsel eklendi; kaynak videonun sağına hizalandı ve seçim paneliyle çakışmadan görünür alana kaydırıldı.
- **Kalıcılık:** Zoom/pan/hız/ses/mute/loop reload sonrası korunur; playback position korunmaz.
- **Export:** Video export canvas üretir; `.tail` payload'ı video içerir fakat ham filesystem path içermez.
- **Eski kayıt:** Pending placeholder açılışta düşer; bozuk zoom/pan/hız/ses/mute/loop değerleri güvenli aralıklara çekilir.
- **Temizlik:** Son durumda aktif player, video elementi, import token'ı ve pending öğe kalmaz; yakalanmamış sayfa hatası yok.

## UX genişletmesi (2026-12-13)

Bu turda kullanıcı kolaylığına yönelik küçük iyileştirmeler de aynı betikle doğrulandı:

- Kartta süre + container rozeti (`0:01:00 · MP4`) ve kapalı/açık duruma göre çift-tık/kapat ipucu.
- Seek üzerinde hedef zamanı gösteren baloncuk; `pointerleave` ile kapanma.
- Hazırlık hatasında **Try again** düğmesi; oynatıcıyı kapatıp yeniden açma.
- Toplu importta toast yağmuru yerine tek özet (`2 videos added`); tek dosya hatasında ayrıntılı mesaj korunur.
- YouTube tarzı katman: denetimler videonun alt kenarında, ilerleme çubuğu en altta; oynarken 2,4 sn sonra kayboluyor ve videoya gelince geri geliyor. Ayarlar açıkken kaybolmuyor.
- Çift tıklama oynatmayı başlatıyor; ikinci çift tıklama veya Esc yalnız odaklı oynatıcıyı kapatıyor. Seçimi temizlemek, başka öğe seçmek ve çoğaltmak oynatmayı durdurmuyor. Aynı anda en fazla altı video oynuyor.
- Yeniden tasarlanan ayarlar paneli Oynatma/Görünüm/Kare bölümlerine ayrıldı; segmentli kare adımı, hız seçimi, döngü çipi, zoom ve poster/kare eylemleri tek yerde. Üst kenara yakınken panel çubuğun altına açılıyor; ana araç çubuğunun (`#barDock`) altına girecek konumlarda da aşağı açılıyor, dar videoda sol kenara hizalanıyor ve kısa pencerelerde yüksekliği kırpılıyor.
- **Geçerli kareyi panoya ekle** eylemi PNG görsel üretip videonun sağına yerleştiriyor; poster değiştirme eylemi ayrı kalıyor.
- Üç gerçek video (Nyan Cat, Terry Davis, 3D texture) art arda tek tek içe aktarıldı: **0 örtüşme**; gerçek boyutlar 640×360, 727×409 ve 854×480, görünüm 74%'e sığdırıldı.
- Sonuç: **131/131, 0 kırmızı**.

## Paketli uygulama (Windows)

`node tests/_qa/packaged-video-smoke.js` → **7/7, 0 kırmızı**:

- `dist/win-unpacked/TailRef Studio.exe` izole profilde açıldı; MKV içe aktarıldı.
- `usingProxy=true`, `readyState=4`, `videoWidth=320`; proxy oynatması ilerledi.
- Proxy yolu `/__media/proxy/<sha256>` üzerinden servis edildi.
- `/__media/poster/<sha256>` **200** ve `image/jpeg` döndürdü.
- Yakalanmamış renderer hatası yok.

Bu koşu, asar içindeki `ffmpeg-static` yolunun `app.asar.unpacked` altına çözüldüğünü ve paketli ikilinin gerçekten dönüştürme yapabildiğini doğrular.

## Notlar

- `videoState.importResults` içinde redo için bekleyen sonuçlar bulunması tasarım gereğidir; ölçüt, yarış öğesinin sonucunun tüketilmesidir.
- Renderer longtask gözleminde 500 ms üzeri kayıt görülmedi.
- Windows paketinde ffmpeg/ffprobe yolu, proxy ve poster yukarıdaki paketli smoke ile doğrulandı; macOS DMG üzerinde aynı koşu CI'da yapılmalı.
