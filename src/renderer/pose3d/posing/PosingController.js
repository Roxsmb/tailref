import * as THREE from '../../vendor/three.module.js';
import { cleanName } from '../util/helpers.js';

const HANDLE_RENDER_LAYER = 6;

/* Kemik seçimi, controller halkaları, FK/IK ve poz geçmişi. */
export class PosingController {
  constructor({ viewport, rig, gizmo, history, controllerScale = 0.15, visible = true }) {
    this.viewport = viewport;
    this.rig = rig;
    this.gizmo = gizmo;
    this.history = history;
    this.scene = viewport.scene;
    this.camera = viewport.camera;
    this.canvas = viewport.canvas;
    this.controllerScale = controllerScale;
    this.visible = visible;
    this.dragThreshold = 0.002;
    /* Kontrolcü ayrıntısı: 'simple' = yalnız ana eklemler (yeni kullanıcı
       için sade), 'all' = parmak/alt kemikler dahil her kemik. */
    this.detail = localStorage.getItem('tailref-3d-handle-detail') === 'all' ? 'all' : 'simple';
    this.handles = [];
    this.dragged = null;
    this._dragBefore = null;
    this._dragSession = null;
    this._poseTween = null;

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    /* Sürüklenen halkanın adı HUD'da gösterilir (hangi eklemi tuttun?). */
    this.onSelectionChange = null;
    this.selectedLabel = null;
    /* Sıcak kare yolunda kontrolcü başına yeni Vector3/Quaternion üretme. */
    this._followPosition = new THREE.Vector3();
    this._followQuaternion = new THREE.Quaternion();
    /* Tüm kemikler modu: gizmo/raycast için proxy'ler kalır, render yalnız
       iki InstancedMesh'tir (dolu + siyah kenar = iki draw call). */
    this._instanceGeometry = null;
    this._instancedFill = null;
    this._instancedOutline = null;
    this._instanceCount = 0;
    this._instanceMatrix = new THREE.Matrix4();
    this._instanceScale = new THREE.Vector3();
    this._instanceColor = new THREE.Color();
    this.raycaster.layers.enableAll();

    this._onPointerDown = event => this.handlePointerDown(event);
    this.canvas.addEventListener('pointerdown', this._onPointerDown);

    this._onObjectChange = object => this.handleObjectChange(object);
    this._onDragging = value => this.handleDragging(value);

    this._offFollow = viewport.onFrame(() => this.followBones());
    this._offTween = viewport.onFrame(() => this.tickPoseTween());
  }

  /* Mevcut rig için halka controller'ları üretir. */
  buildHandles(size) {
    this.clearHandles();
    const scale = size.y;
    /* Tüm controller'lar aynı boyutta: elde/parmakta farklı çaplar kafa karıştırıyordu. */
    const radius = scale * 0.0045;

    this.rig.rules.forEach(rule => {
      const bone = this.rig.findBone(rule.keys);
      if (!bone) return;
      let chain = null;
      if (rule.chainKeys) {
        const candidate = rule.chainKeys.map(keys => this.rig.findBone(keys));
        /* Eksik/yanlış eşleşen bir kemiği filter(Boolean) ile atlamak
           kopuk zincirleri IK'ya veriyordu. Zincir tam ve doğrudan
           ebeveyn→çocuk ise etkin; aksi hâlde güvenli FK kontrolüne düş. */
        if (candidate.every(Boolean) && this.isDirectChain(candidate)) chain = candidate;
      }
      const pole = chain && rule.poleKeys ? this.rig.findBone(rule.poleKeys) : null;
      this.addHandle({
        bone, label: rule.label, chain, pole, color: rule.color, radius, renderOrder: 20,
      });
    });

    // Parmak tabanları.
    this.rig.bones.forEach(bone => {
      const name = cleanName(bone.name);
      const side = name.includes('right') ? 'R' : (name.includes('left') ? 'L' : '');
      if (!side) return;
      const finger = this.rig.fingerNames.find(([key]) => name.includes(key));
      if (!finger) return;
      if (this.detail !== 'all') return;
      this.addHandle({
        bone, label: `${finger[1]} ${side}`, color: side === 'R' ? 0xff7fb5 : 0xffc56b,
        radius, renderOrder: 21, finger: true,
      });
    });

    if (this.detail === 'all') {
      // Özel controller'ı olmayan her kemik.
      this.rig.bones.forEach(bone => {
        if (this.handles.some(handle => handle.userData.bone === bone)) return;
        const name = cleanName(bone.name);
        const side = name.includes('right') ? 'R' : (name.includes('left') ? 'L' : '');
        this.addHandle({
          bone, label: bone.name, color: side === 'R' ? 0xff8ab8 : (side === 'L' ? 0x72d6ff : 0xb8a6ff),
          radius, renderOrder: 19, generic: true,
        });
      });
    }

    this.buildInstanceRendering();
    return this.handles;
  }

  /* Basit / tüm kemikler modu. Basit modda parmak ve yardımcı kemik
     halkaları gizlenir; yeni kullanıcı 15 civarı ana eklemle çalışır. */
  setDetail(detail, { persist = true } = {}) {
    this.detail = detail === 'all' ? 'all' : 'simple';
    if (persist) {
      try { localStorage.setItem('tailref-3d-handle-detail', this.detail); } catch { /* sessiz */ }
    }
    return this.rebuild();
  }

  rebuild() {
    if (!this.rig?.root) return this.handles;
    const box = new THREE.Box3().setFromObject(this.rig.root);
    const size = box.getSize(new THREE.Vector3());
    const attached = this.gizmo?.object || null;
    this.buildHandles(size);
    if (attached) {
      const replacement = this.handles.find(h => h.userData.bone === attached.userData?.bone);
      if (replacement) this.gizmo.attach(replacement);
      else this.gizmo.detach();
    }
    this.viewport.invalidate();
    return this.handles;
  }

