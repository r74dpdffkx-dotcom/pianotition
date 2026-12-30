export interface DeviceCalibrationProfile {
  id: string;
  label: string;
  cssPxPerMm: number;
  note: string;
}

/**
 * Real-world A4 engraving constants (Henle / Peters standard).
 * On standard printed A4 piano music (ralt 7.0 mm), one staff space = 1.75 mm.
 */
export const A4_STAFF_SPACE_MM = 1.75;
export const A4_STAFF_HEIGHT_MM = 7.0; // 4 spaces
export const CREDIT_CARD_WIDTH_MM = 85.6;
export const CREDIT_CARD_HEIGHT_MM = 53.98;

export const DEVICE_PROFILES: DeviceCalibrationProfile[] = [
  {
    id: 'iphone-modern-pro',
    label: 'iPhone 12 à 16 / Pro / Pro Max (460 PPI)',
    cssPxPerMm: 460 / 3 / 25.4, // 6.0367 CSS px/mm
    note: 'Échelle physique exacte iPhone Retina 3× (12–16, Air, Pro, Pro Max)',
  },
  {
    id: 'iphone-mini',
    label: 'iPhone 12 mini / 13 mini (476 PPI)',
    cssPxPerMm: 476 / 3 / 25.4, // 6.2467 CSS px/mm
    note: 'Échelle physique exacte iPhone mini 5,4 pouces',
  },
  {
    id: 'iphone-x-11pro',
    label: 'iPhone X / XS / 11 Pro (458 PPI)',
    cssPxPerMm: 458 / 3 / 25.4, // 6.0105 CSS px/mm
    note: 'Échelle physique exacte OLED 458 PPI',
  },
  {
    id: 'iphone-xr-11-se',
    label: 'iPhone XR / 11 / SE / 8 (326 PPI)',
    cssPxPerMm: 326 / 2 / 25.4, // 6.4173 CSS px/mm
    note: 'Échelle physique exacte Retina 2×',
  },
  {
    id: 'ipad-retina',
    label: 'iPad / iPad Air / iPad Pro (264 PPI)',
    cssPxPerMm: 264 / 2 / 25.4, // 5.1969 CSS px/mm
    note: 'Échelle physique exacte iPad',
  },
  {
    id: 'desktop-96',
    label: 'Ordinateur / écran standard (96 DPI)',
    cssPxPerMm: 96 / 25.4, // 3.7795 CSS px/mm
    note: 'Standard CSS 96 px/pouce — calibrable à la carte bancaire',
  },
];

export function detectDeviceProfile(): DeviceCalibrationProfile {
  if (typeof window === 'undefined') return DEVICE_PROFILES[5];
  const ua = navigator.userAgent || '';
  const dpr = window.devicePixelRatio || 1;
  const sw = Math.min(window.screen?.width || 0, window.screen?.height || 0);
  const sh = Math.max(window.screen?.width || 0, window.screen?.height || 0);
  const isIOS = /iPhone|iPod/i.test(ua);
  const isIPad = /iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);

  if (isIPad) return DEVICE_PROFILES[4];
  if (isIOS) {
    if (dpr >= 2.8) {
      if (sw === 360 || sh === 780 || (sw === 375 && sh === 812)) {
        // Distinguish 12/13 mini (logical 375x812 or 360x780) vs X/XS/11Pro
        return sw === 360 ? DEVICE_PROFILES[1] : DEVICE_PROFILES[2];
      }
      return DEVICE_PROFILES[0];
    }
    return DEVICE_PROFILES[3];
  }
  // Heuristic for desktop emulation of iPhone landscape (844x390, 932x430, 780x360)
  if (sh >= 750 && sh <= 960 && sw >= 340 && sw <= 450 && dpr >= 2.5) {
    if (sw === 360) return DEVICE_PROFILES[1];
    return DEVICE_PROFILES[0];
  }
  return DEVICE_PROFILES[5];
}

export function getStaffSpacePx(pxPerMm: number, zoomFactor = 1.0): number {
  const clampedMm = Math.max(2.5, Math.min(12, pxPerMm));
  const clampedZoom = Math.max(0.65, Math.min(1.65, zoomFactor));
  return A4_STAFF_SPACE_MM * clampedMm * clampedZoom;
}

export function getStaffHeightPx(pxPerMm: number, zoomFactor = 1.0): number {
  return getStaffSpacePx(pxPerMm, zoomFactor) * 4;
}

export function getEffectiveStaffHeightMm(zoomFactor = 1.0): number {
  return A4_STAFF_HEIGHT_MM * zoomFactor;
}

export function getVisibleWidthMm(cssWidth: number, pxPerMm: number): number {
  return cssWidth / Math.max(1, pxPerMm);
}

export function pxFromCardWidth(renderedCardCssPx: number): number {
  return renderedCardCssPx / CREDIT_CARD_WIDTH_MM;
}
