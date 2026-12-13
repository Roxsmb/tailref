# Windows simge deneyi — B9 güvenli kontrol listesi

**Durum:** Beklemede; Windows bilgisayarda uygulanacak.  
**İlgili kayıt:** `docs/BUGS.md` → **B9** (rcedit ile düzenlenen exe renderer'ı çökertiyordu).  
**Amaç:** Exe ve `.tail` simgelerindeki Electron logosunu, renderer çökmesini geri getirmeden düzeltmek.

## Mevcut durum ve kök neden

- `build/icon.ico` ve `build/icon.png` sağlam; TailRef logosu içeriyor.
- `package.json` → `win.signAndEditExecutable: false` bilinçli. rcedit kapalı olduğu için **exe'nin gömülü simgesi Electron'da kalıyor**.
- `build/installer.nsh`, NSIS kısayollarını `resources\icon.ico`ya yönlendiriyor ve `.tail` ProgId'sinin `DefaultIcon` kaydını aynı dosyaya çekiyor; `src/main/main.js` de çalışan pencereye `win.setIcon()` uyguluyor.
- **Portable exe** bu NSIS kısayol telafisinden yararlanmıyor.
- `fileAssociations` içinde `icon` yok. Exe simgesi Electron olduğu için kurulum sonrası `.tail` ilişkilendirmesi NSIS düzeltmesine rağmen eski bir kurulumdan kalan `$appExe,0` kaydını gösterebilir; `customInstall` bunu her kurulumda yeniden yazar.
- Uygulama **içindeki** Kaydet/Tam ekran düğmeleri SVG sprite'tan gelir; bu paket simgesi konusundan ayrıdır. SVG düğmelerde de Electron logosu varsa ayrıca ekran görüntüsüyle varlık yükleme sorunu araştırılmalı.

## 1. Güvenli baseline

1. Windows x64'te temiz repo ve `npm ci`.
2. Mevcut çalışan paketi yedekle:
   ```powershell
   Copy-Item "dist\win-unpacked\TailRef Studio.exe" "dist\win-unpacked\TailRef Studio.exe.bak-b9"
   ```
3. `package.json` içinde `win.signAndEditExecutable`ın `false` olduğunu doğrula. Değer Windows'taki bu deney dışında değiştirilmez.

## 2. rcedit deneyi (önce yalnız `dir`)

1. Yalnız şu değişikliği yap:
   ```json
   "signAndEditExecutable": true
   ```
2. Derle:
   ```powershell
   npm run build:dir
   node scripts/verify-package.js dist/win-unpacked
   ```
3. `dist\win-unpacked\TailRef Studio.exe`yi **bayraksız** başlat.
4. Görev Yöneticisi / Process Explorer ile bir `--type=renderer` süreci olduğunu doğrula. `render-process-gone` / `exitCode -2147483645` görülürse deney hemen başarısızdır.
5. En az üç soğuk açılış yap; bir pano aç, görsel ekle, çizim yap ve 3D paneli aç. Uygulama 10 dakika açık kalsın.

**Geri dönüş:** Renderer doğmuyor veya çöküyorsa `signAndEditExecutable`ı hemen `false` yap, `.bak-b9` exe'sini geri koy ve sonucu B9'a yaz. Bu durumda exe simgesi için rcedit yolu kapatılır.

## 3. Simge kontrolleri

Renderer sağlıklıysa aynı pakette şunları ayrı ayrı işaretle:

- [ ] Explorer'da `TailRef Studio.exe` simgesi TailRef.
- [ ] Çalışan pencere ve görev çubuğu simgesi TailRef.
- [ ] `npm run build:setup` sonrası Start menüsü ve masaüstü kısayolları TailRef.
- [ ] `npm run build:portable` sonrası portable exe simgesi TailRef.
- [ ] Yeni bir `.tail` kaydının Explorer simgesi TailRef.
- [ ] `.tail` dosyasına çift tık uygulamayı doğru panoyla açıyor.
- [ ] Uygulama içi Kaydet/Tam ekran SVG düğmeleri görünüyor (bu ayrı kontrol; exe simgesiyle karıştırma).

Her paket türünden sonra yine `--type=renderer` sürecini ve soğuk açılışı doğrula.

## 4. `.tail` dosya simgesi — uygulanan Windows'a özel çözüm

Global `fileAssociations.icon = "build/icon.ico"` eklenmedi: electron-builder macOS'ta aynı alandan `build/icon.icns` arar; dosya yoksa macOS derlemesi `InvalidConfigurationError` ile düşebilir.

Bunun yerine `build/installer.nsh` → `customInstall` içinde, electron-builder'ın ilişkilendirme kaydından sonra şunlar yapılır:

1. `Software\Classes\TailRef Board\DefaultIcon` değeri `$INSTDIR\resources\icon.ico,0` olarak yazılır.
2. `SHChangeNotify` ile Explorer'ın simge önbelleği yenilenir.

Bu düzeltme yalnız NSIS Setup kurulumunu etkiler; portable exe simgesini değiştirmez. Kurulum sonrası `.tail` simgesi Explorer'da hâlâ Electron görünüyorsa B9'a kayıt düşülür ve önce `DefaultIcon` kaydı ile `resources\icon.ico` varlığı denetlenir.

Gelecekte global alan kullanılacaksa önce `build/icon.icns` üretilip repoya eklenir; ardından Windows, macOS ve Linux paket testlerinin üçü de koşulur.

## 5. Karar ölçütü

- **rcedit'li exe renderer'ı sağlıklı açıyor ve simgeler doğruysa:** Sonuç B9'a kanıtlarıyla yazılır; `signAndEditExecutable=true` ancak bundan sonra değerlendirilebilir.
- **Renderer çöküyorsa:** `false`da kalınır; NSIS kısayol simgesi + `.tail` için Windows'a özel simge kaydı kullanılır. Portable exe simgesi için rcedit dışı çözüm ayrıca tasarlanır.
- Sonuçlar tarih, Windows build numarası, Electron sürümü, exe SHA-256 ve renderer kanıtıyla birlikte `docs/BUGS.md` B9 altına eklenir.
