/**
 * Ergonomic responsive layout policy.
 *
 * Chooses display width, magnification cap, and anchored row budget from the combination of
 * diagram aspect ratio (landscape / balanced / portrait) and window aspect ratio.
 */
import { clamp } from "./theme.ts";

export type Orientation = "landscape" | "balanced" | "portrait";

export interface WindowGeometry {
  maxColumns: number;
  viewportRows?: number;
  cellWidth: number;
  cellHeight: number;
}

export interface ResponsiveLayoutInput extends WindowGeometry {
  diagramWidthPx: number;
  diagramHeightPx: number;
  fillWidth: number;
  maxRows: number;
  placeholders: boolean;
}

export interface ResponsiveLayout {
  diagramOrientation: Orientation;
  windowOrientation: Orientation;
  effectiveFillWidth: number;
  targetColumns: number;
  maxMagnify: number;
  effectiveMaxRows: number;
}

const DIAGRAM_LANDSCAPE_RATIO = 1.25;
const DIAGRAM_PORTRAIT_RATIO = 0.8;
const WINDOW_LANDSCAPE_RATIO = 1.2;
const WINDOW_PORTRAIT_RATIO = 0.85;

export function classifyDiagramOrientation(widthPx: number, heightPx: number): Orientation {
  const ratio = Math.max(1, widthPx) / Math.max(1, heightPx);
  if (ratio > DIAGRAM_LANDSCAPE_RATIO) return "landscape";
  if (ratio < DIAGRAM_PORTRAIT_RATIO) return "portrait";
  return "balanced";
}

export function classifyWindowOrientation(geometry: WindowGeometry): Orientation {
  if (
    typeof geometry.viewportRows !== "number" ||
    !Number.isFinite(geometry.viewportRows) ||
    geometry.viewportRows <= 0
  ) {
    return "balanced";
  }
  const widthPx = Math.max(1, geometry.maxColumns) * Math.max(1, geometry.cellWidth);
  const heightPx = geometry.viewportRows * Math.max(1, geometry.cellHeight);
  const ratio = widthPx / heightPx;
  if (ratio > WINDOW_LANDSCAPE_RATIO) return "landscape";
  if (ratio < WINDOW_PORTRAIT_RATIO) return "portrait";
  return "balanced";
}

/**
 * Maximum candidate fill ratio for Pele's initial layout pass so landscape diagrams in portrait
 * windows can use the wider horizontal budget without a second Pele render.
 */
export function initialLayoutFillWidth(fillWidth: number, windowOrientation: Orientation): number {
  const base = clamp(fillWidth, 0.1, 1);
  if (windowOrientation === "portrait" && base >= 0.5) {
    return Math.min(0.95, base + 0.15);
  }
  return base;
}

interface LayoutProfile {
  widthFactor: number;
  portraitBoost: number;
  portraitCap: number;
  maxMagnify: number;
  anchoredViewportFraction: number;
}

const LAYOUT_MATRIX: Record<Orientation, Record<Orientation, LayoutProfile>> = {
  landscape: {
    landscape: {
      widthFactor: 1,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 2.4,
      anchoredViewportFraction: 0.6,
    },
    balanced: {
      widthFactor: 1,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 2.6,
      anchoredViewportFraction: 0.6,
    },
    portrait: {
      widthFactor: 1,
      portraitBoost: 0.15,
      portraitCap: 0.95,
      maxMagnify: 3.0,
      anchoredViewportFraction: 0.55,
    },
  },
  balanced: {
    landscape: {
      widthFactor: 0.85,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 2.0,
      anchoredViewportFraction: 0.6,
    },
    balanced: {
      widthFactor: 1,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 2.5,
      anchoredViewportFraction: 0.65,
    },
    portrait: {
      widthFactor: 1,
      portraitBoost: 0.1,
      portraitCap: 0.92,
      maxMagnify: 2.8,
      anchoredViewportFraction: 0.65,
    },
  },
  portrait: {
    landscape: {
      widthFactor: 0.65,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 1.6,
      anchoredViewportFraction: 0.65,
    },
    balanced: {
      widthFactor: 0.8,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 2.0,
      anchoredViewportFraction: 0.68,
    },
    portrait: {
      widthFactor: 1,
      portraitBoost: 0,
      portraitCap: 1,
      maxMagnify: 2.4,
      anchoredViewportFraction: 0.75,
    },
  },
};

export function resolveResponsiveLayout(input: ResponsiveLayoutInput): ResponsiveLayout {
  const diagramOrientation = classifyDiagramOrientation(
    input.diagramWidthPx,
    input.diagramHeightPx,
  );
  const windowOrientation = classifyWindowOrientation(input);
  const profile = LAYOUT_MATRIX[diagramOrientation][windowOrientation];
  const baseFill = clamp(input.fillWidth, 0.1, 1);

  let effectiveFillWidth = baseFill * profile.widthFactor;
  if (profile.portraitBoost > 0 && baseFill >= 0.5) {
    effectiveFillWidth = Math.min(profile.portraitCap, baseFill + profile.portraitBoost);
  }
  effectiveFillWidth = clamp(effectiveFillWidth, 0.1, 1);

  const maxColumns = Math.max(8, Math.floor(input.maxColumns));
  const targetColumns = Math.max(1, Math.round(maxColumns * effectiveFillWidth));

  let effectiveMaxRows = input.maxRows;
  if (
    !input.placeholders &&
    typeof input.viewportRows === "number" &&
    Number.isFinite(input.viewportRows) &&
    input.viewportRows > 0
  ) {
    const viewportCap = Math.max(
      4,
      Math.floor(input.viewportRows * profile.anchoredViewportFraction),
    );
    effectiveMaxRows = effectiveMaxRows > 0 ? Math.min(effectiveMaxRows, viewportCap) : viewportCap;
  }

  return {
    diagramOrientation,
    windowOrientation,
    effectiveFillWidth,
    targetColumns,
    maxMagnify: profile.maxMagnify,
    effectiveMaxRows,
  };
}