  isDirectChain(chain) {
    return Array.isArray(chain) && chain.length >= 2 && chain.every((bone, index) =>
      index === 0 || bone.parent === chain[index - 1]);
  }

  /* Yalnız gövde kökü öteleme ile taşınabilir. Uzuv/baş/parmak kemiklerini
     ötelemek skin ağırlıklarını germek demektir; bunlar FK döndürmede kalır. */
  isRootBone(bone) {
    return /(hips|pelvis|hip)/.test(cleanName(bone?.name));
  }

  addHandle({ bone, label, chain = null, pole = null, color, radius, renderOrder, finger = false, generic = false }) {
    const handle = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 16, 10),
      new THREE.MeshBasicMaterial({ color, depthTest: false, depthWrite: false, transparent: true, opacity: 0.95 })
    );
    handle.scale.setScalar(this.controllerScale);
    handle.renderOrder = renderOrder;
    handle.visible = this.visible;
    /* Sıkı çerçeve: nokta beyaz gövde/koyu arka planda kaybolmasın.
       Aynı küre %25 büyük, siyah ve arkada — nokta çevresine siluet
       çizgisi çizer (lineart mantığının ucuz formu). */
    const edge = new THREE.Mesh(
      handle.geometry,
      new THREE.MeshBasicMaterial({ color: 0x10141a, depthTest: false, depthWrite: false, transparent: true, opacity: 0.9 })
    );
    edge.scale.setScalar(1.25);
    edge.renderOrder = renderOrder - 1;
    /* Görünürlük ebeveynden izlensin: setVisible ile tekrar açıldığında
       kenar tali bayrağı takılı kalıp kaybolmasın. */
    handle.add(edge);
    handle.userData = {
      bone, label, chain, pole,
      offset: new THREE.Vector3(), target: null,
      finger, generic, edge, radius, color,
    };
    if (this.detail === 'all') {
      /* Renderer bu proxy'leri görmez; instancing katmanı çizer. */
      handle.layers.set(HANDLE_RENDER_LAYER);
      edge.layers.set(HANDLE_RENDER_LAYER);
    }
    handle.position.copy(bone.getWorldPosition(new THREE.Vector3()));
    this.scene.add(handle);
    this.handles.push(handle);
    return handle;
  }

  /* Advanced mode render helper'ları. Proxy'ler hiç render edilmez. */
  buildInstanceRendering() {
    this.clearInstanceRendering();
    if (this.detail !== 'all' || !this.handles.length) return;
    const count = this.handles.length;
    this._instanceGeometry = new THREE.SphereGeometry(1, 16, 10);
    this._instancedFill = new THREE.InstancedMesh(
      this._instanceGeometry,
      new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false, transparent: true, opacity: 0.95 }),
      count,
    );
    this._instancedOutline = new THREE.InstancedMesh(
      this._instanceGeometry,
      new THREE.MeshBasicMaterial({ color: 0x10141a, depthTest: false, depthWrite: false, transparent: true, opacity: 0.9 }),
      count,
    );
    this._instancedFill.name = 'poseControllerInstancedFill';
    this._instancedOutline.name = 'poseControllerInstancedOutline';
    this._instancedFill.frustumCulled = false;
    this._instancedOutline.frustumCulled = false;
    this._instancedFill.renderOrder = 20;
    this._instancedOutline.renderOrder = 19;
    this._instancedFill.visible = this.visible;
    this._instancedOutline.visible = this.visible;
    this._instanceCount = count;
    this._instancedFill.userData.poseController = true;
    this._instancedOutline.userData.poseController = true;
    this.scene.add(this._instancedOutline, this._instancedFill);
    this.syncInstances();
  }

  clearInstanceRendering() {
    [this._instancedFill, this._instancedOutline].forEach(mesh => {
      if (!mesh) return;
      this.scene.remove(mesh);
      mesh.dispose?.();
      mesh.material?.dispose?.();
    });
    this._instanceGeometry?.dispose?.();
    this._instancedFill = null;
    this._instancedOutline = null;
    this._instanceGeometry = null;
    this._instanceCount = 0;
  }

  syncInstances() {
    if (!this._instancedFill || !this._instancedOutline) return;
    const count = Math.min(this._instanceCount, this.handles.length);
    for (let i = 0; i < count; i++) {
      const handle = this.handles[i];
      const radius = handle.userData.radius || 0.01;
      const visible = this.visible && handle.visible;
      this._instanceScale.setScalar((visible ? handle.scale.x : 0) * radius);
      this._instanceMatrix.compose(handle.position, handle.quaternion, this._instanceScale);
      this._instancedFill.setMatrixAt(i, this._instanceMatrix);
      this._instanceScale.setScalar((visible ? handle.scale.x : 0) * radius * 1.25);
      this._instanceMatrix.compose(handle.position, handle.quaternion, this._instanceScale);
      this._instancedOutline.setMatrixAt(i, this._instanceMatrix);
      this._instanceColor.setHex(handle.userData.color || 0xffffff);
      this._instancedFill.setColorAt(i, this._instanceColor);
    }
    this._instancedFill.count = count;
    this._instancedOutline.count = count;
    this._instancedFill.instanceMatrix.needsUpdate = true;
    this._instancedOutline.instanceMatrix.needsUpdate = true;
    if (this._instancedFill.instanceColor) this._instancedFill.instanceColor.needsUpdate = true;
  }

  clearHandles() {
    /* Etkin karakter değişince eski karakterin halkaları gider; kopmuş
       gizmo referansı kalmayacağı için ayrık olağanüstü durum kapatılır. */
    this._dragBefore = null;
    this._dragSession = null;
    if (this.gizmo?.object) this.gizmo.detach();
    this.clearInstanceRendering();
    this.handles.forEach(handle => {
      this.scene.remove(handle);
      /* Kenar (siluet) ayrı materyal kullanır; yalnız ana materyali
         bırakmak karakter değişiminde GPU materyali sızdırıyordu.
         Geometri iki mesh'te ortak: tek dispose yeterli. */
      handle.userData?.edge?.material?.dispose?.();
      handle.geometry.dispose();
      handle.material.dispose();
    });
    this.handles = [];
  }

  setVisible(visible) {
    this.visible = visible;
    this.handles.forEach(handle => { handle.visible = visible; });
    if (this._instancedFill) this._instancedFill.visible = visible;
    if (this._instancedOutline) this._instancedOutline.visible = visible;
    this.syncInstances();
    if (!visible) {
      /* Sürükleme ortasında gizlenme (panel kapanışı / karakter değişimi)
         yarım kalan hareketi kaydetmeden _dragBefore'ı takılı bırakıyordu. */
      if (this._dragBefore) this.handleDragging(false);
      this.gizmo.detach();
    }
  }

  setScale(scale) {
    this.controllerScale = scale;
    this.handles.forEach(handle => handle.scale.setScalar(scale));
    this.syncInstances();
  }

  followBones() {
    this.handles.forEach(handle => {
      /* Kontrolcü boyutu her karede sabitlenir: ölçekleme gizmosu (R)
         tutamacı şişirip "kontrolcünün kendisi büyüyor" regresyonunu
         bırakıyordu; kaydırıcı (#poseControllerSize) yegane kaynak. */
      if (Math.abs(handle.scale.x - this.controllerScale) > 1e-6) {
        handle.scale.setScalar(this.controllerScale);
      }
      if (this.gizmo.object === handle && this.gizmo.dragging) return;

      const world = handle.userData.bone.getWorldPosition(this._followPosition);
      handle.position.copy(world);
      if (handle.userData.offset) handle.position.add(handle.userData.offset);
      if (this.gizmo.object === handle) this.syncHandleRotation(handle);
    });
    this.syncInstances();
  }

  /* Controller'ın dünya rotasyonunu halkaya kopyalar. TransformControls
     local modda gizmo eksenlerini ve sürükleme matematiğini bu quaternion
     üzerinden kurar. */
  syncHandleRotation(handle) {
    const bone = handle?.userData?.bone;
    if (!bone) return;
    handle.quaternion.copy(bone.getWorldQuaternion(this._followQuaternion));
  }

  setPointer(event) {
    const rect = this.canvas.getBoundingClientRect();
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
  }

  pick(event) {
    this.setPointer(event);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.syncInstances();
    if (!this.visible) return null;
    const hits = this.raycaster.intersectObjects(this.handles, false);
    return hits.find(hit => this.handles.includes(hit.object) && hit.object.visible) || null;
  }

  handlePointerDown(event) {
    if (event.altKey) return;
    const hit = this.pick(event);
    if (!hit) {
      if (!this.gizmo.object) this.gizmo.detach();
      return;
    }
    const handle = hit.object;
    const data = handle.userData;
    const isPoleHandle = this.handles.some(item => item.userData.pole === data.bone);
    /* Dirsek/diz halkası her zaman pole sürüklemesidir; rotate modundan
       kalmışsa bile buraya alınmaz, yoksa eklem kendi ekseninde katlanır.
       Diğer kök olmayan FK kemikleri translate modunda otomatik rotate olur. */
    let autoMode = null;
    if (!data.chain && isPoleHandle) autoMode = 'translate';
    else if (this.gizmo.mode === 'translate' && !data.chain
      && data.bone && !this.isRootBone(data.bone)) {
      autoMode = 'rotate';
    }
    if (autoMode && this.gizmo.mode !== autoMode) {
      this.gizmo.setMode(autoMode);
      window.dispatchEvent(new CustomEvent('tailref-pose3d-gizmo-mode', {
        detail: { mode: autoMode, automatic: true },
      }));
    }
    this.gizmo.attach(handle);
    /* Tutulan eklemi HUD'da göster (kullanıcı nereyi döndürüyor?). */
    this.selectedLabel = data.label || data.bone?.name || null;
    try { this.onSelectionChange?.(this.selectedLabel); } catch { /* HUD kırılmasın */ }
    /* Her modda halkayı kemiğin dünya rotasyonuna hizala: local gizmo
       eksenleri (X/Y/Z whatever the controller points) doğru olsun. */
    this.syncHandleRotation(handle);
    /* İLK SÜRÜKLEME KAYBOLUYORDU: TransformControls kendi pointerdown'ını
       bizden ÖNCE kaydettiği için ilk basışta henüz bir halka bağlı
       değildi (this.object === undefined) ve olayı yutuyordu; kullanıcı
       ikinci tıklamaya kadar hiçbir şey yapamıyordu. Bağlama tamamlandıktan
       sonra aynı olayı ilet — böylece tek tıkla sürükleme başlar. */
    this.forwardPointerToGizmo(event);
    return handle;
  }

  /* İlk pointerdown'ı TransformControls'e yeniden ilet. Kendi DOM
     dinleyicisi bizden ÖNCE çalışır: halka henüz bağlı olmadığı için
     sürüklemeyi başlatamaz ama pointer capture ile pointermove/up
     dinleyicilerini ZATEN kurar. Burada yalnız down'ı tamamlıyoruz;
     move/up için ikinci bir dinleyici eklemek her hareketi iki kez
     uygulayıp rig'in sıçramasına ve gereksiz CPU yüküne yol açar. */
  forwardPointerToGizmo(event) {
    const controls = this.gizmo?.controls;
    if (!controls || typeof controls.pointerHover !== 'function' || typeof controls.pointerDown !== 'function') return;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const ndc = ev => ({
      x: ((ev.clientX - rect.left) / rect.width) * 2 - 1,
      y: -((ev.clientY - rect.top) / rect.height) * 2 + 1,
      button: ev.button ?? 0,
    });
    const pointer = ndc(event);
    /* Gizmo eksenleri bu karede taşınmadı: matrisleri tazelemeden
       pointerHover ışını bayat konumdaki picker'ı arar.
       (r170'te updateMatrixWorld TransformControls üzerinde yok; yardımcı
        kökte tanımlı — varlığını kontrol et.) */
    if (typeof controls.updateMatrixWorld === 'function') controls.updateMatrixWorld();
    controls.pointerHover(pointer);
    if (!controls.axis) {
      /* Halkanın tam ortasına basılınca ışın hiçbir eksene değmiyordu
         (rotate gizmosunda merkez picker yok): varsayılan eksen ver.
         Rotate → görüş ekseni 'E' (ekran düzleminde öteleme), diğer
         modlarda serbest 'XYZ'. */
      controls.axis = controls.mode === 'rotate' ? 'E' : 'XYZ';
    }
    controls.pointerDown(pointer);
    /* pointermove/up bu sırada TransformControls'un kendi DOM
       dinleyicileri tarafından işlenir; burada ikinci kez iletilmez. */
  }

  beginDrag(handle) {
    if (this._dragSession?.handle === handle) return;
    this._poseTween = null;
    this._dragBefore = this.rig.snapshot();
    this._dragSession = {
      handle,
      handlePosition: handle?.getWorldPosition(new THREE.Vector3()) || new THREE.Vector3(),
      handleQuaternion: handle?.quaternion.clone() || new THREE.Quaternion(),
      started: false,
      /* Aynı sürüklemedeki her pointermove başlangıç pozundan çözülür.
         Böylece aynı hedef iki kez gelirse poz değişmez, geri hareket
         birebir başlangıç noktasına döner ve IK geçmiş hatalarını biriktirmez. */
      entries: this.rig.bones.map(bone => ({
        bone, p: bone.position.clone(), q: bone.quaternion.clone(),
      })),
    };
  }

  restoreDragBaseline() {
    const session = this._dragSession;
    if (!session) return;
    session.entries.forEach(({ bone, p, q }) => {
      bone.position.copy(p);
      bone.quaternion.copy(q);
    });
    this.rig.root?.updateMatrixWorld(true);
  }

  handleDragging(active) {
    if (active) {
      this.beginDrag(this.gizmo.object);
      return;
    }
    if (this._dragBefore) {
      const after = this.rig.snapshot();
      if (!this.samePose(this._dragBefore, after)) this.history.push(this._dragBefore);
    }
    this._dragBefore = null;
    this._dragSession = null;
  }

  resolveChainTarget(data, chain) {
    const target = data.target.clone();
    const session = this._dragSession;
    const end = chain[chain.length - 1];
    /* El/ayakta halka zaten uç efektördür. Bel halkası ise zincirin
       ortasındadır: imlecin DELTASINI zincir ucuna uygula; yoksa göğüs
       imlece doğru çekilip omurga ilk harekette sıçrar. */
    if (!session || end === data.bone) return target;
    const delta = target.sub(session.handlePosition);
    return end.getWorldPosition(new THREE.Vector3()).add(delta);
  }

  handleObjectChange(object) {
    if (!object) return;
    const data = object.userData;

    /* Ölçekleme gizmosu kemiklere uygulanamaz: tutamacı şişiren "kontrolcü
       kendisi büyüyor" regresyonu buydu (R tuşu, 12 Kasım). Kemik boyutu
       iskelet ölçeğiyle sabittir; kontrolcü boyutu kaydırıcıyla değişir. */
    if (this.gizmo.mode === 'scale') return;

    if (this.gizmo.dragging && this._dragSession?.handle !== object) this.beginDrag(object);
    const session = this._dragSession?.handle === object ? this._dragSession : null;
    if (session) {
      /* Küçük jitter/tıklama poz değiştirmesin. Gerçek drag eşiği
         aşılana kadar hem rig hem handle başlangıçta kalır. */
      const moved = object.position.distanceTo(session.handlePosition);
      const rotated = 1 - Math.abs(object.quaternion.dot(session.handleQuaternion));
      if (!session.started && moved < this.dragThreshold && rotated < 1e-6) {
        object.position.copy(session.handlePosition);
        object.quaternion.copy(session.handleQuaternion);
        return;
      }
      session.started = true;
      this.restoreDragBaseline();
    }
    data.target = object.position.clone();

    if (this.gizmo.mode === 'rotate') {
      /* Zincirli halkada (el/ayak/baş) hedef kemik zincirin SONUDUR ve
         halkanın kendi kemiğiyle aynıdır. Bel/omurga zincirinde SON
         kemik göğüstür: bel halkasını tutup döndüren kullanıcı göğsünün
         dönmesini görüyordu ("bel saçma sapan dönüyor"). Halkanın KENDİ
         kemiğini döndür (el/ayakta davranış değişmez). */
      const targetBone = data.bone || (data.chain && data.chain[data.chain.length - 1]);
      if (!targetBone) return;
      const quaternion = object.quaternion.clone();
      if (targetBone.parent) {
        quaternion.premultiply(targetBone.parent.getWorldQuaternion(new THREE.Quaternion()).invert());
      }
      targetBone.quaternion.copy(quaternion).normalize();
      this.rig.root?.updateMatrixWorld(true);
      this.viewport.invalidate();
      return;
    }

    if (data.chain) {
      const chainTarget = this.resolveChainTarget(data, data.chain);
      if (data.pole) {
        this.solveIK(data.chain, chainTarget, data.pole.getWorldPosition(new THREE.Vector3()));
      } else {
        /* Pole'u olmayan zincirler (bel/omurga): CCD her eklemi ayrı
           ayrı hedefe çevirip omurgayı ZİKZAK yapıyordu. Bunun yerine
           toplam yön değişimini eklemlere ağırlıklı dağıt — doğal yay. */
        this.bendChain(data.chain, chainTarget);
      }
    } else {
      const limb = this.handles.find(handle => handle.userData.pole === data.bone);
      if (limb?.userData.chain) {
        /* Pole sürüklenirken uç efektör (el/ayak) sürüklemenin
           başlangıcındaki yerinde sabit kalır. Eski limb.userData.target
           önceki hareketten kalma bayat bir hedef olabildiği için kol
           kendiliğinden eski pozuna sıçrıyordu. */
        const chain = limb.userData.chain;
        const fixedEnd = chain[chain.length - 1].getWorldPosition(new THREE.Vector3());
        this.solveIK(chain, fixedEnd, data.target);
      } else if (data.bone.parent && this.isRootBone(data.bone)) {
        /* Kök gövde taşınabilir; diğer kemikler pointerdown'da otomatik
           rotate moduna geçer. Bu koruma doğrudan API çağrıları içindir. */
        const local = data.bone.parent.worldToLocal(data.target.clone());
        data.bone.position.copy(local);
      }
    }
    this.viewport.invalidate();
  }

  samePose(a, b) {
    return a.length === b.length && a.every((entry, index) =>
      entry.p.distanceTo(b[index].p) < 0.0001 &&
      1 - Math.abs(entry.q.dot(b[index].q)) < 0.0001);
  }

  undo() {
    if (!this.history.canUndo) return false;
    this._poseTween = null;
    /* Sürükleme sırasında Ctrl+Z: yarım kalan hareketin başlangıç anlık
       görüntüsü pointerup'ta ikinci bir geçmiş maddesi yazmasın. */
    this._dragBefore = null;
    this._dragSession = null;
    this.rig.restore(this.history.undo(this.rig.snapshot()));
    this.viewport.invalidate();
    return true;
  }

  redo() {
    if (!this.history.canRedo) return false;
    this._poseTween = null;
    this._dragBefore = null;
    this._dragSession = null;
    this.rig.restore(this.history.redo(this.rig.snapshot()));
    this.viewport.invalidate();
    return true;
  }

  /* --- Poz kütüphanesi (P3) --- */

  /* Mevcut duruşu kütüphaneye yazılabilir kayda çevirir. */
  capturePose(name) {
    const id = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
      ? crypto.randomUUID()
      : `pose-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return {
      id,
      name: String(name || '').trim() || 'Pose',
      createdAt: Date.now(),
      rigSignature: this.rig.signature,
      bones: this.rig.snapshotJSON(),
    };
  }

  /* Kayıtlı pozu uygular. animate=false testler ve toplu işler için.
     Güven kuralı: DÖNÜŞLER (q) her zaman uygulanır; EKLEM KONUMLARI (p)
     yalnızca poz bu rig'e AİTSE uygulanır (rig imzası eşsizse). Farklı
     rig'in eklem konumları bu rig'in kemik bağlarına uymaz → uzuvlar
     gövdeye çakılır (yeni Mixamo taban model olayında görüldü). */
  applyPose(pose, { animate = true } = {}) {
    if (!pose || !Array.isArray(pose.bones)) return { ok: false, reason: 'invalid', matched: 0, changed: false };
    const sameRig = !!pose.rigSignature && pose.rigSignature === this.rig.signature;
    const targets = pose.bones
      .map(entry => {
        const bone = this.rig.resolveBone(entry);
        if (!bone) return null;
        return {
          bone,
          /* Aynı rig'den gelen konum da onaylanır: tabandan sapmışsa
             (bozuk/yabancı kayıt) konum uygulanmaz — dönüş uygulanır,
             konum tabanda bırakılır. */
          p: sameRig ? this.rig.safeBasePosition(bone, entry.p) : null,
          q: new THREE.Quaternion().fromArray(entry.q || [0, 0, 0, 1]),
        };
      })
      .filter(Boolean);
    if (!targets.length) return { ok: false, reason: 'rig-mismatch', matched: 0, changed: false, mismatch: true };

    const mismatch = !!pose.rigSignature && !sameRig;
    const changed = targets.some(({ bone, p, q }) =>
      (p && bone.position.distanceTo(p) > 1e-4) || 1 - Math.abs(bone.quaternion.dot(q)) > 1e-4);
    if (!changed) {
      this.viewport.invalidate();
      return { ok: true, matched: targets.length, changed: false, mismatch };
    }

    this._dragBefore = null;
    this._dragSession = null;
    this.history.push(this.rig.snapshot());
    this._poseTween = null;
    if (animate) {
      this._poseTween = {
        start: performance.now(),
        duration: 180,
        items: targets.map(({ bone, p, q }) => ({
          bone, p, q, fromP: bone.position.clone(), fromQ: bone.quaternion.clone(),
        })),
      };
    } else {
      this.applyEntries(targets);
    }
    this.viewport.invalidate();
    return { ok: true, matched: targets.length, changed: true, mismatch };
  }

  applyEntries(targets) {
    targets.forEach(({ bone, p, q }) => {
      if (p) bone.position.copy(p);
      bone.quaternion.copy(q);
    });
    this.rig.root?.updateMatrixWorld(true);
    this.viewport.invalidate();
  }

  tickPoseTween() {
    if (!this._poseTween) return;
    const tween = this._poseTween;
    const t = Math.min(1, (performance.now() - tween.start) / tween.duration);
    const eased = 1 - Math.pow(1 - t, 3);
    tween.items.forEach(item => {
      if (item.p) item.bone.position.lerpVectors(item.fromP, item.p, eased);
      item.bone.quaternion.copy(item.fromQ).slerp(item.q, eased);
    });
    this.rig.root?.updateMatrixWorld(true);
    this.viewport.invalidate();
    if (t >= 1) this._poseTween = null;
  }

  /* Temel duruşlar: 't-pose' | 'a-pose'. Geri alınabilir tek adım üretir. */
  resetTo(kind = 't-pose') {
    const before = this.rig.snapshot();
    this._dragBefore = null;
    this._dragSession = null;
    this._poseTween = null;
    const ok = kind === 'a-pose' ? this.rig.toAPose() : this.rig.toTPose();
    this.rig.root?.updateMatrixWorld(true);
    const changed = !this.samePose(before, this.rig.snapshot());
    if (changed) this.history.push(before);
    this.viewport.invalidate();
    return { ok, changed };
  }

  /* ⟲ Sıfırla: bind duruşuna dön — dönüşler + ezilmiş eklem konumları. */
  resetBase() {
    const before = this.rig.snapshot();
    this._dragBefore = null;
    this._dragSession = null;
    this._poseTween = null;
    this.rig.resetToBase();
    this.rig.root?.updateMatrixWorld(true);
    const changed = !this.samePose(before, this.rig.snapshot());
    if (changed) this.history.push(before);
    this.viewport.invalidate();
    return { ok: true, changed };
  }

  /* Tek kemik bind-pose reset. Diğer eklemlere dokunmaz; history tutar. */
  resetSelected() {
    const object = this.gizmo?.object;
    const bone = object?.userData?.bone;
    if (!bone) return { ok: false, changed: false };
    const before = this.rig.snapshot();
    const baseRotation = this.rig.baseRotations.get(bone.uuid);
    const basePosition = this.rig.basePositions.get(bone.uuid);
    if (baseRotation) {
      /* Rig baseRotations Euler saklar; quaternion.copy(Euler) w'yi NaN yapardı. */
      bone.rotation.copy(baseRotation);
      bone.quaternion.setFromEuler(bone.rotation).normalize();
    }
    if (basePosition) bone.position.copy(basePosition);
    this.rig.root?.updateMatrixWorld(true);
    const changed = !this.samePose(before, this.rig.snapshot());
    if (changed) this.history.push(before);
    this.viewport.invalidate();
    return { ok: true, changed };
  }

  /* Sayısal düzenleme için history push. */
  pushHistory() {
    this.history.push(this.rig.snapshot());
    this.viewport.invalidate();
  }

  /* Sürekli sürükleme hissini kontrol et. `controls.sensitivity`
     GizmoManager ile ayarlanır; burada drag threshold yönetilir. */
  setDragThreshold(value) {
    this.dragThreshold = Math.max(0, Number(value) || 0);
  }

  /* 2–3 kemikli zincir için FABRIK benzeri çözücü (mevcut davranış korunur). */
  /* --- Doğal yay bükülme (bel/omurga gibi pole'suz zincirler) ---
     CCD bu zincirlerde her eklemi bağımsız hedefe çevirir; omurga
     zikzak yapar ("saçma sapan dönüyor", ağırlık boyaması bozuk görünür).
     Burada toplam yön değişimi tek bir dönüş ekseni etrafında, eklemlere
     sin falloff ile dağıtılır: düz zincir düz yay kalır. */
  bendChain(chain, target) {
    if (!chain || chain.length < 2 || !this.rig.root) return;
    const root = chain[0];
    const end = chain[chain.length - 1];
    this.rig.root.updateMatrixWorld(true);

    const start = root.getWorldPosition(new THREE.Vector3());
    const endPos = end.getWorldPosition(new THREE.Vector3());
    const current = endPos.clone().sub(start);
    const reach = this.chainReach(chain);
    const wanted = target.clone().sub(start);
    if (current.length() < 1e-6 || wanted.length() < 1e-6) return;
    if (wanted.length() > reach * 0.985) wanted.setLength(reach * 0.985);

    const bend = new THREE.Quaternion().setFromUnitVectors(current.normalize(), wanted.normalize());
    const angle = 2 * Math.acos(Math.min(1, Math.abs(bend.w)));
    const axis = new THREE.Vector3(bend.x, bend.y, bend.z);
    if (!axis.lengthSq()) return; /* hedef zaten yönde: bükme yok */
    axis.normalize();

    /* Eklem sayısı ve ağırlıklar: ortada en çok uçta en az bükülme
       (sin falloff — omurganın doğal eğrisi). */
    const joints = chain.slice(0, -1); /* döndürülecek eklemler */
    const n = joints.length;
    const weights = joints.map((_, i) => Math.sin((Math.PI * (i + 1)) / (n + 1)));
    const total = weights.reduce((a, b) => a + b, 0) || 1;

    joints.forEach((joint, i) => {
      const share = (angle * weights[i]) / total;
      /* Eklem başına üst sınır: tek eklemin aşırı bükülmesi gizli zikzak. */
      const MAX_JOINT = 0.9; /* ~52° */
      const step = Math.min(share, MAX_JOINT);
      const worldQuat = joint.getWorldQuaternion(new THREE.Quaternion());
      worldQuat.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, step));
      if (joint.parent) {
        worldQuat.premultiply(joint.parent.getWorldQuaternion(new THREE.Quaternion()).invert());
      }
      joint.quaternion.copy(worldQuat).normalize();
      this.rig.root.updateMatrixWorld(true);
    });
    this.viewport.invalidate();
  }

  /* Zincirin toplam uzunluğu (dünya uzayında). */
  chainReach(chain) {
    let reach = 0;
    for (let i = 0; i < chain.length - 1; i++) {
      reach += chain[i].getWorldPosition(new THREE.Vector3())
        .distanceTo(chain[i + 1].getWorldPosition(new THREE.Vector3()));
    }
    return reach;
  }

  solveIK(chain, target, poleTarget = null) {
    if (!chain || !this.rig.root || !target) return null;
    const end = chain[chain.length - 1];
    if (!end || chain.length < 2) return null;
    if (chain.length === 3 && this.isDirectChain(chain)) {
      return this.solveTwoBoneIK(chain, target, poleTarget);
    }
    return this.solveCCD(chain, target, poleTarget);
  }

  /* İki kemikli uzuvlar için kapalı-form IK. Eski CCD her pointermove'da
     10 tur × kemik × tüm sahne matrisi güncelliyor ve pole'u tekrar tekrar
     uyguluyordu. Analitik çözüm iki rotasyonda aynı hedefe ulaşır; kemik
     uzunluklarını korur, aşırı uzamayı engeller ve pole düzlemini sabit tutar. */
  solveTwoBoneIK(chain, target, poleTarget = null) {
    const [upper, lower, end] = chain;
    this.rig.root.updateMatrixWorld(true);

    const start = upper.getWorldPosition(new THREE.Vector3());
    const middle = lower.getWorldPosition(new THREE.Vector3());
    const currentEnd = end.getWorldPosition(new THREE.Vector3());
    const upperLength = start.distanceTo(middle);
    const lowerLength = middle.distanceTo(currentEnd);
    const totalLength = upperLength + lowerLength;
    if (!(upperLength > 1e-7 && lowerLength > 1e-7)) return null;
    if (currentEnd.distanceTo(target) < 1e-7
      && (!poleTarget || poleTarget.distanceTo(middle) < 1e-7)) return target;

    const maxReach = totalLength * 0.995;
    const minReach = Math.min(maxReach, Math.max(
      Math.abs(upperLength - lowerLength) * 1.001,
      totalLength * 0.38,
    ));
    const direction = target.clone().sub(start);
    if (direction.lengthSq() < 1e-12) direction.copy(currentEnd).sub(start);
    if (direction.lengthSq() < 1e-12) return null;
    direction.normalize();
    const distance = THREE.MathUtils.clamp(target.distanceTo(start), minReach, maxReach);
    const safeTarget = start.clone().addScaledVector(direction, distance);

    /* Hedef düzlemi: pole'un eksen etrafındaki bileşeni. Pole yoksa veya
       tam uzanmış zincirde sıfırsa önce mevcut bükülme düzlemini koru. */
    const projectBend = origin => {
      const value = origin.clone().sub(start);
      value.addScaledVector(direction, -value.dot(direction));
      return value;
    };
    let bendDirection = projectBend(poleTarget || middle);
    if (bendDirection.lengthSq() < 1e-10) bendDirection = projectBend(middle);
    if (bendDirection.lengthSq() < 1e-10) {
      const name = cleanName(upper.name);
      /* Düz T-pozunda ilk bükülme için anatomik varsayılan: dizler öne,
         dirsekler arkaya. Sonraki hareketlerde pole düzlemi korunur. */
      bendDirection.set(0, 0, /(upleg|thigh|shin|calf)/.test(name) ? 1 : -1);
      bendDirection.addScaledVector(direction, -bendDirection.dot(direction));
    }
    if (bendDirection.lengthSq() < 1e-10) bendDirection.set(0, 1, 0)
      .addScaledVector(direction, -direction.y);
    if (bendDirection.lengthSq() < 1e-10) bendDirection.set(1, 0, 0)
      .addScaledVector(direction, -direction.x);
    bendDirection.normalize();

    const cosAngle = THREE.MathUtils.clamp(
      (upperLength * upperLength + distance * distance - lowerLength * lowerLength)
        / (2 * upperLength * distance),
      -1, 1,
    );
    const along = upperLength * cosAngle;
    const height = Math.sqrt(Math.max(0, upperLength * upperLength - along * along));
    const desiredMiddle = start.clone()
      .addScaledVector(direction, along)
      .addScaledVector(bendDirection, height);

    this.rotateBoneTowards(upper, middle.clone().sub(start), desiredMiddle.clone().sub(start));
    this.rig.root.updateMatrixWorld(true);
    const solvedMiddle = lower.getWorldPosition(new THREE.Vector3());
    const solvedEnd = end.getWorldPosition(new THREE.Vector3());
    this.rotateBoneTowards(lower, solvedEnd.sub(solvedMiddle), safeTarget.clone().sub(solvedMiddle));
    this.rig.root.updateMatrixWorld(true);
    /* Teşhis: testler ve teşhis paneli çözümün güvenli aralığa uyup
       uymadığını doğrudan görebilsin. */
    const finalEnd = end.getWorldPosition(new THREE.Vector3());
    this.lastSolve = {
      chain: chain.map(bone => bone.name),
      target: safeTarget.toArray(),
      targetDistance: start.distanceTo(safeTarget),
      achievedDistance: start.distanceTo(finalEnd),
      upperLength,
      lowerLength,
    };
    this.viewport.invalidate();
    return safeTarget;
  }

  rotateBoneTowards(bone, from, to) {
    if (!bone || from.lengthSq() < 1e-12 || to.lengthSq() < 1e-12) return false;
    const delta = new THREE.Quaternion().setFromUnitVectors(from.normalize(), to.normalize());
    const world = bone.getWorldQuaternion(new THREE.Quaternion()).premultiply(delta);
    if (bone.parent) world.premultiply(bone.parent.getWorldQuaternion(new THREE.Quaternion()).invert());
    bone.quaternion.copy(world).normalize();
    return true;
  }

  /* Standart dışı zincirler için sınırlı CCD geri dönüşü. Ana kol/bacak
     yolu yukarıdaki analitik çözümü kullanır. */
  solveCCD(chain, target, poleTarget = null) {
    const end = chain[chain.length - 1];
    this.rig.root.updateMatrixWorld(true);
    const start = chain[0].getWorldPosition(new THREE.Vector3());
    const reach = this.chainReach(chain);
    if (!(reach > 1e-7)) return null;
    const safeTarget = target.clone();
    if (target.distanceTo(start) > reach * 0.985) {
      safeTarget.copy(start).add(target.clone().sub(start).normalize().multiplyScalar(reach * 0.985));
    }

    for (let iteration = 0; iteration < 6; iteration++) {
      for (let i = chain.length - 2; i >= 0; i--) {
        const joint = chain[i];
        const jointPos = joint.getWorldPosition(new THREE.Vector3());
        const endPos = end.getWorldPosition(new THREE.Vector3());
        this.rotateBoneTowards(joint, endPos.sub(jointPos), safeTarget.clone().sub(jointPos));
        this.rig.root.updateMatrixWorld(true);
      }
      if (end.getWorldPosition(new THREE.Vector3()).distanceTo(safeTarget) < 0.005) break;
    }
    if (poleTarget && chain.length >= 3) this.applyPole(chain, poleTarget);
    this.viewport.invalidate();
    return safeTarget;
  }

  /* --- Simetri ---

     Basit eklem eşleme + ayna. Tam anatomik simetri custom riglerde
     denetlenmeli, ama standart Mixamo adları için doğru çalışır. */
  mirrorName(name) {
    return String(name || '')
      .replace(/left/gi, '__SIDE__')
      .replace(/right/gi, 'left')
      .replace(/__SIDE__/g, 'right')
      .replace(/\.L\b/g, '.__RIGHT_TMP__')
      .replace(/\.R\b/g, '.L')
      .replace(/\.__RIGHT_TMP__/g, '.R')
      .replace(/_L\b/g, '__RIGHT_TMP__')
      .replace(/_R\b/g, '_L')
      .replace(/__RIGHT_TMP__/g, '_R');
  }

  mirrorPose(source = 'left') {
    const fromLeft = source !== 'right';
    const before = this.rig.snapshot();
    const context = this._mirrorContext();
    let changed = false;
    this.rig.bones.forEach(bone => {
      const lower = String(bone.name || '').toLowerCase();
      const isLeft = /left|\.l\b|_l\b/.test(lower);
      const isRight = /right|\.r\b|_r\b/.test(lower);
      if (fromLeft ? !isLeft : !isRight) return;
      const targetName = this.mirrorName(bone.name);
      const target = this.rig.bones.find(item => item.name === targetName)
        || this.rig.bones.find(item => item.name.toLowerCase() === targetName.toLowerCase());
      if (!target || target === bone) return;
      this._mirrorPair(bone, target, context);
      changed = true;
    });
    if (changed) this.history.push(before);
    this.rig.root?.updateMatrixWorld(true);
    this.viewport.invalidate();
    return { ok: changed, changed };
  }

  swapSides() {
    const before = this.rig.snapshot();
    const context = this._mirrorContext();
    const left = [];
    const right = [];
    this.rig.bones.forEach(bone => {
      const lower = String(bone.name || '').toLowerCase();
      if (/left|\.l\b|_l\b/.test(lower)) left.push(bone);
      if (/right|\.r\b|_r\b/.test(lower)) right.push(bone);
    });
    left.forEach(l => {
      const targetName = this.mirrorName(l.name).toLowerCase();
      const r = right.find(item => item.name.toLowerCase() === targetName);
      if (!r) return;
      /* Kaynak world snapshot orijinal; önce bir tarafı değiştirmek diğerini etkilemesin. */
      this._mirrorPair(l, r, context);
      this._mirrorPair(r, l, context);
    });
    this.history.push(before);
    this.rig.root?.updateMatrixWorld(true);
    this.viewport.invalidate();
    return { ok: true };
  }

  _mirrorContext() {
    const root = this.rig.root;
    root?.updateMatrixWorld(true);
    const rootWorld = root?.getWorldQuaternion(new THREE.Quaternion()) || new THREE.Quaternion();
    const world = new Map();
    this.rig.bones.forEach(bone => world.set(bone, bone.getWorldQuaternion(new THREE.Quaternion())));
    return { root, rootWorld, rootWorldInv: rootWorld.clone().invert(), world };
  }

  /* Karakter sagittal düzlemi (root-local X=0) ile world rest/parent
     orientation'ları da hesaba katarak local quaternion üret. */
  _mirrorPair(source, target, context) {
    const sourceWorld = context.world.get(source) || source.getWorldQuaternion(new THREE.Quaternion());
    const rootLocal = context.rootWorldInv.clone().multiply(sourceWorld);
    const mirroredRootLocal = new THREE.Quaternion(-rootLocal.x, rootLocal.y, rootLocal.z, rootLocal.w).normalize();
    const desiredWorld = context.rootWorld.clone().multiply(mirroredRootLocal);
    const parentWorld = target.parent?.getWorldQuaternion(new THREE.Quaternion()) || new THREE.Quaternion();
    target.quaternion.copy(parentWorld.invert().multiply(desiredWorld)).normalize();
    context.root?.updateMatrixWorld(true);
  }

  applyPole(chain, poleTarget) {
    const start = chain[0].getWorldPosition(new THREE.Vector3());
    const end = chain[chain.length - 1].getWorldPosition(new THREE.Vector3());
    const middle = chain[1].getWorldPosition(new THREE.Vector3());
    const axis = end.clone().sub(start).normalize();
    const current = middle.clone().sub(start);
    current.sub(axis.clone().multiplyScalar(current.dot(axis))).normalize();
    const desired = poleTarget.clone().sub(start);
    desired.sub(axis.clone().multiplyScalar(desired.dot(axis))).normalize();
    if (!current.length() || !desired.length()) return;
    let angle = Math.atan2(axis.dot(current.clone().cross(desired)), current.dot(desired));
    /* Ani 180° flip koruması: desired, current'un tam tersine geçtiğinde
       atan2 ±π'ye sıçrıyor ve uzuv bir anda ters dönüyordu ("rig kendi
       kafasına bozuluyor"). Açıyı en kısa yoldan ve sınırlı taşı. */
    const MAX_STEP = Math.PI * 0.9;
    if (Math.abs(angle) > MAX_STEP) angle = Math.sign(angle) * MAX_STEP;
    const worldQuat = chain[0].getWorldQuaternion(new THREE.Quaternion());
    worldQuat.premultiply(new THREE.Quaternion().setFromAxisAngle(axis, angle));
    if (chain[0].parent) worldQuat.premultiply(chain[0].parent.getWorldQuaternion(new THREE.Quaternion()).invert());
    chain[0].quaternion.copy(worldQuat);
    this.rig.root.updateMatrixWorld(true);
  }

  dispose() {
    this._offFollow?.();
    this._offTween?.();
    this._offFollow = this._offTween = null;
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.clearHandles();
    this._poseTween = null;
  }
}
