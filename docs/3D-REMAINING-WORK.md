# TailRef 3D — kalan iş listesi (profesyonel/sade deneyim)

Bu liste kullanıcının “bu eksikleri unutma” kararıyla saklandı. Mevcut oturumda
eklenen sade kontrolcü modu, HUD etiketi, poz arama, kısa rehber, tek karakter
açılışı ve çakışma düzenlemeleri bu listeyi **kapatmıyor**; aşağıdakiler kalır.

## Öncelik 1 — Sonraki sprint

- [x] **Sayısal pozlama**: seçili kemik için X/Y/Z konum ve dönüş değerleri
      sayısal alanlarla, uygula/geri al ile düzenlenebilsin.
- [x] **Simetri / mirror pose**: sol pozu sağa ve sağı sola kopyala.
- [x] **Tek kemik sıfırlama**: yalnız seçili eklemi bind-pose'a döndür; tüm
      karakteri reset etmeden küçük hatayı düzelt.
- [x] **Görünür Undo / Redo düğmeleri**: klavye çalışıyor; kullanıcıya
      görünür iki düğme ve geçmiş durumu göster.
- [x] **Fine / coarse dragging**: ince vs serbest hareket ayrımı (örn. Ctrl/
      Shift) ve kameradan bağımsız öngörülebilir hareket.
- [x] **Drag threshold**: küçük tıklama poz değiştirmeyecek; gerçek sürükleme
      algılandıktan sonra hareket ve history push başlayacak.

## Ayrı büyük modül

- [x] **Weight painting kaldırıldı**: kullanıcı talebiyle pozlama kapsamı;
      mevcut FBX skin-weight verisi korunur/normalize edilir, kaynak model
      değiştirilmez. Modelleme aracı eklenmedi.

## Sonraki performans / profesyonellik işleri

- [x] **InstancedMesh**: “Tüm kemikler” modunda kontrolcü başına iki draw call
      yerine tek shared geometry + iki InstancedMesh; render-layer proxy'ler,
      scale/visibility, instanceColor ve disposal. Toplam maliyet ≤2 draw call.
- [x] **Opsiyonel snap**: açı snap, grid snap, yerel/dünya snap.
- [x] **Poz thumbnail'ı**: kayıtlı pozlara küçük önizleme; isim + arama
      kalıyor.
- [x] **Özel karakter importı**: kullanıcı talebiyle şimdilik hariç;
      bu sprintte özel FBX/OBJ importı eklenmedi.
- [x] **Gerçek performans profili**: `scripts/profile-pose3d.js`, before/after
      ayrı worktree, bu makinede FPS/frame p95, CPU render p95, long-task,
      GPU resource counts + `WEBGL_memory_info`, Chromium sayaçları;
      `docs/3D-PERFORMANCE-PROFILE.md`. GPU byte API bu koşuda desteklenmedi,
      uydurulmadı; kaynak sızıntısı testleri ayrı.
- [x] **İlk açılış ipuçları**: Kız + Erkek varsayılan görünür, çakışma önleme;
      ayrıca basit/tüm kemikler modu ipucu.

## Kapatılanlar (kalan liste değildir)

- Basit ~15 eklem ↔ Tüm kemikler 65+parmak modu
- Tutulan eklemi HUD'da gösterme
- Poz kütüphanesi araması
- Rehberi ilk 3 adım + “Daha fazla” yapmak
- Kız + Erkek varsayılan görünür açılış ve karakter çakışmasını önlemek
- IK/rig kararlılığı, pointer-cancel, undo/redo testleri ve render kaynak
      temizliği

Kaynak: kullanıcı UX eksikleri tartışması + mevcut kodun 3D denetimi.
