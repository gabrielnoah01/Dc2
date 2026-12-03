import { useEffect, useRef, useState, type CSSProperties, type PointerEvent, type MouseEvent, type RefObject } from 'react';

const fit = { scale: 1, x: 0, y: 0 };
function clamp(value: number, min: number, max: number) { return Math.max(min, Math.min(max, value)); }

export function useVideoViewport(video: RefObject<HTMLVideoElement | null>, stream: MediaStream | null,
  activate: () => void, point: (x: number, y: number) => void, allowed: boolean) {
  const overlay = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState(fit);
  const [pointing, setPointing] = useState(false);
  const drag = useRef<{ x: number; y: number; originX: number; originY: number } | null>(null);
  const moved = useRef(false);
  const [image, setImage] = useState({ x: 0, y: 0, width: 0, height: 0 });
  useEffect(() => {
    setView(fit);
    setPointing(false);
    const el = video.current;
    const area = overlay.current;
    if (!el || !area) return;
    const measure = () => {
      if (!el.videoWidth || !el.videoHeight) return;
      const scale = Math.min(area.clientWidth / el.videoWidth, area.clientHeight / el.videoHeight);
      const width = el.videoWidth * scale, height = el.videoHeight * scale;
      setImage({ x: (area.clientWidth - width) / 2, y: (area.clientHeight - height) / 2, width, height });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    el.addEventListener('resize', measure);
    measure();
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = area.getBoundingClientRect();
      const px = e.clientX - rect.left, py = e.clientY - rect.top;
      setView(old => {
        const scale = clamp(old.scale * (e.deltaY < 0 ? 1.25 : 0.8), 1, 8);
        return { scale, x: clamp(px - (px - old.x) * scale / old.scale, rect.width * (1 - scale), 0),
          y: clamp(py - (py - old.y) * scale / old.scale, rect.height * (1 - scale), 0) };
      });
    };
    area.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener('resize', measure); area.removeEventListener('wheel', wheel); };
  }, [stream, video]);
  useEffect(() => { if (!allowed) setPointing(false); }, [allowed]);
  return {
    style: { transformOrigin: '0 0', transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` } as CSSProperties,
    zoomed: view.scale > 1, reset: () => setView(fit), pointing, togglePoint: () => setPointing(p => !p),
    markStyle: (mark: { x: number; y: number }) => image.width ? {
      left: image.x + mark.x * image.width, top: image.y + mark.y * image.height,
    } : undefined,
    events: {
      ref: overlay,
      onPointerDown(e: PointerEvent<HTMLButtonElement>) {
        moved.current = false;
        if (e.button !== 0 || view.scale === 1 || pointing) return;
        drag.current = { x: e.clientX, y: e.clientY, originX: view.x, originY: view.y };
        e.currentTarget.setPointerCapture(e.pointerId);
      },
      onPointerMove(e: PointerEvent<HTMLButtonElement>) {
        const start = drag.current;
        if (!start) return;
        const dx = e.clientX - start.x, dy = e.clientY - start.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved.current = true;
        const { clientWidth, clientHeight } = e.currentTarget;
        setView(v => ({ ...v, x: clamp(start.originX + dx, clientWidth * (1-v.scale), 0),
          y: clamp(start.originY + dy, clientHeight * (1-v.scale), 0) }));
      },
      onLostPointerCapture() { drag.current = null; },
      onClick(e: MouseEvent<HTMLButtonElement>) {
        if (moved.current) return;
        if (!pointing || !allowed) { if (view.scale === 1) activate(); return; }
        const rect = e.currentTarget.getBoundingClientRect();
        const x = ((e.clientX - rect.left - view.x) / view.scale - image.x) / image.width;
        const y = ((e.clientY - rect.top - view.y) / view.scale - image.y) / image.height;
        if (x >= 0 && x <= 1 && y >= 0 && y <= 1) point(x,y);
      },
    },
  };
}
