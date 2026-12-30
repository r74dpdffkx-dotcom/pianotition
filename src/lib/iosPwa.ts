export type IosTopBarMode = 'auto' | 'always' | 'off';

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return (
    /iPhone|iPod|iPad/i.test(ua) ||
    (/Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1)
  );
}

export function isIosStandalonePwa(): boolean {
  if (typeof window === 'undefined' || !isIosDevice()) return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  const standaloneProp = nav.standalone === true;
  const standaloneMedia =
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(display-mode: standalone)').matches ||
      window.matchMedia('(display-mode: fullscreen)').matches);
  return standaloneProp || standaloneMedia;
}

export function applyIosTopBarClass(mode: IosTopBarMode): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const active = mode === 'always' || (mode === 'auto' && isIosStandalonePwa());
  root.classList.toggle('ios-top-bar-active', active);
  root.classList.toggle('ios-top-bar-off', mode === 'off');
}

export function initIosPwaClass(): void {
  applyIosTopBarClass('auto');
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(display-mode: standalone)');
    const onChange = () => {
      if (!document.documentElement.classList.contains('ios-top-bar-off')) {
        applyIosTopBarClass('auto');
      }
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
    }
  }
}
