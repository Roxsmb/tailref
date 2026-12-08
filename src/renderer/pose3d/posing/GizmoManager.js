import { TransformControls } from '../../vendor/TransformControls.js';

import * as THREE from '../../vendor/three.module.js';

/* three r169+ TransformControls sarmalayıcısı: Object3D değil, getHelper() döner. */
export class GizmoManager {
  constructor({ viewport, camera, onChange, onDragging }) {
    this.viewport = viewport;
    this.controls = new TransformControls(camera, viewport.canvas);
    this.helper = typeof this.controls.getHelper === 'function' ? this.controls.getHelper() : this.controls;
    this.helper.visible = false;
    viewport.scene.add(this.helper);
    this.mode = 'rotate';
    this.controls.setMode(this.mode);
    /* Rig kontrolcüleri kendi yerel eksenlerinde çalışır (Maya "local"
       davranışı). Global moda geçmek için setSpace('world'). */
    this.space = 'local';
    this.controls.setSpace(this.space);
    this.controls.setSize(0.35);
    this.controls.addEventListener('objectChange', () => onChange?.(this.controls.object));
    this.controls.addEventListener('dragging-changed', event => onDragging?.(event.value));
    this.controls.addEventListener('change', () => viewport.invalidate());

    /* TransformControls pointerup'ı dinler fakat pointercancel / beklenmedik
       capture kaybını dinlemez. Pencere odağı veya dokunmatik hareket
       yarıda kesildiğinde dragging=true takılı kalıp sonraki fare
       hareketinde rig kendiliğinden oynuyordu. */
    this._onPointerCancel = event => {
      if (!this.controls.dragging) return;
      viewport.canvas.removeEventListener('pointermove', this.controls._onPointerMove);
      this.controls.pointerUp({ button: 0 });
      try { viewport.canvas.releasePointerCapture(event.pointerId); } catch { /* yakalama zaten yok */ }
      this.viewport.invalidate();
    };
    viewport.canvas.addEventListener('pointercancel', this._onPointerCancel);
    viewport.canvas.addEventListener('lostpointercapture', this._onPointerCancel);
  }

  setMode(mode) {
    if (mode === 'hidden') { this.detach(); return; }
    this.mode = mode;
    this.controls.setMode(mode);
    this.helper.visible = !!this.controls.object;
    this.viewport.invalidate();
  }

  setSize(size) { this.controls.setSize(size); }

  /* Snap + hareket hassasiyeti. sensitivity <1 hassas, >1 serbest/coarse. */
  setSnap({ enabled = false, angle = 15, translation = 0.1 } = {}) {
    const deg = Number(angle) || 15;
    const grid = Math.max(0, Number(translation) || 0.1);
    this.controls.setRotationSnap(enabled ? THREE.MathUtils.degToRad(deg) : null);
    this.controls.setTranslationSnap(enabled ? grid : null);
    this.viewport.invalidate();
  }

  setSensitivity(value) {
    this.controls.sensitivity = THREE.MathUtils.clamp(Number(value) || 1, 0.05, 4);
    this.viewport.invalidate();
  }

  /* 'local' → gizmo seçili kontrolcünün dünya rotasyonuyla döner; fare
     sürüklemesi o kontrolcünün X/Y/Z eksenlerine map'lenir. 'world' →
     sabit dünya eksenleri. TransformControls raycast'i local modda
     nesne uzayına çevirip eksen düzlemleriyle kestiği için ayrı bir
     fare→eksen dönüşümü gerekmez; gizmo çizimi ve sürükleme aynı
     matrisi kullanır. */
  setSpace(space) {
    this.space = space === 'world' ? 'world' : 'local';
    this.controls.setSpace(this.space);
    this.viewport.invalidate();
    return this.space;
  }

  setAxis(axis) { this.controls.axis = axis === 'all' ? null : axis; }

  attach(object) {
    this.controls.attach(object);
    this.helper.visible = true;
    this.viewport.invalidate();
  }

  detach() {
    this.controls.detach();
    this.helper.visible = false;
    this.viewport.invalidate();
  }

  get object() { return this.controls.object; }
  get dragging() { return this.controls.dragging; }

  dispose() {
    this.viewport.canvas.removeEventListener('pointercancel', this._onPointerCancel);
    this.viewport.canvas.removeEventListener('lostpointercapture', this._onPointerCancel);
    this.controls.dispose();
    this.viewport.scene.remove(this.helper);
  }
}
