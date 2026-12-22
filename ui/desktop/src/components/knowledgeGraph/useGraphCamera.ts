import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';

type Camera = { x: number; y: number; zoom: number };

function zoomAt(camera: Camera, x: number, y: number, scale: number): Camera {
  const zoom = Math.min(3, Math.max(Math.min(0.05, camera.zoom), scale));
  const ratio = zoom / camera.zoom;
  return { zoom, x: x + (camera.x - x) * ratio, y: y + (camera.y - y) * ratio };
}

export function useGraphCamera(width: number, height: number) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [camera, setCamera] = useState<Camera>({ x: 0, y: 0, zoom: 1 });
  const initial = useRef({ width, height });

  useLayoutEffect(() => {
    const el = viewport.current!;
    const size = initial.current;
    const zoom = Math.max(
      0.65,
      Math.min(1, el.clientWidth / size.width, el.clientHeight / size.height) || 1
    );
    setCamera({
      x: Math.max(0, (el.clientWidth - size.width * zoom) / 2),
      y: (el.clientHeight - size.height * zoom) / 2,
      zoom,
    });
    function wheel(event: globalThis.WheelEvent) {
      event.preventDefault();
      const bounds = el.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1;
      const factor = Math.exp(-Math.max(-240, Math.min(240, event.deltaY * unit)) * 0.0018);
      setCamera((c) =>
        zoomAt(c, event.clientX - bounds.left, event.clientY - bounds.top, c.zoom * factor)
      );
    }
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);

  function focus(x: number, y: number, scale?: number) {
    const el = viewport.current!;
    setCamera((c) => {
      const zoom = scale ?? c.zoom;
      return { zoom, x: el.clientWidth / 2 - x * zoom, y: el.clientHeight / 2 - y * zoom };
    });
  }
  function fit() {
    const el = viewport.current!;
    focus(
      width / 2,
      height / 2,
      Math.min(1, el.clientWidth / width, el.clientHeight / height) || 1
    );
  }
  function zoomBy(factor?: number) {
    const el = viewport.current!;
    setCamera((c) =>
      zoomAt(c, el.clientWidth / 2, el.clientHeight / 2, factor ? c.zoom * factor : 1)
    );
  }
  const bindings = {
    ref: viewport,
    onPointerDown(e: PointerEvent<HTMLDivElement>) {
      if (e.button !== 0 || !e.isPrimary || (e.target as Element).closest('button')) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      e.currentTarget.dataset.dragging = 'true';
      drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    },
    onPointerMove(e: PointerEvent<HTMLDivElement>) {
      const start = drag.current;
      if (!start || start.id !== e.pointerId) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      start.x = e.clientX;
      start.y = e.clientY;
      setCamera((c) => ({ ...c, x: c.x + dx, y: c.y + dy }));
    },
    onLostPointerCapture(e: PointerEvent<HTMLDivElement>) {
      if (drag.current?.id !== e.pointerId) return;
      drag.current = null;
      delete e.currentTarget.dataset.dragging;
    },
  };
  return { ...camera, bindings, focus, fit, zoomBy };
}
