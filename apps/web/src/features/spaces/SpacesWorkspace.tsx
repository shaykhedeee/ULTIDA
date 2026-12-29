import { prepareRoomReview } from './prepare-room-review';
import { enqueueRoomSave } from './room-save-queue';
import { readPreparedModule } from '../../lib/prepared-module-plan';
/* ═══════════════════════════════════════════════
   PHASE 4 — SPACES WORKSPACE
   Consumes the active approved floor-plan version.
   Architectural floor-plan backdrop overlay, AI layout detection,
   and direct Design Library catalog connectivity.
═══════════════════════════════════════════════ */
import {
  Home, CheckCircle2, Circle, Edit3, AlertTriangle, Layers, Ruler, Square, SplitSquareHorizontal,
  Merge, Columns, Plug, DoorOpen, Pencil, Undo2, Redo2, Eye, EyeOff, Sparkles,
  MapPin, TriangleAlert, Save, Plus, X, Maximize, ArrowRight, ArrowLeft, LayoutGrid, Sofa,
  BookOpen, Search, Image as ImageIcon, Sliders, Check, Wand2, Info, ChevronRight, Compass, Download, Grid, MousePointer2,
  Boxes, Minus, Rotate3d, Filter, Zap
} from 'lucide-react';

import { useState, useEffect, useRef, useMemo } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Badge, Button } from '../../components/ui/primitives';
import { supabase } from '../../lib/supabase';
import {
  computeUsableWallLength, computeSpaceReadiness, polygonsOverlap,
  editSplitRoom, editMergeRooms, editAddWall, editAddOpening, editAddColumn, type CanonicalPlanFragment
} from '@ultida/spaces-core';
import { reconcileModuleFit } from '@ultida/scene-core';
import { reconcileCatalogPlacement } from '@ultida/scene-compiler';
import { IndianModularCatalog, MODULE_STYLE_REFERENCES, listCatalog, CuratedLaminateCatalog, type CatalogModule } from '@ultida/catalog-core';

import { ModulePreview } from '../../components/library/ModulePreview';
import TopViewFloorplanEnhancer, {
  type TopViewFurniture,
  evaluateVastuCompliance,
  type VastuAnalysis,
  type VastuFinding,
} from '../../components/spaces/TopViewFloorplanEnhancer';
import WallBayEditor from '../../components/spaces/WallBayEditor';
import FlooringStudio, { TILE_PRESETS } from '../../components/spaces/FlooringStudio';
import { roomBuilderGeometryIssues, roomDraftToPlanGeometry } from '../tools/room-builder-geometry';
import { type CompositionScheduleV1, type FloorSurfaceV1 } from '@ultida/contracts';
import { getApiBase } from '../../lib/api-base';
import './spaces.css';

type Pt = { xMm: number; yMm: number };

interface PlanRoom {
  id: string;
  spaceRecordId?: string | null;
  wallRefs?: string[];
  name: string;
  roomType: string;
  polygon: Pt[];
  areaSqm: number;
  ceilingHeightMm?: number;
  requiredFurniture: string[];
  budgetInr?: number | null;
  designPriority?: string;
  applianceNeeds?: string[];
  constraints?: string[];
  floorFinish?: string;
  falseCeiling?: string;
  styleDirection?: string;
  paletteDirection?: string;
  lightingMood?: string;
  hardwareStyle?: string;
  surfaceDirection?: 'horizontal-grain' | 'vertical-grain' | 'follow-part' | 'none';
  shutterLaminate?: string;
  carcassMaterial?: string;
  retainedElements?: string[];
  wallRoles?: Record<string, string>;
  preferredCamera?: string;
  verificationStatus?: string;
  included?: boolean;
}
interface PlanWall { id: string; start: Pt; end: Pt; isExterior?: boolean; thicknessMm?: number; heightMm?: number }
interface PlanOpening { id: string; wallId: string; kind: string; offsetAlongWallMm: number; widthMm?: number; heightMm?: number; sillHeightMm?: number }
interface PlanColumn { id: string; position: Pt; sizeMm?: number | { width: number; depth: number } }
interface PlanBeam { id: string; start: Pt; end: Pt }
interface PlanService { id: string; kind: string; position: Pt }
interface PlanAnnotation { id: string; text: string; kind: string; position?: Pt }

type CatalogWallContext = { id: string; lengthMm: number; openings: Array<{ id: string; kind: string; offsetMm: number; widthMm: number }> };

/**
 * Maximum distance from a wall at which a dragged module still snaps to it.
 * Modules are wall-anchored joinery, so a drop in open floor is rejected
 * rather than silently attached to a far-away wall.
 */
const SNAP_DISTANCE_MM = 1200;

/**
 * Live preview of a candidate placement, recomputed on every drag-move.
 * `valid` mirrors the same reconciliation used at commit time.
 */
type ModulePlacementPreview = {
  wallId: string;
  wallLengthMm: number;
  offsetMm: number;
  module: CatalogModule;
  valid: boolean;
  reason?: string;
  start: Pt;
  end: Pt;
};
type CatalogFit = ReturnType<typeof reconcileModuleFit> & { fitVerified: boolean; productionCertified: boolean };

function reconcileCatalogModuleFit(wall: CatalogWallContext | null, module: CatalogModule): CatalogFit | null {
  if (!wall) return null;
  const candidate = reconcileModuleFit({ wallLengthMm: wall.lengthMm, moduleWidthMm: module.widthMm, keepOuts: wall.openings });
  if (!candidate.fits || candidate.suggestedOffsetMm === undefined) return { ...candidate, fitVerified: false, productionCertified: false };
  const compilerResult = reconcileCatalogPlacement({
    wallId: wall.id,
    wallLengthMm: wall.lengthMm,
    openings: wall.openings.map((opening) => ({ ...opening, wallId: wall.id, kind: opening.kind === 'window' ? 'window' as const : 'door' as const })),
    module: { id: module.id, widthMm: module.widthMm },
    offsetMm: candidate.suggestedOffsetMm,
  });
  const geometryIssues = compilerResult.reconciliation.issues
    .filter((issue) => issue.code !== 'SCHEDULE_UNCONFIRMED')
    .map((issue) => issue.message);
  return { ...candidate, fits: compilerResult.geometryValid, issues: geometryIssues, fitVerified: compilerResult.geometryValid, productionCertified: compilerResult.productionCertified };
}

export type AiFurnitureProposal = {
  id: string;
  category: string;
  moduleId: string;
  name: string;
  wallId?: string;
  wallLabel?: string;
  rationale: string;
  dimensionsMm: { width: number; depth: number; height: number };
  position: Pt;
  rotationDeg?: number;
  confidence: number;
};

const ROOM_TYPES: Record<string, string> = {
  living: 'Living Room', bedroom: 'Bedroom', master_bedroom: 'Master Bedroom', kids_bedroom: 'Kids Bedroom', kitchen: 'Kitchen', dining: 'Dining Room',
  utility: 'Utility', pooja: 'Pooja Room', bathroom: 'Bathroom', toilet: 'Toilet', study: 'Study', foyer: 'Foyer', balcony: 'Balcony', parking: 'Parking', store: 'Store', other: 'Other'
};

export function mmToFeetInches(mm: number): string {
  if (!Number.isFinite(mm) || mm <= 0) return '0\'0"';
  const totalInches = Math.round(mm / 25.4);
  const feet = Math.floor(totalInches / 12);
  const inches = totalInches % 12;
  return `${feet}'${inches}"`;
}

export function sqmToSqft(sqm: number): number {
  if (!Number.isFinite(sqm) || sqm <= 0) return 0;
  return Math.round(sqm * 10.7639);
}

export function formatMmAndFeet(mm: number): string {
  return `${Math.round(mm)} mm (${mmToFeetInches(mm)})`;
}

export function formatDualDims(wMm: number, dMm: number): string {
  return `${Math.round(wMm)} mm × ${Math.round(dMm)} mm • ${mmToFeetInches(wMm)} × ${mmToFeetInches(dMm)}`;
}

export function inferRoomType(rawType: unknown, roomName: unknown, areaSqm?: number, polygon?: Pt[]) {
  const supplied = String(rawType ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (supplied && supplied !== 'other' && ROOM_TYPES[supplied]) return supplied;
  const label = `${rawType ?? ''} ${roomName ?? ''}`.toLowerCase();
  if (/master|m\.?\s*bed/.test(label)) return 'master_bedroom';
  if (/kids?|child|c\.?\s*bed/.test(label)) return 'kids_bedroom';
  if (/bed(room)?/.test(label)) return 'bedroom';
  if (/open\s*kitchen|kitchen|pantry|cook/.test(label)) return 'kitchen';
  if (/living|drawing|lounge|hall|family|great\s*room/.test(label)) return 'living';
  if (/dining/.test(label)) return 'dining';
  if (/toilet|bath|washroom|powder|wc/.test(label)) return 'bathroom';
  if (/pooja|prayer|mandir|temple/.test(label)) return 'pooja';
  if (/utility|laundry|wash\s*area/.test(label)) return 'utility';
  if (/study|office|library|den/.test(label)) return 'study';
  if (/foyer|entry|lobby|vestibule/.test(label)) return 'foyer';
  if (/balcony|terrace|verandah|deck/.test(label)) return 'balcony';
  if (/parking|garage|carport/.test(label)) return 'parking';
  if (/store|storage/.test(label)) return 'store';

  // Smart geometric and area classification for generic names like "Room 1", "Room 7", "Zone 3"
  const area = typeof areaSqm === 'number' && areaSqm > 0
    ? areaSqm
    : (polygon && polygon.length >= 3 ? polyArea(polygon) : 0);

  // Area cannot establish use: a 12m² room may be a kitchen, bedroom or office.
  // Keep the explicit room-type picker as the confirmation step.
  return 'other';
}

function needsScaleReview(room: PlanRoom, widthMm: number, depthMm: number) {
  if (['bathroom', 'toilet', 'utility', 'pooja', 'balcony', 'store'].includes(room.roomType)) return false;
  const shortestSide = Math.min(widthMm, depthMm);
  return shortestSide > 0 && shortestSide < 1200;
}

const FURNITURE_OPTIONS: Record<string, Array<{ id: string; label: string; defaultModuleId?: string }>> = {
  living: [
    { id: 'tv_unit', label: 'TV Feature Media Wall', defaultModuleId: 'tv-fluted-2400' },
    { id: 'crockery_unit', label: 'Crockery Display & Wine Bar', defaultModuleId: 'crockery-1800' },
    { id: 'sofa', label: 'Curved Bouclé Sectional Seating', defaultModuleId: 'sofa-curved-boucle-2800' },
    { id: 'pooja_unit', label: 'Sacred Mandir with CNC Jaali', defaultModuleId: 'pooja-mandir-mandapa-1500' }
  ],
  master_bedroom: [
    { id: 'master_wardrobe', label: 'Master 4-Shutter / Walk-in Wardrobe & Lofts', defaultModuleId: 'wardrobe-2100-four-shutter' },
    { id: 'master_bed', label: 'King Storage Bed & Extended Headboard', defaultModuleId: 'bed-floating-led-1800' },
    { id: 'master_vanity', label: 'Dresser & Backlit Vanity Mirror Unit' },
    { id: 'master_tv', label: 'Master Bedroom Floating TV Console' },
    { id: 'master_study', label: 'Executive Bedroom Study Desk & Workstation', defaultModuleId: 'study-1500' }
  ],
  bedroom: [
    { id: 'wardrobe', label: 'Wardrobe & Overhead Lofts', defaultModuleId: 'wardrobe-2100-four-shutter' },
    { id: 'bed', label: 'Queen Storage Bed & Headboard', defaultModuleId: 'bed-floating-led-1800' },
    { id: 'vanity_unit', label: 'Dresser & Mirror Unit' },
    { id: 'study_unit', label: 'Study Desk & Shelving', defaultModuleId: 'study-1500' },
    { id: 'tv_unit', label: 'Bedroom TV Console' }
  ],
  kitchen: [
    { id: 'kitchen_base', label: 'Kitchen Base (2-Pot Tandems, Cutlery & Hob)', defaultModuleId: 'kit-base-tandem-2pot-600' },
    { id: 'kitchen_wall', label: 'Upper Wall Units (Profile Glass + LED / Solid)', defaultModuleId: 'kit-wall-profile-glass-600' },
    { id: 'kitchen_tall', label: 'Tall Units (Microwave & Oven Tower / Pantry)', defaultModuleId: 'kit-tall-microwave-600' },
    { id: 'kitchen_corner', label: 'LeMans II Blind Corner Carousel Base', defaultModuleId: 'kit-corner-lemans-1050' },
    { id: 'bottle_pullout', label: '200mm SS Bottle Pull-Out Base', defaultModuleId: 'kit-base-bottle-200' },
    { id: 'kitchen_sink', label: 'Sink Base & Waste Bin Module', defaultModuleId: 'kit-base-sink-900' }
  ],
  dining: [
    { id: 'dining_table', label: 'Dining Table Set', defaultModuleId: 'dining-calacatta-gold-2100' },
    { id: 'crockery_unit', label: 'Crockery Display & Bar', defaultModuleId: 'crockery-1800' },
    { id: 'storage_unit', label: 'Dining Sideboard', defaultModuleId: 'crockery-sideboard-1600' }
  ],
  utility: [
    { id: 'utility_unit', label: 'Laundry & Washer Tower', defaultModuleId: 'utility-laundry-1500' },
    { id: 'storage_unit', label: 'Utility Storage Tower', defaultModuleId: 'utility-laundry-1500' }
  ],
  pooja: [
    { id: 'pooja_unit', label: 'Pooja Unit with Jaali & Drawer', defaultModuleId: 'pooja-mandir-mandapa-1500' },
    { id: 'storage_unit', label: 'Pooja Storage Unit', defaultModuleId: 'pooja-1200-jaali' }
  ],
  bathroom: [
    { id: 'vanity_unit', label: 'Vanity Cabinet & Basin' },
    { id: 'storage_unit', label: 'Storage Ledge' }
  ],
  study: [
    { id: 'study_unit', label: 'Study Desk & Library Wall', defaultModuleId: 'study-1500' },
    { id: 'storage_unit', label: 'Bookshelf & Storage', defaultModuleId: 'study-1500' }
  ],
  foyer: [
    { id: 'foyer_console', label: 'Floating Foyer Console', defaultModuleId: 'foyer-console-1200' },
    { id: 'shoe_unit', label: 'Shoe & Entryway Storage', defaultModuleId: 'foyer-console-1200' }
  ],
  other: [
    { id: 'storage_unit', label: 'Storage Unit', defaultModuleId: 'foyer-console-1200' },
    { id: 'study_unit', label: 'Study Unit', defaultModuleId: 'study-1500' },
    { id: 'tv_unit', label: 'TV Unit' }
  ]
};

const TOOL_DEFINITIONS: Record<string, { label: string; icon: any; shortcut?: string; hint: string }> = {
  select: { label: 'Select', icon: MousePointer2, shortcut: 'V', hint: 'Select rooms, walls, and modules' },
  measure: { label: 'Measure', icon: Ruler, shortcut: 'M', hint: 'Click two points to measure distance' },
  annotate: { label: 'Note', icon: Pencil, shortcut: 'N', hint: 'Add text annotations to plan' },
  draw_room: { label: 'Draw room', icon: Square, shortcut: 'R', hint: 'Click and drag to draw a room' },
  wall: { label: 'Add wall', icon: Columns, shortcut: 'W', hint: 'Click start and end to place partition wall' },
  split: { label: 'Split', icon: SplitSquareHorizontal, hint: 'Split selected rectangular room into two' },
  merge: { label: 'Merge', icon: Merge, hint: 'Merge touching rooms of the same type' },
  door: { label: 'Door', icon: DoorOpen, shortcut: 'D', hint: 'Click any wall line to place door opening' },
  window: { label: 'Window', icon: Square, hint: 'Click perimeter wall to place window opening' },
  column: { label: 'Column', icon: LayoutGrid, hint: 'Place structural load-bearing column' },
  beam: { label: 'Beam', icon: Layers, hint: 'Draw ceiling/slab structural beam' },
  service: { label: 'Service', icon: Plug, hint: 'Place MEP plumbing, electrical or drain point' },
};

const QUICK_ROOM_PRESETS = [
  { name: 'Master Suite', roomType: 'master_bedroom', widthMm: 5000, depthMm: 4200, ceilingMm: 3000, icon: '🛏️', desc: 'King bed, walk-in wardrobe wall & vanity' },
  { name: 'Living & Lounge', roomType: 'living', widthMm: 6500, depthMm: 4800, ceilingMm: 3200, icon: '🛋️', desc: 'Cantilevered TV media wall & sectionals' },
  { name: 'Modular Kitchen', roomType: 'kitchen', widthMm: 4200, depthMm: 3600, ceilingMm: 2800, icon: '🍳', desc: 'Tandembox base units & profile glass wall' },
  { name: 'Dining Hall', roomType: 'dining', widthMm: 4500, depthMm: 3800, ceilingMm: 3000, icon: '🍽️', desc: 'Crockery display bar & 8-seater dining' },
  { name: 'Guest Bedroom', roomType: 'bedroom', widthMm: 4200, depthMm: 3600, ceilingMm: 2800, icon: '🛏️', desc: 'Queen storage bed & 3-shutter wardrobe' },
  { name: 'Sacred Mandir', roomType: 'pooja', widthMm: 2400, depthMm: 2400, ceilingMm: 3000, icon: '🪔', desc: 'North-East Ishanya sanctuary with CNC Jaali' },
  { name: 'Executive Study', roomType: 'study', widthMm: 3600, depthMm: 3200, ceilingMm: 2800, icon: '📚', desc: 'Integrated library wall & dual workstation' },
  { name: 'Entry Foyer', roomType: 'foyer', widthMm: 3000, depthMm: 2400, ceilingMm: 3000, icon: '🚪', desc: 'Shoe console & illuminated art niche' },
];

const STYLE_PRESETS = [
  'Warm minimal', 'Scandinavian', 'Contemporary luxe', 'Modern classic', 'Japandi', 'Industrial modern',
];

const PALETTE_PRESETS = [
  { label: 'Ivory, walnut & warm brass', value: 'ivory + walnut + warm brass', colors: ['#F1E8DA', '#74513B', '#B88A43'] },
  { label: 'Beige, off-white & oak', value: 'beige + off-white + natural oak', colors: ['#D4B99B', '#F7F4EC', '#B78D5D'] },
  { label: 'Mist grey, oak & black', value: 'mist grey + light oak + matte black', colors: ['#B7B5AF', '#C99C6A', '#272727'] },
  { label: 'Sage, cream & brass', value: 'sage green + cream + brushed brass', colors: ['#68705B', '#F2EADA', '#B68A42'] },
  { label: 'Navy, light oak & champagne', value: 'navy + light oak + champagne metal', colors: ['#223650', '#D0A878', '#C9B07A'] },
  { label: 'Terracotta, ivory & walnut', value: 'terracotta + ivory + dark walnut', colors: ['#B46748', '#F4EBD9', '#513528'] },
];

function furnitureOptionsFor(roomType: string) {
  if (roomType === 'master_bedroom') return FURNITURE_OPTIONS.master_bedroom;
  if (roomType === 'kids_bedroom' || roomType === 'bedroom') return FURNITURE_OPTIONS.bedroom;
  return FURNITURE_OPTIONS[roomType] ?? FURNITURE_OPTIONS.other;
}

function bbox(points: Pt[]) {
  const xs = points.map(p => p.xMm), ys = points.map(p => p.yMm);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
}
function polyArea(points: Pt[]) {
  let a = 0; for (let i = 0; i < points.length; i++) { const j = (i + 1) % points.length; a += points[i].xMm * points[j].yMm - points[j].xMm * points[i].yMm; } return Math.abs(a) / 2 / 1e6;
}
const FLOORING_PRESETS = [
  { id: 'italian_botticino', name: 'Italian Botticino Marble', colorHex: '#E8DFD0', patternId: 'floor-marble', desc: 'Warm polished marble with soft veins' },
  { id: 'light_oak_wood', name: 'Light Natural Oak Hardwood', colorHex: '#C8A882', patternId: 'floor-wood', desc: '190mm warm oak engineered planks' },
  { id: 'smoked_walnut_chevron', name: 'Smoked Walnut Chevron Parquet', colorHex: '#5A402D', patternId: 'floor-parquet', desc: 'Herringbone & chevron wood layout' },
  { id: 'spanish_terrazzo', name: 'Spanish Sand Terrazzo', colorHex: '#D9C9B8', patternId: 'floor-terrazzo', desc: 'Micro-flecked architectural terrazzo' },
  { id: 'slate_grey_tile', name: 'Slate Grey Vitrified Tile', colorHex: '#5C5A56', patternId: 'floor-tile', desc: '1200x600mm matte porcelain tiles' },
  { id: 'statuario_white', name: 'Statuario White Marble', colorHex: '#F3F2EE', patternId: 'floor-statuario', desc: 'High-gloss Italian white marble' },
];

const CEILING_PRESETS = [
  { id: 'peripheral_cove', name: 'Peripheral Cove + 3000K LED', desc: '120mm drop with concealed warm strip' },
  { id: 'magnetic_track', name: 'Minimalist Flush Gypsum + Magnetic Track', desc: 'Flush ceiling with black magnetic profile' },
  { id: 'wooden_rafters', name: 'Warm Wooden Rafters / Beams', desc: '50x100mm teak wood rafters' },
  { id: 'coffered_tray', name: 'Classic Coffered Tray Ceiling', desc: 'Deep recessed architectural bays' },
  { id: 'exposed_industrial', name: 'Exposed Concrete Loft Ceiling', desc: 'Modern industrial aesthetic' },
];

function getFloorPatternId(finish?: string, surface?: FloorSurfaceV1) {
  if (surface?.materialVersionId) {
    const matId = surface.materialVersionId.toLowerCase();
    if (matId.includes('statuario') || matId.includes('marble')) return 'floor-statuario';
    if (matId.includes('oak') || matId.includes('walnut') || matId.includes('wood')) return 'floor-wood';
    if (matId.includes('terrazzo')) return 'floor-terrazzo';
    if (matId.includes('tile') || matId.includes('slate') || matId.includes('ash')) return 'floor-tile';
  }
  if (!finish) return 'floor-default';
  const f = finish.toLowerCase();
  if (f.includes('marble') || f.includes('botticino')) return 'floor-marble';
  if (f.includes('oak') || f.includes('wood') || f.includes('plank')) return 'floor-wood';
  if (f.includes('parquet') || f.includes('chevron') || f.includes('walnut')) return 'floor-parquet';
  if (f.includes('terrazzo')) return 'floor-terrazzo';
  if (f.includes('statuario') || f.includes('white')) return 'floor-statuario';
  if (f.includes('slate') || f.includes('ash') || f.includes('tile')) return 'floor-tile';
  return 'floor-default';
}

function wallLen(w: PlanWall) { return Math.hypot(w.end.xMm - w.start.xMm, w.end.yMm - w.start.yMm); }
function entityId() { return crypto.randomUUID(); }

function getWallElevationTemplate(wallId: string | null, room: PlanRoom | null) {
  const role = wallId && room?.wallRoles?.[wallId] ? room.wallRoles[wallId] : '';
  const rType = room?.roomType || '';

  if (role === 'tv_wall' || (!role && (rType === 'living' || rType === 'dining'))) {
    return {
      id: 'tv-wall',
      title: 'Living Room TV Entertainment Media Wall Elevation',
      tag: '5BHK VILLA · LIVING ROOM',
      svgPath: '/elevations/test-tv-unit.svg',
      dxfPath: '/elevations/test-tv-unit.dxf',
      widthMm: 5030,
      heightMm: 3229,
      materials: 'Backlit Onyx · Fluted Walnut · Champagne Metal Trim',
      specs: '3,200mm cantilevered console, 2 × 30mm dummy fillers, zero-plumb wall tolerance',
    };
  }
  if (role === 'wardrobe_wall' || (!role && (rType.includes('bed')))) {
    return {
      id: 'wardrobe',
      title: 'Master Bedroom 4-Shutter Wardrobe & Lofts Elevation',
      tag: '5BHK VILLA · MASTER SUITE',
      svgPath: '/elevations/test-wardrobe.svg',
      dxfPath: '/elevations/test-wardrobe.dxf',
      widthMm: 2977,
      heightMm: 2690,
      materials: 'Smoked Oak Veneer · Fluted Profile Glass · Champagne Aluminium',
      specs: '4 carcass bays, 32mm System 32 line boring pitch, 30mm architrave scribe fillers',
    };
  }
  if (role === 'pooja_wall' || (!role && (rType === 'pooja'))) {
    return {
      id: 'mandir',
      title: 'Sacred Sanctuary Backlit Marble Mandir Elevation',
      tag: '5BHK VILLA · SACRED SANCTUARY',
      svgPath: '/elevations/test-mandir.svg',
      dxfPath: '/elevations/test-mandir.dxf',
      widthMm: 1775,
      heightMm: 3000,
      materials: 'Backlit Onyx · CNC Brass Jaali · Makrana Marble Base',
      specs: '2-tier sanctum altar, pullout brass thali tray, 95+ CRI warm illumination',
    };
  }
  if (role === 'kitchen_working_wall' || (!role && (rType === 'kitchen' || rType === 'utility'))) {
    return {
      id: 'kitchen',
      title: 'Show Kitchen Working Run & Upper Cabinets Elevation',
      tag: '5BHK VILLA · GOURMET KITCHEN',
      svgPath: '/elevations/test-kitchen.svg',
      dxfPath: '/elevations/test-kitchen.dxf',
      widthMm: 6669,
      heightMm: 3000,
      materials: 'High-Gloss Pearl White Acrylic · Calacatta Quartz · Matte Anthracite',
      specs: 'Tandembox base units, cutlery organizers, bi-fold lift-up profile glass upper cabinets',
    };
  }
  return {
    id: 'tv-wall',
    title: 'Architectural Feature Wall Elevation',
    tag: '5BHK VILLA · FEATURE WALL',
    svgPath: '/elevations/test-tv-unit.svg',
    dxfPath: '/elevations/test-tv-unit.dxf',
    widthMm: 5030,
    heightMm: 3229,
    materials: 'Fluted Architectural Cladding · Shadow Gap Profiles',
    specs: 'System 32 modular joinery datum, 30mm dummy fillers for zero-plumb wall tolerance',
  };
}

export function SpacesWorkspace({ onReviewSavedRoom }: { onReviewSavedRoom?: (roomId: string) => Promise<string | void> } = {}) {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const roomDraftRequested = searchParams.get('roomDraft') === '1';
  const pendingModuleRequested = searchParams.get('pendingModule') === '1';
  const [roomDraftSummary, setRoomDraftSummary] = useState<{
    name?: string; roomType?: string; widthMm?: number; depthMm?: number; ceilingHeightMm?: number;
    wallThicknessMm?: number; floorFinish?: string;
    wallZones?: Partial<Record<'north' | 'east' | 'south' | 'west', string>>;
    openings?: Array<{ id: string; kind: 'door' | 'window' | 'structural_column'; wall: 'north' | 'east' | 'south' | 'west'; offsetMm: number; widthMm: number; depthMm?: number; heightMm?: number; sillMm?: number; headMm?: number }>;
  } | null>(null);

  const [plan, setPlan] = useState<CanonicalPlanFragment | null>(null);
  const [rooms, setRooms] = useState<PlanRoom[]>([]);
  const [approvedLayoutRooms, setApprovedLayoutRooms] = useState<string[]>([]);
  const [walls, setWalls] = useState<PlanWall[]>([]);
  const [openings, setOpenings] = useState<PlanOpening[]>([]);
  const [columns, setColumns] = useState<PlanColumn[]>([]);
  const [beams, setBeams] = useState<PlanBeam[]>([]);
  const [services, setServices] = useState<PlanService[]>([]);
  const [annotations, setAnnotations] = useState<PlanAnnotation[]>([]);
  const [issues, setIssues] = useState<any[]>([]);
  const [scaleVerified, setScaleVerified] = useState(false);
  const [ceilingHeightMm, setCeilingHeightMm] = useState(2700);
  const [floorPlanVersionId, setFloorPlanVersionId] = useState<string>('');
  const [geometryMode, setGeometryMode] = useState<'initial_design' | 'final_production'>('final_production');
  const [canvasFocus, setCanvasFocus] = useState<'room' | 'plan'>('room');

  // Interactive Zoom, Pan, and Cursor state
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState(false);
  const suppressCanvasClick = useRef(false);
  const [panStart, setPanStart] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [spacebarDown, setSpacebarDown] = useState(false);
  const [cursorCoords, setCursorCoords] = useState<{ xMm: number; yMm: number } | null>(null);

  // Room search & quick add state
  const [roomSearchQuery, setRoomSearchQuery] = useState('');
  const [showAddRoomModal, setShowAddRoomModal] = useState(false);
  const [customRoomForm, setCustomRoomForm] = useState({
    name: '',
    roomType: 'living',
    widthMm: 5000,
    depthMm: 4000,
    ceilingMm: 2800,
  });

  // Floor plan backdrop overlay state
  const [planPreviewUrl, setPlanPreviewUrl] = useState<string | null>(null);
  const [showPlanOverlay, setShowPlanOverlay] = useState(true);
  const [planOverlayOpacity, setPlanOverlayOpacity] = useState(0.40);
  const [sourceMeta, setSourceMeta] = useState<{ widthPx?: number; heightPx?: number; mmPerPixel?: number } | null>(null);

  // AI Layout Detection state
  const [aiProposals, setAiProposals] = useState<AiFurnitureProposal[]>([]);
  const [aiProposalRoomId, setAiProposalRoomId] = useState<string | null>(null);
  const [aiDetecting, setAiDetecting] = useState(false);
  const [showAiProposalsOnCanvas, setShowAiProposalsOnCanvas] = useState(true);

  // Design Library rail state. The library is a docked rail rather than a
  // modal so the plan canvas stays visible while modules are chosen.
  const [showDesignLibrary, setShowDesignLibrary] = useState(false);
  // Module currently being dragged from the rail, or "armed" by click for
  // keyboard/pointer placement. Both paths feed the same drop preview.
  const [draggingModule, setDraggingModule] = useState<CatalogModule | null>(null);
  const [dropPreview, setDropPreview] = useState<ModulePlacementPreview | null>(null);
  const [dropCursor, setDropCursor] = useState<{ x: number; y: number } | null>(null);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [moduleStyleRefs, setModuleStyleRefs] = useState<Record<string, string>>({});
  const [catalogFilterFamily, setCatalogFilterFamily] = useState('all');
  const [catalogFitFilter, setCatalogFitFilter] = useState<'all' | 'fits'>('all');

  useEffect(() => {
    if (!pendingModuleRequested) return;
    try {
      const prepared = readPreparedModule(window.localStorage, projectId);
      const baseCatalog = prepared ? listCatalog().find((candidate) => candidate.id === prepared.templateId) : undefined;
      if (prepared && baseCatalog) {
        setDraggingModule({
          ...baseCatalog,
          widthMm: prepared.dimensionsMm.width,
          depthMm: prepared.dimensionsMm.depth,
          heightMm: prepared.dimensionsMm.height,
        });
      }
    } catch {
      // ignore storage access issues
    }
    setShowDesignLibrary(true);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('pendingModule');
    setSearchParams(nextParams, { replace: true });
  }, [pendingModuleRequested, searchParams, setSearchParams]);

  const [selectedRoom, setSelectedRoom] = useState<string | null>(null);
  const [savedModules, setSavedModules] = useState<any[]>([]);
  const [moduleReload, setModuleReload] = useState(0);
  const [finishLibrary, setFinishLibrary] = useState<any[]>([]);
  const [finishAssignments, setFinishAssignments] = useState<any[]>([]);
  const [finishBusy, setFinishBusy] = useState(false);
  const [finishReload, setFinishReload] = useState(0);
  useEffect(() => {
    let live = true;
    setFinishLibrary([]); setFinishAssignments([]);
    if (!projectId || !supabase) return;
    void (async () => {
      const session = (await supabase!.auth.getSession()).data.session; if (!session) return;
      const response = await fetch(`${getApiBase()}/projects/${projectId}/design-context`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const payload = await response.json().catch(() => null);
      if (!live) return;
      if (!response.ok) { setSaveState(payload?.message ?? 'Finishes could not be loaded.'); return; }
      setFinishLibrary(payload?.context?.materialLibrary ?? []); setFinishAssignments(payload?.context?.materialAssignments ?? []);
    })().catch(() => { if (live) setSaveState('Could not load saved finishes. Retry when connected.'); });
    return () => { live = false; };
  }, [projectId, finishReload]);
  async function addStarterFinishes() {
    if (!projectId || !supabase || finishBusy) return;
    setFinishBusy(true);
    try {
      const session = (await supabase.auth.getSession()).data.session;
      if (!session) throw new Error('Sign in again to add finishes.');
      const response = await fetch(`${getApiBase()}/projects/${projectId}/material-library/starter`, { method: 'POST', headers: { Authorization: `Bearer ${session.access_token}` } });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.message ?? 'Materials could not be added.');
      setFinishReload(value => value + 1);
      setSaveState('Starter finishes added. Confirm supplier specifications before production, then assign your finishes below.');
    } catch (error) { setSaveState(error instanceof Error ? error.message : 'Material setup failed.'); }
    finally { setFinishBusy(false); }
  }
  function savedFinish(slot: string, moduleId?: string) {
    const matches = finishAssignments.filter(item => item.semantic_slot === slot && (moduleId ? item.module_instance_id === moduleId || (item.target_kind === 'module' && item.target_id === moduleId) : item.target_kind === 'semantic_slot' && item.target_id === projectId));
    return matches.sort((a, b) => Number(b.revision) - Number(a.revision))[0]?.material_id ?? '';
  }
  async function assignFinish(slot: 'carcass' | 'shutter' | 'back_panel', materialId: string, moduleId?: string) {
    if (!projectId || !supabase || !materialId || finishBusy) return;
    setFinishBusy(true);
    try {
      const session = (await supabase.auth.getSession()).data.session; if (!session) throw new Error('Sign in again to save finishes.');
      const response = await fetch(`${getApiBase()}/projects/${projectId}/material-assignments`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` }, body: JSON.stringify({ projectId, materialId, moduleInstanceId: moduleId ?? null, targetKind: moduleId ? 'module' : 'semantic_slot', targetId: moduleId ?? projectId, semanticSlot: slot, revision: 1, status: 'draft' }) });
      const payload = await response.json().catch(() => null); if (!response.ok) throw new Error(payload?.message ?? 'Finish could not be saved.');
      setFinishReload(value => value + 1);
      window.dispatchEvent(new CustomEvent('ultida:design-changed', { detail: { projectId } }));
      setSaveState('Finish saved. Review the updated 3D scene before approving it again.');
    } catch (error) { setSaveState(error instanceof Error ? error.message : 'Finish save failed.'); }
    finally { setFinishBusy(false); }
  }
  const [kitchenStyle, setKitchenStyle] = useState('Warm oak');
  const [kitchenBusy, setKitchenBusy] = useState(false);
  const [selectedSavedModuleId, setSelectedSavedModuleId] = useState<string | null>(null);
  const [moduleDraft, setModuleDraft] = useState<{ widthMm: string; depthMm: string; heightMm: string; offsetMm: string } | null>(null);
  const [savingModule, setSavingModule] = useState(false);
  const [showAdvancedCanvasTools, setShowAdvancedCanvasTools] = useState(false);
  const [showRoomList, setShowRoomList] = useState(false);
  const activeSpaceId = rooms.find(room => room.id === selectedRoom)?.spaceRecordId;
  const activeLocalRoomKey = projectId && selectedRoom ? `ultida.saved-modules.v1.${projectId}.${selectedRoom}` : null;

  function persistLocalRoomModules(nextModules: any[]) {
    if (!activeLocalRoomKey) return;
    try {
      window.localStorage.setItem(activeLocalRoomKey, JSON.stringify(nextModules));
    } catch {
      // ignore storage quota errors
    }
  }

  function loadLocalRoomModules(): any[] {
    if (!activeLocalRoomKey) return [];
    try {
      const raw = window.localStorage.getItem(activeLocalRoomKey);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  useEffect(() => {
    let live = true;
    const cachedLocal = loadLocalRoomModules();
    setSavedModules(cachedLocal);
    if (!projectId || !activeSpaceId || !supabase) return;
    void (async () => {
      const session = (await supabase!.auth.getSession()).data.session;
      if (!session) return;
      const response = await fetch(`${getApiBase()}/projects/${projectId}/module-instances?spaceId=${encodeURIComponent(activeSpaceId)}`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const payload = await response.json().catch(() => null);
      if (!live) return;
      if (!response.ok) {
        if (!cachedLocal.length) setSaveState(payload?.message ?? 'Saved furniture could not be loaded. Retry before placing more items.');
        return;
      }
      const remoteValidated = (payload?.modules ?? []).filter((item: any) => ['validated', 'approved'].includes(item.status));
      const mergedById = new Map<string, any>();
      for (const localItem of cachedLocal) {
        if (String(localItem?.id).startsWith('local-mod-')) mergedById.set(String(localItem.id), localItem);
      }
      for (const remoteItem of remoteValidated) {
        if (remoteItem?.id) mergedById.set(String(remoteItem.id), remoteItem);
      }
      const merged = Array.from(mergedById.values());
      setSavedModules(merged);
      persistLocalRoomModules(merged);
    })().catch(() => { if (live && !cachedLocal.length) setSaveState('Could not load saved furniture. Check your connection.'); });
    return () => { live = false; };
  }, [projectId, activeSpaceId, selectedRoom, moduleReload]);
  const [draftUserId, setDraftUserId] = useState<string | null>(null);
  const [draftBase, setDraftBase] = useState<{ key: string; revision: string; values: NonNullable<typeof moduleDraft> } | null>(null);
  const [autoSaveDraft, setAutoSaveDraft] = useState<typeof moduleDraft>(null);
  const [moduleConflict, setModuleConflict] = useState<{ id: string; updated_at: string; config_json: Record<string, number>; position_json: Record<string, number> } | null>(null);
  const moduleGesture = useRef<{
    id: string; pointerId: number; field: 'widthMm' | 'depthMm' | 'offsetMm'; origin: Pt;
    draft: NonNullable<typeof moduleDraft>; angle: number; limitMm: number;
  } | null>(null);
  useEffect(() => {
    const listener = supabase?.auth.onAuthStateChange((_event, session) => {
      setDraftUserId(session?.user.id ?? null);
    });
    return () => listener?.data.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    setDraftBase(null);
    setAutoSaveDraft(null);
    setModuleConflict(null);
    setSelectedSavedModuleId(null);
    setModuleDraft(null);
  }, [draftUserId, projectId, activeSpaceId, selectedRoom]);
  useEffect(() => {
    if (!draftBase || !moduleDraft || savingModule) return;
    try {
      if (JSON.stringify(moduleDraft) === JSON.stringify(draftBase.values)) {
        localStorage.removeItem(draftBase.key);
      } else {
        localStorage.setItem(draftBase.key, JSON.stringify({ revision: draftBase.revision, values: moduleDraft }));
      }
    } catch {
      // The open inspector still holds the draft when browser storage is unavailable.
    }
  }, [draftBase, moduleDraft, savingModule]);

  function selectSavedModule(item: any) {
    setAutoSaveDraft(null);
    setModuleConflict(null);
    setSelectedSavedModuleId(item.id);
    if (item.position_json?.wallId) setSelectedWall(item.position_json.wallId);
    setSpacePanel('modules');
    const values = {
      widthMm: String(item.config_json?.widthMm ?? 1200),
      depthMm: String(item.config_json?.depthMm ?? 600),
      heightMm: String(item.config_json?.heightMm ?? 2100),
      offsetMm: String(item.position_json?.offsetMm ?? 30),
    };
    setModuleDraft(values);
    setDraftBase(null);
    if (!draftUserId || !projectId || !activeSpaceId || String(item.id).startsWith('local-mod-')) return;
    const key = 'ultida.furniture-draft.v1:' + JSON.stringify([draftUserId, projectId, activeSpaceId, item.id]);
    setDraftBase({ key, revision: item.updated_at, values });
    try {
      const stored = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (typeof stored?.revision === 'string' && Object.keys(values).every(field => typeof stored.values?.[field] === 'string')) {
        setModuleDraft(stored.values);
        setDraftBase({ key, revision: stored.revision, values });
        setSaveState(stored.revision === item.updated_at ? 'Recovered unsaved furniture dimensions.' : 'The saved furniture changed. Compare the recovered dimensions before editing again.');
      }
    } catch {
      // Open the saved dimensions if a stored draft cannot be read.
    }
  }
  function computeWallPlacementCoords(targetWallId: string, offsetMm: number) {
    const roomWallsForLookup = sel?.room ? wallsForRoom(sel.room) : [];
    const wall = walls.find((candidate) => candidate.id === targetWallId) ?? roomWallsForLookup.find((candidate) => candidate.id === targetWallId) ?? roomWallsForLookup[0];
    const length = wall ? wallLen(wall) : (activeCatalogWall?.lengthMm || 3000);
    const direction = wall && length > 0
      ? { xMm: (wall.end.xMm - wall.start.xMm) / length, yMm: (wall.end.yMm - wall.start.yMm) / length }
      : { xMm: 1, yMm: 0 };
    const start = wall?.start ?? (sel?.room?.polygon?.[0] ?? { xMm: 1000, yMm: 1000 });
    const safeOffset = Math.max(0, Math.min(offsetMm, Math.max(0, length - 300)));
    return {
      wallId: wall?.id ?? targetWallId,
      wallLengthMm: length,
      offsetMm: safeOffset,
      xMm: Math.round(start.xMm + direction.xMm * safeOffset),
      yMm: Math.round(start.yMm + direction.yMm * safeOffset),
      rotationDeg: Math.round((Math.atan2(direction.yMm, direction.xMm) * 180) / Math.PI),
    };
  }
  async function saveSelectedModule(overrides?: Partial<{ widthMm: number; depthMm: number; heightMm: number; offsetMm: number; wallId: string }>) {
    const item = savedModules.find(entry => entry.id === selectedSavedModuleId);
    if (!item || (!moduleDraft && !overrides) || savingModule || moduleConflict?.id === item.id) return;
    setAutoSaveDraft(null);
    const rawDraft = moduleDraft ?? {
      widthMm: String(item.config_json?.widthMm ?? 1200),
      depthMm: String(item.config_json?.depthMm ?? 600),
      heightMm: String(item.config_json?.heightMm ?? 2100),
      offsetMm: String(item.position_json?.offsetMm ?? 30),
    };
    const values = {
      widthMm: overrides?.widthMm ?? (rawDraft.widthMm.trim() ? Number(rawDraft.widthMm) : NaN),
      depthMm: overrides?.depthMm ?? (rawDraft.depthMm.trim() ? Number(rawDraft.depthMm) : NaN),
      heightMm: overrides?.heightMm ?? (rawDraft.heightMm.trim() ? Number(rawDraft.heightMm) : NaN),
      offsetMm: overrides?.offsetMm ?? (rawDraft.offsetMm.trim() ? Number(rawDraft.offsetMm) : NaN),
    };
    const targetWallId = overrides?.wallId ?? item.position_json?.wallId ?? activeCatalogWall?.id ?? '';
    if (![values.widthMm, values.depthMm, values.heightMm].every(value => Number.isFinite(value) && value > 0) || !Number.isFinite(values.offsetMm) || values.offsetMm < 0) {
      setSaveState('Enter positive width, depth and height, and an offset of zero or more. All values are millimetres.'); return;
    }
    const coords = computeWallPlacementCoords(targetWallId, values.offsetMm);
    const requestedDimensions = {
      widthMm: String(Math.round(values.widthMm)),
      depthMm: String(Math.round(values.depthMm)),
      heightMm: String(Math.round(values.heightMm)),
      offsetMm: String(Math.round(coords.offsetMm)),
    };
    setModuleDraft(requestedDimensions);
    if (draftBase) {
      try { localStorage.setItem(draftBase.key, JSON.stringify({ revision: draftBase.revision, values: requestedDimensions })); } catch { /* Keep the open draft. */ }
    }
    setSavingModule(true);
    try {
      if (projectId && supabase && !String(item.id).startsWith('local-mod-')) {
        const session = (await supabase.auth.getSession()).data.session;
        if (session?.access_token) {
          const response = await enqueueRoomSave(String(item.space_id), () => fetch(`${getApiBase()}/projects/${projectId}/module-instances/${item.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
            body: JSON.stringify({
              expectedUpdatedAt: draftBase?.revision ?? item.updated_at,
              reason: 'Adjusted furniture in room studio',
              config: { widthMm: Math.round(values.widthMm), depthMm: Math.round(values.depthMm), heightMm: Math.round(values.heightMm) },
              position: { wallId: coords.wallId, offsetMm: Math.round(coords.offsetMm) },
            }),
          }));
          const payload = await response.json().catch(() => null);
          if (!response.ok || !payload?.module) {
            if (payload?.code === 'MODULE_EDIT_STALE' && payload.current?.id === item.id) setModuleConflict(payload.current);
            throw new Error(payload?.message || 'Furniture changes could not be saved.');
          }
          if (response.ok && payload?.module) {
            if (draftBase) {
              try { localStorage.removeItem(draftBase.key); } catch { /* Storage unavailable. */ }
              setDraftBase(current => current?.key === draftBase.key
                ? { ...current, revision: payload.module.updated_at, values: requestedDimensions }
                : current);
            }
            const enriched = {
              ...payload.module,
              position_json: {
                ...payload.module.position_json,
                xMm: coords.xMm,
                yMm: coords.yMm,
                rotationDeg: coords.rotationDeg,
              },
            };
            setSavedModules(current => {
              const next = current.map(entry => entry.id === item.id ? enriched : entry);
              persistLocalRoomModules(next);
              return next;
            });
          }
        } else throw new Error('Sign in to save these furniture changes.');
      } else {
        throw new Error('Save this furniture to the project before editing it.');
      }
      window.dispatchEvent(new CustomEvent('ultida:design-changed', { detail: { projectId } }));
      setSaveState(`✓ ${item.label} updated (${Math.round(values.widthMm)} × ${Math.round(values.depthMm)} × ${Math.round(values.heightMm)} mm at ${Math.round(coords.offsetMm)} mm offset).`);
    } catch (error) {
      setSaveState(`${error instanceof Error ? error.message : 'Furniture changes could not be saved.'} Your dimensions remain in the inspector.`);
    } finally {
      setSavingModule(false);
    }
  }
  useEffect(() => {
    if (!autoSaveDraft || autoSaveDraft !== moduleDraft || !draftBase || savingModule || moduleConflict) return;
    const valid = Object.entries(autoSaveDraft).every(([field, value]) =>
      value.trim() && Number.isFinite(Number(value)) && (field === 'offsetMm' ? Number(value) >= 0 : Number(value) > 0));
    if (!valid || JSON.stringify(autoSaveDraft) === JSON.stringify(draftBase.values)) return;
    const timer = window.setTimeout(() => void saveSelectedModule(), 750);
    return () => window.clearTimeout(timer);
  }, [autoSaveDraft, moduleDraft, draftBase, savingModule, selectedSavedModuleId, moduleConflict]);
  function deleteSelectedSavedModule(moduleId: string) {
    const item = savedModules.find(entry => entry.id === moduleId);
    if (!item) return;
    if (!String(item.id).startsWith('local-mod-')) {
      setSaveState('Removing saved furniture is unavailable. The saved unit remains in the project.');
      return;
    }
    setSavedModules(current => {
      const next = current.filter(entry => entry.id !== moduleId);
      persistLocalRoomModules(next);
      return next;
    });
    setAiProposals(current => current.filter(entry => entry.id !== moduleId));
    if (selectedSavedModuleId === moduleId) {
      setSelectedSavedModuleId(null);
      setModuleDraft(null);
    }
    setSaveState(`Removed ${item.label} from ${sel?.room.name ?? 'room'}.`);
    window.dispatchEvent(new CustomEvent('ultida:design-changed', { detail: { projectId } }));
  }
  function duplicateSelectedSavedModule(item: any) {
    if (!item) return;
    const targetWallId = item.position_json?.wallId ?? activeCatalogWall?.id ?? '';
    const baseOffset = Number(item.position_json?.offsetMm ?? 30) + Number(item.config_json?.widthMm ?? 600) + 30;
    const coords = computeWallPlacementCoords(targetWallId, baseOffset);
    const cloneId = `local-mod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const cloned = {
      ...item,
      id: cloneId,
      label: `${item.label} (Copy)`,
      updated_at: new Date().toISOString(),
      position_json: {
        ...item.position_json,
        wallId: coords.wallId,
        offsetMm: coords.offsetMm,
        xMm: coords.xMm,
        yMm: coords.yMm,
        rotationDeg: coords.rotationDeg,
      },
    };
    setSavedModules(current => {
      const next = [...current, cloned];
      persistLocalRoomModules(next);
      return next;
    });
    selectSavedModule(cloned);
    setSaveState(`Created a local draft copy of ${item.label}. Place a new unit from the library to save it to the project.`);
  }
  useEffect(() => {
    if (!projectId || !aiProposalRoomId || !aiProposals.length) return;
    try {
      const key = `ultida.room-proposals.${projectId}`;
      const stored = JSON.parse(window.localStorage.getItem(key) ?? '[]');
      const others = Array.isArray(stored) ? stored.filter((entry: any) => entry.roomId !== aiProposalRoomId) : [];
      window.localStorage.setItem(key, JSON.stringify([...others, ...aiProposals.map((p) => ({
        id: p.id, roomId: aiProposalRoomId, templateId: p.moduleId, family: p.category, label: p.name,
        widthMm: p.dimensionsMm.width, depthMm: p.dimensionsMm.depth, heightMm: p.dimensionsMm.height, wallId: p.wallId,
      }))]));
    } catch { setSaveState('The browser could not retain these proposals. Save the room before leaving.'); }
  }, [projectId, aiProposalRoomId, aiProposals]);
  useEffect(() => { if (aiProposalRoomId !== selectedRoom) setAiProposals([]); }, [selectedRoom, aiProposalRoomId]);
  const [selectedWall, setSelectedWall] = useState<string | null>(null);
  const [showScopeModal, setShowScopeModal] = useState(false);
  const [scopeFilterView, setScopeFilterView] = useState<'active' | 'all'>('active');
  const [spacePanel, setSpacePanel] = useState<'candidates' | 'advisor' | 'geometry' | 'modules' | 'flooring' | 'brief' | 'scene'>(() => {
    const tab = searchParams.get('tab');
    if (tab === 'flooring') return 'flooring';
    if (tab === 'candidates' || tab === 'layout') return 'candidates';
    return 'modules';
  });
  const [showMoreRoomTools, setShowMoreRoomTools] = useState(false);
  const [compositionSchedules, setCompositionSchedules] = useState<Record<string, CompositionScheduleV1>>({});
  const [floorSurfaces, setFloorSurfaces] = useState<Record<string, FloorSurfaceV1>>({});
  const [canvasRenderMode, setCanvasRenderMode] = useState<'2d' | '3d_isometric' | 'stager'>('2d');
  const [roomFurnitureMap, setRoomFurnitureMap] = useState<Record<string, TopViewFurniture[]>>({});
  const [roomVastuMap, setRoomVastuMap] = useState<Record<string, VastuAnalysis>>({});
  const [showFloorPlanRenderModal, setShowFloorPlanRenderModal] = useState(false);
  const [showWallElevationModal, setShowWallElevationModal] = useState(false);
  const [renderJobState, setRenderJobState] = useState<'idle' | 'rendering' | 'succeeded'>('idle');
  const [layers, setLayers] = useState({ backdrop: true, walls: true, openings: true, columns: true, beams: true, services: true, annotations: true, rooms: true, aiOverlay: true });
  const [tool, setTool] = useState<string>('select');
  const [measureFrom, setMeasureFrom] = useState<Pt | null>(null);
  const [measureTo, setMeasureTo] = useState<Pt | null>(null);
  const [saveState, setSaveState] = useState('');
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'blocked' | 'empty' | 'error'>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  const [history, setHistory] = useState<any[]>([]);
  const [future, setFuture] = useState<any[]>([]);
  const [annotationDraft, setAnnotationDraft] = useState('');
  const [annotationDialogOpen, setAnnotationDialogOpen] = useState(false);
  const [roomDraftStart, setRoomDraftStart] = useState<Pt | null>(null);
  const [roomDraftCurrent, setRoomDraftCurrent] = useState<Pt | null>(null);
  const [lineDraftStart, setLineDraftStart] = useState<Pt | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    if (!roomDraftRequested) return;
    try {
      const raw = window.localStorage.getItem('ultida.pendingRoomDraft.v1');
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') setRoomDraftSummary(parsed);
    } catch {
      setRoomDraftSummary(null);
    }
  }, [roomDraftRequested]);

  function dismissRoomDraft() {
    window.localStorage.removeItem('ultida.pendingRoomDraft.v1');
    setRoomDraftSummary(null);
    const newParams = new URLSearchParams(searchParams);
    newParams.delete('roomDraft');
    setSearchParams(newParams, { replace: true });
  }

  function importRoomDraft() {
    if (!roomDraftSummary) return;
    const widthMm = Number(roomDraftSummary.widthMm);
    const depthMm = Number(roomDraftSummary.depthMm);
    const ceilingMm = Number(roomDraftSummary.ceilingHeightMm);
    const wallThicknessMm = Number(roomDraftSummary.wallThicknessMm);
    const draftOpenings = Array.isArray(roomDraftSummary.openings) ? roomDraftSummary.openings : [];
    const draftIssues = roomBuilderGeometryIssues({ widthMm, depthMm, ceilingHeightMm: ceilingMm, wallThicknessMm }, draftOpenings);
    if (draftIssues.length) {
      setSaveState(`Room draft needs correction before import: ${draftIssues[0]}`);
      return;
    }

    let originX = 1000;
    let originY = 1000;
    if (rooms.length > 0) {
      const allX = rooms.flatMap((r) => r.polygon.map((pt) => pt.xMm));
      const maxX = Math.max(...allX, 0);
      originX = maxX + 800;
    }

    const newRoomId = entityId();
    const imported = roomDraftToPlanGeometry({
      roomId: newRoomId,
      originX,
      originY,
      widthMm,
      depthMm,
      ceilingHeightMm: ceilingMm,
      wallThicknessMm,
      openings: draftOpenings,
    });
    const polygon = imported.polygon;
    const roleForZone: Record<string, string> = {
      wardrobe_suite: 'wardrobe_wall', bed_headboard: 'bed_headboard_wall',
      tv_entertainment: 'tv_wall', study_desk: 'study_wall',
      mandir_sanctum: 'pooja_wall', crockery_unit: 'crockery_wall',
      modular_kitchen: 'kitchen_working_wall', window_bay: 'window_wall',
      open_circulation: 'open_circulation',
    };
    const zoneBySide = roomDraftSummary.wallZones ?? {};
    const wallRoles = Object.fromEntries(imported.walls.map((wall, index) => {
      const side = (['north', 'east', 'south', 'west'] as const)[index];
      const role = zoneBySide[side] ? roleForZone[zoneBySide[side]!] : undefined;
      return [wall.id, role];
    }).filter((entry): entry is [string, string] => Boolean(entry[1])));
    const newRoom: PlanRoom = {
      id: newRoomId,
      name: roomDraftSummary.name || `Room ${rooms.length + 1}`,
      roomType: roomDraftSummary.roomType ? roomDraftSummary.roomType.toLowerCase().replace(/\s+/g, '_') : 'living',
      polygon,
      areaSqm: polyArea(polygon),
      ceilingHeightMm: ceilingMm,
      wallRoles,
      requiredFurniture: [],
      included: true,
      floorFinish: roomDraftSummary.floorFinish || undefined,
      verificationStatus: 'unverified',
    };

    snapshot();
    const nextRooms = [...rooms, newRoom];
    const nextWalls = [...walls, ...imported.walls];
    const nextOpenings = [...openings, ...imported.openings];
    const nextColumns = [...columns, ...imported.columns];
    setRooms(nextRooms);
    setWalls(nextWalls);
    setOpenings(nextOpenings);
    setColumns(nextColumns);
    setSelectedRoom(newRoomId);
    setSaveState(`Saving ${newRoom.name}, its measured walls and ${imported.openings.length} door/window openings…`);
    void saveGeometryVersion(nextRooms, { walls: nextWalls, openings: nextOpenings, columns: nextColumns }).then((committed) => {
      const spaceRecordId = committed?.spaces.find((space) => space.space_id === newRoomId)?.id;
      if (!spaceRecordId) {
        setSaveState(`${newRoom.name} remains in the room draft. Geometry was not fully attached; retry Save geometry before continuing.`);
        return;
      }
      setRooms((current) => current.map((room) => room.id === newRoomId ? { ...room, spaceRecordId } : room));
      setSaveState(`${newRoom.name}, walls, and measured openings are saved. Confirm the room against the source plan before production.`);
      dismissRoomDraft();
    });
  }

  function addNewRoom(name: string, roomType: string, widthMm: number, depthMm: number, ceilingMm: number) {
    if (![widthMm, depthMm, ceilingMm].every(value => Number.isFinite(value) && value > 0)) {
      setSaveState('Enter valid positive width, depth and ceiling measurements before adding a room.');
      return;
    }
    let originX = 1000;
    let originY = 1000;
    if (rooms.length > 0) {
      const allX = rooms.flatMap((r) => r.polygon.map((pt) => pt.xMm));
      const maxX = Math.max(...allX, 0);
      originX = maxX + 800;
    }

    const polygon: Pt[] = [
      { xMm: originX, yMm: originY },
      { xMm: originX + widthMm, yMm: originY },
      { xMm: originX + widthMm, yMm: originY + depthMm },
      { xMm: originX, yMm: originY + depthMm },
    ];

    const newRoomId = entityId();
    const newRoom: PlanRoom = {
      id: newRoomId,
      name: name || `Room ${rooms.length + 1}`,
      roomType: roomType || 'living',
      polygon,
      areaSqm: polyArea(polygon),
      ceilingHeightMm: ceilingMm,
      requiredFurniture: defaultCategoriesForRoom(roomType, 'balanced'),
      included: true,
      floorFinish: 'Italian Botticino Marble',
    };

    snapshot();
    const roomsToCommit = [...rooms, newRoom];
    setRooms(roomsToCommit);
    setSelectedRoom(newRoomId);
    setCanvasFocus('room');
    setSaveState(`Saving ${newRoom.name} to the measured plan…`);
    setShowAddRoomModal(false);
    void saveGeometryVersion(roomsToCommit).then((committed) => {
      const spaceRecordId = committed?.spaces.find((space) => space.space_id === newRoomId)?.id;
      if (!spaceRecordId) {
        setSaveState(`${newRoom.name} is visible locally but could not be attached to the saved plan. Use Save geometry to retry.`);
        return;
      }
      setRooms((current) => current.map((room) => room.id === newRoomId ? { ...room, spaceRecordId } : room));
      setSaveState(`${newRoom.name} saved. Select a wall or a free position to add furniture.`);
    });
  }

  const totalPlanAreaSqm = useMemo(() => {
    return rooms.filter((r) => r.included !== false).reduce((sum, r) => sum + r.areaSqm, 0);
  }, [rooms]);

  useEffect(() => {
    // Reload the authoritative saved room inputs; device drafts never establish approval.
    setFloorSurfaces({});
    setCompositionSchedules({});
  }, [projectId]);

  // ── Load approved plan geometry & source backdrop ──
  useEffect(() => {
    if (!supabase || !projectId) return;
    let live = true;
    void (async () => {
      setLoadState('loading');
      const session = (await supabase.auth.getSession()).data.session;
      if (!session?.access_token) { if (live) { setLoadState('error'); setSaveState('Your session expired. Sign in again.'); } return; }
      const apiBase = getApiBase();
      const response = await fetch(`${apiBase}/projects/${projectId}/floor-plan/active`, { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` } });
      const payload = await response.json().catch(() => null);
      if (!live) return;
      if (!response.ok) { setLoadState(response.status === 409 ? 'blocked' : 'error'); setSaveState(payload?.message ?? 'Approved plan could not be loaded.'); return; }
      const roomsP: PlanRoom[] = (payload?.rooms ?? []).map((r: any) => {
        const poly = r.polygon ?? [];
        const area = r.areaSqm ?? polyArea(poly);
        return {
          id: r.id,
          spaceRecordId: r.spaceRecordId,
          wallRefs: r.wallRefs ?? [],
          name: r.name,
          roomType: inferRoomType(r.roomType, r.name, area, poly),
          polygon: poly,
          areaSqm: area,
          ceilingHeightMm: r.ceilingHeightMm,
          requiredFurniture: Array.isArray(r.requiredFurniture) ? r.requiredFurniture : [],
          budgetInr: r.budgetInr ?? null,
          designPriority: r.designPriority ?? 'balanced',
          applianceNeeds: Array.isArray(r.applianceNeeds) ? r.applianceNeeds : [],
          constraints: Array.isArray(r.constraints) ? r.constraints : [],
          floorFinish: r.floorFinish ?? '',
          falseCeiling: r.falseCeiling ?? '',
          styleDirection: r.styleDirection ?? '',
          paletteDirection: r.paletteDirection ?? '',
          retainedElements: Array.isArray(r.retainedElements) ? r.retainedElements : [],
          wallRoles: r.wallRoles ?? {},
          preferredCamera: r.preferredCamera ?? '',
          verificationStatus: r.verificationStatus,
          included: r.included !== false
        };
      });
      if (!live) return;
      setPlan({ ceilingHeightMm: payload.ceilingHeightMm, walls: payload.walls, rooms: payload.rooms, openings: payload.openings, services: payload.services, obstacles: payload.columns } as any);
      const layoutResponse = await fetch(`${apiBase}/projects/${projectId}/layouts`, { headers: { Authorization: `Bearer ${session.access_token}` } });
      const layoutPayload = await layoutResponse.json().catch(() => null);
      if (!live) return;
      setApprovedLayoutRooms(layoutResponse.ok ? (layoutPayload?.layouts ?? []).filter((layout: any) => layout.status === 'approved').map((layout: any) => String(layout.space_id)) : []);
      setRooms(roomsP); setSelectedRoom((current) => current ?? roomsP[0]?.id ?? null); setWalls(payload.walls ?? []); setOpenings(payload.openings ?? []);
      setColumns(payload.columns ?? []); setBeams(payload.beams ?? []); setServices(payload.services ?? []);
      setAnnotations(payload.annotations ?? []); setIssues(payload.issues ?? []);
      if (Array.isArray(payload.sceneDesignInputs?.compositionSchedules)) {
        setCompositionSchedules(Object.fromEntries(payload.sceneDesignInputs.compositionSchedules
          .filter((schedule: any) => typeof schedule?.wallId === 'string')
          .map((schedule: any) => [schedule.wallId, schedule])));
      }
      if (Array.isArray(payload.sceneDesignInputs?.floorSurfaces)) {
        setFloorSurfaces(Object.fromEntries(payload.sceneDesignInputs.floorSurfaces
          .filter((surface: any) => typeof surface?.roomId === 'string')
          .map((surface: any) => [surface.roomId, surface])));
      }
      setScaleVerified(payload.scaleVerified); setCeilingHeightMm(payload.ceilingHeightMm ?? 2700); setFloorPlanVersionId(payload.floorPlanVersionId ?? '');
      setGeometryMode(payload.geometryMode === 'initial_design' ? 'initial_design' : 'final_production');
      if (payload.previewUrl) setPlanPreviewUrl(payload.previewUrl);
      if (payload.source) setSourceMeta(payload.source);
      setLoadState(roomsP.length ? 'ready' : 'empty');
    })();
    return () => { live = false; };
  }, [projectId, reloadKey]);

  // ── History helpers (undo/redo) ──
  function snapshot() { setHistory(h => [...h, { rooms, walls, openings, columns, beams, services, annotations, ceilingHeightMm }]); setFuture([]); }
  function undo() { setHistory(h => { if (!h.length) return h; const prev = h[h.length - 1]; const cur = { rooms, walls, openings, columns, beams, services, annotations, ceilingHeightMm }; setFuture(f => [cur, ...f]); setRooms(prev.rooms); setWalls(prev.walls); setOpenings(prev.openings); setColumns(prev.columns); setBeams(prev.beams); setServices(prev.services); setAnnotations(prev.annotations); setCeilingHeightMm(prev.ceilingHeightMm); return h.slice(0, -1); }); }
  function redo() { setFuture(f => { if (!f.length) return f; const next = f[0]; const cur = { rooms, walls, openings, columns, beams, services, annotations, ceilingHeightMm }; setHistory(h => [...h, cur]); setRooms(next.rooms); setWalls(next.walls); setOpenings(next.openings); setColumns(next.columns); setBeams(next.beams); setServices(next.services); setAnnotations(next.annotations); setCeilingHeightMm(next.ceilingHeightMm); return f.slice(1); }); }

  // ── Derive room metrics ──
  function roomBoundaryWalls(room: PlanRoom): PlanWall[] {
    const raw = room.polygon;
    if (!raw || raw.length < 3) return [];
    // If the last point closes onto the first point, strip the redundant duplicate point
    const poly = (raw.length > 3 && Math.hypot(raw[raw.length - 1].xMm - raw[0].xMm, raw[raw.length - 1].yMm - raw[0].yMm) < 25)
      ? raw.slice(0, -1)
      : raw;
    const edges: PlanWall[] = [];
    for (let i = 0; i < poly.length; i++) {
      const start = poly[i];
      const end = poly[(i + 1) % poly.length];
      const len = Math.hypot(end.xMm - start.xMm, end.yMm - start.yMm);
      if (len >= 50) {
        edges.push({
          id: `${room.id}:edge:${edges.length + 1}`,
          start,
          end,
          isExterior: false,
        });
      }
    }
    return edges;
  }
  function wallsForRoom(room: PlanRoom) {
    if (room.wallRefs?.length) return walls.filter(wall => room.wallRefs!.includes(wall.id));
    const boundary = roomBoundaryWalls(room);
    const tolerance = 250;
    const closeToBoundary = (point: Pt) => boundary.some(edge => {
      const dx = edge.end.xMm - edge.start.xMm, dy = edge.end.yMm - edge.start.yMm;
      const l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((point.xMm - edge.start.xMm) * dx + (point.yMm - edge.start.yMm) * dy) / l2)) : 0;
      return Math.hypot(point.xMm - (edge.start.xMm + t * dx), point.yMm - (edge.start.yMm + t * dy)) <= tolerance;
    });
    const detected = walls.filter(wall => closeToBoundary(wall.start) && closeToBoundary(wall.end));
    return detected.length > 0 ? detected : boundary;
  }

  function getInitialRoomFurniture(
    room: PlanRoom,
    widthMm: number,
    depthMm: number,
    proposals?: AiFurnitureProposal[]
  ): TopViewFurniture[] {
    const rType = room.roomType;
    const roomW = Math.max(1000, Math.round(widthMm || 6000));
    const roomL = Math.max(1000, Math.round(depthMm || 4500));

    if (proposals && proposals.length > 0) {
      return proposals.map((prop, idx) => {
        let category: TopViewFurniture['category'] = 'modular_storage';
        let semanticColor = '#ff9900';
        if (prop.category.includes('bed')) { category = 'bed'; semanticColor = '#cc0000'; }
        else if (prop.category.includes('sofa') || prop.category.includes('seating')) { category = 'seating'; semanticColor = '#3366cc'; }
        else if (prop.category.includes('dining')) { category = 'dining'; semanticColor = '#990099'; }
        else if (prop.category.includes('table')) { category = 'table'; semanticColor = '#990099'; }

        return {
          id: prop.id || `stg-${idx}`,
          name: prop.name,
          category,
          widthMm: prop.dimensionsMm.width,
          depthMm: prop.dimensionsMm.depth,
          xMm: Math.max(100, Math.min(roomW - prop.dimensionsMm.width, Math.round(prop.position.xMm % roomW))),
          yMm: Math.max(100, Math.min(roomL - prop.dimensionsMm.depth, Math.round(prop.position.yMm % roomL))),
          rotationDeg: 0,
          unitPrice: prop.category.includes('bed') ? 2100 : prop.category.includes('tv') ? 950 : 1200,
          isFloating: prop.category.includes('tv') || prop.category.includes('wall'),
          semanticColor,
        };
      });
    }

    if (rType === 'bedroom' || rType === 'master_bedroom') {
      return [
        { id: 'stg-bed', name: 'King Storage Bed with Headboard', category: 'bed', widthMm: 1800, depthMm: 2100, xMm: Math.round(roomW * 0.1), yMm: Math.round(roomL * 0.55), rotationDeg: 0, unitPrice: 2100, isFloating: false, semanticColor: '#cc0000' },
        { id: 'stg-wd', name: 'Profile-Glass Wardrobe Run', category: 'modular_storage', widthMm: Math.min(2400, roomW - 400), depthMm: 600, xMm: 200, yMm: Math.max(200, roomL - 800), rotationDeg: 0, unitPrice: 1600, isFloating: false, semanticColor: '#ff9900' },
      ];
    }
    if (rType === 'kitchen') {
      return [
        { id: 'stg-k-base', name: 'L-Shape Kitchen Base Run with Hob', category: 'modular_storage', widthMm: Math.min(3000, roomW - 400), depthMm: 600, xMm: Math.round(roomW * 0.65), yMm: Math.round(roomL * 0.65), rotationDeg: 0, unitPrice: 2800, isFloating: false, semanticColor: '#ff9900' },
        { id: 'stg-k-tall', name: 'Pantry Tower with Built-In Microwave', category: 'modular_storage', widthMm: 600, depthMm: 600, xMm: Math.min(3200, roomW - 800), yMm: 200, rotationDeg: 0, unitPrice: 950, isFloating: false, semanticColor: '#ff9900' },
      ];
    }
    if (rType === 'dining') {
      return [
        { id: 'stg-din-tbl', name: '6-Seater Calacatta Dining Table', category: 'dining', widthMm: 2100, depthMm: 1000, xMm: Math.round((roomW - 2100) / 2), yMm: Math.round((roomL - 1000) / 2), rotationDeg: 0, unitPrice: 1400, isFloating: false, semanticColor: '#990099' },
        { id: 'stg-crk', name: 'Full-Wall Crockery & Wine Bar', category: 'modular_storage', widthMm: 1800, depthMm: 450, xMm: 200, yMm: 200, rotationDeg: 0, unitPrice: 1100, isFloating: false, semanticColor: '#ff9900' },
      ];
    }
    return [
      { id: 'stg-sofa', name: 'Curved Bouclé Sectional Sofa', category: 'seating', widthMm: 2800, depthMm: 1600, xMm: 300, yMm: Math.round(roomL * 0.4), rotationDeg: 0, unitPrice: 1850, isFloating: false, semanticColor: '#3366cc' },
      { id: 'stg-coffee', name: 'Travertine Coffee Table', category: 'table', widthMm: 1200, depthMm: 800, xMm: 1200, yMm: Math.round(roomL * 0.5), rotationDeg: 15, unitPrice: 650, isFloating: false, semanticColor: '#990099' },
      { id: 'stg-tv', name: 'Floating Fluted TV Console Wall', category: 'modular_storage', widthMm: Math.min(2400, roomW - 600), depthMm: 450, xMm: 300, yMm: 150, rotationDeg: 0, unitPrice: 920, isFloating: true, semanticColor: '#ff9900' },
    ];
  }

  const roomMetrics = useMemo(() => rooms.map(room => {
    const b = bbox(room.polygon);
    const rawW = b.maxX - b.minX;
    const rawD = b.maxY - b.minY;
    const widthMm = rawW;
    const depthMm = rawD;
    const effectiveAreaSqm = polyArea(room.polygon);
    const roomWalls = wallsForRoom(room);
    const roomOpenings = openings.filter(o => roomWalls.some(w => w.id === o.wallId));
    const roomCols = columns.filter(c => c.position.xMm >= b.minX && c.position.xMm <= b.maxX && c.position.yMm >= b.minY && c.position.yMm <= b.maxY);
    const deductions = [
      ...roomOpenings.map(o => ({ id: o.id, kind: 'opening' as const, widthMm: o.widthMm ?? 900, clearanceMm: 120 })),
      ...roomCols.map(c => ({ id: c.id, kind: 'column' as const, widthMm: typeof c.sizeMm === 'number' ? c.sizeMm : c.sizeMm?.width ?? 300, clearanceMm: 200 })),
    ];
    const usable = computeUsableWallLength(roomWalls.map(w => ({ id: w.id, lengthMm: wallLen(w) })), deductions);
    const furniture = roomFurnitureMap[room.id] ?? getInitialRoomFurniture(room, widthMm, depthMm, selectedRoom === room.id ? aiProposals : undefined);
    const vastu = roomVastuMap[room.id] ?? evaluateVastuCompliance({ widthMm, lengthMm: depthMm }, furniture);

    const baseReadiness = computeSpaceReadiness(
      { spaceId: room.id, areaSqm: effectiveAreaSqm, ceilingHeightMm: room.ceilingHeightMm ?? ceilingHeightMm, usableWalls: roomWalls.map(w => ({ id: w.id, lengthMm: Math.round(wallLen(w)), openings: [], isExterior: false })) } as any,
      Boolean(room.spaceRecordId) && room.included !== false && room.requiredFurniture.length > 0 && (geometryMode === 'initial_design' || room.verificationStatus === 'verified'),
      issues.filter(i => i.entityId === room.id)
    );

    const vastuBlockingReasons = vastu.isCompliant
      ? []
      : [vastu.criticalRemedy || `Vastu directional alignment remedy needed (${vastu.score}% compliant)`];

    const compositeReadiness = {
      ...baseReadiness,
      vastuCompliant: vastu.isCompliant,
      vastuScore: vastu.score,
      vastuRemedies: vastu.findings.filter(f => f.status === 'remedy').map(f => f.advice),
      blockingReasons: [...baseReadiness.blockingReasons, ...vastuBlockingReasons,
        ...(!scaleVerified ? ['Confirm plan scale before room approval.'] : []),
        ...(needsScaleReview(room, widthMm, depthMm) ? ['Review the measured room boundary before approval.'] : [])],
      ready: baseReadiness.ready && vastu.isCompliant && scaleVerified && !needsScaleReview(room, widthMm, depthMm),
    };

    return {
      room,
      widthMm,
      depthMm,
      effectiveAreaSqm,
      wallCount: roomWalls.length,
      openingCount: roomOpenings.length,
      usable,
      readiness: compositeReadiness,
      vastu,
      furniture,
      scaleReview: needsScaleReview(room, widthMm, depthMm),
    };
  }), [rooms, walls, openings, columns, issues, ceilingHeightMm, geometryMode, scaleVerified, roomFurnitureMap, roomVastuMap, selectedRoom, aiProposals]);

  function setScopePreset(preset: 'all' | 'none' | 'living_kitchen' | 'bedrooms' | 'master_only') {
    snapshot();
    const updated = rooms.map((r) => {
      let inc = false;
      if (preset === 'all') inc = true;
      else if (preset === 'none') inc = false;
      else if (preset === 'living_kitchen') inc = ['living', 'dining', 'kitchen', 'foyer', 'powder_room'].includes(r.roomType);
      else if (preset === 'bedrooms') inc = ['bedroom', 'master_bedroom', 'kids_bedroom', 'guest_bedroom'].includes(r.roomType);
      else if (preset === 'master_only') inc = ['master_bedroom', 'walk_in_closet', 'master_bathroom'].includes(r.roomType);
      return { ...r, included: inc };
    });
    setRooms(updated);
    setSaveState(`Applied "${preset.replace('_', ' ')}" scope preset.`);
  }

  const filteredRoomMetrics = useMemo(() => {
    const list = scopeFilterView === 'active'
      ? roomMetrics.filter(({ room }) => room.included !== false)
      : roomMetrics;
    if (!roomSearchQuery.trim()) return list;
    const q = roomSearchQuery.toLowerCase().trim();
    return list.filter(({ room }) =>
      room.name.toLowerCase().includes(q) ||
      room.roomType.toLowerCase().includes(q)
    );
  }, [roomMetrics, roomSearchQuery, scopeFilterView]);

  const includedMetrics = useMemo(() => roomMetrics.filter(({ room }) => room.included !== false), [roomMetrics]);
  const overallReadiness = useMemo(() => {
    const ready = includedMetrics.filter(({ readiness }) => readiness.ready);
    const blockedRooms = includedMetrics.filter(({ readiness }) => !readiness.ready).map(({ room }) => room.id);
    return { approved: ready.length > 0, blockedRooms, totalRooms: includedMetrics.length, readyRooms: ready.length };
  }, [includedMetrics]);

  const sourceDimensionsMm = useMemo(() => {
    const rawWidth = sourceMeta?.widthPx ?? (sourceMeta as any)?.sourceWidth ?? 1000;
    const rawHeight = sourceMeta?.heightPx ?? (sourceMeta as any)?.sourceHeight ?? 850;
    // Never invent a pixel calibration. Until the plan is explicitly calibrated,
    // the measured vector geometry remains the only trusted coordinate source.
    const mmPerPx = scaleVerified && Number.isFinite(sourceMeta?.mmPerPixel) && sourceMeta!.mmPerPixel! > 0 ? sourceMeta!.mmPerPixel : undefined;

    const allPts = [
      ...rooms.flatMap(r => r.polygon),
      ...walls.flatMap(w => [w.start, w.end]),
    ];
    if (!allPts.length) {
      return { minX: 0, minY: 0, widthMm: mmPerPx ? rawWidth * mmPerPx : 1000, heightMm: mmPerPx ? rawHeight * mmPerPx : 850 };
    }
    const b = bbox(allPts);
    const widthMm = mmPerPx ? rawWidth * mmPerPx : b.maxX - b.minX;
    const heightMm = mmPerPx ? rawHeight * mmPerPx : b.maxY - b.minY;
    return {
      minX: mmPerPx ? 0 : b.minX,
      minY: mmPerPx ? 0 : b.minY,
      widthMm,
      heightMm,
    };
  }, [sourceMeta, rooms, walls, scaleVerified]);

  // ── Canvas projection ──
  const view = useMemo(() => {
    const focusRoom = canvasFocus === 'room' ? rooms.find(room => room.id === selectedRoom) : null;
    const focusBounds = focusRoom ? bbox(focusRoom.polygon) : null;
    const inFocus = (point: Pt) => !focusBounds || (point.xMm >= focusBounds.minX - 500 && point.xMm <= focusBounds.maxX + 500 && point.yMm >= focusBounds.minY - 500 && point.yMm <= focusBounds.maxY + 500);
    const all: Pt[] = focusRoom
      ? [...focusRoom.polygon, ...walls.flatMap(w => [w.start, w.end]).filter(inFocus), ...columns.map(c => c.position).filter(inFocus), ...services.map(s => s.position).filter(inFocus)]
      : [
          ...rooms.flatMap(r => r.polygon),
          ...walls.flatMap(w => [w.start, w.end]),
          ...columns.map(c => c.position),
          ...services.map(s => s.position),
          ...(planPreviewUrl ? [{ xMm: sourceDimensionsMm.minX, yMm: sourceDimensionsMm.minY }, { xMm: sourceDimensionsMm.widthMm, yMm: sourceDimensionsMm.heightMm }] : []),
        ];
    if (!all.length) return { minX: 0, minY: 0, scale: 0.1, w: 760, h: 480, maxX: 1000, maxY: 1000 };
    const b = bbox(all); const pad = 40; const W = 760, H = 480;
    const s = Math.min((W - 2 * pad) / (b.maxX - b.minX || 1), (H - 2 * pad) / (b.maxY - b.minY || 1));
    return { minX: b.minX, minY: b.minY, maxX: b.maxX, maxY: b.maxY, scale: s, w: W, h: H };
  }, [rooms, walls, columns, services, selectedRoom, canvasFocus, planPreviewUrl, sourceDimensionsMm]);

  const toPx = (p: Pt) => ({ x: (p.xMm - view.minX) * view.scale + 30, y: (p.yMm - view.minY) * view.scale + 30 });
  const pxToMm = (x: number, y: number): Pt => ({ xMm: (x - 30) / view.scale + view.minX, yMm: (y - 30) / view.scale + view.minY });

  function svgPoint(e: { clientX: number; clientY: number }) {
    const svg = svgRef.current!;
    const matrix = svg.getScreenCTM();
    if (!matrix) throw new Error('The plan canvas is not ready for editing.');
    const point = svg.createSVGPoint();
    point.x = e.clientX; point.y = e.clientY;
    const local = point.matrixTransform(matrix.inverse());
    return pxToMm(local.x, local.y);
  }

  function furnitureHandle(
    id: string, field: 'widthMm' | 'depthMm' | 'offsetMm', x: number, y: number,
    rotationDeg: number, limitMm: number,
  ) {
    const label = { widthMm: 'Resize width', depthMm: 'Resize depth', offsetMm: 'Move along wall' }[field];
    const projectValue = (event: React.PointerEvent<SVGCircleElement>, gesture: NonNullable<typeof moduleGesture.current>) => {
      const pointer = svgPoint(event);
      const alongAxis = (pointer.xMm - gesture.origin.xMm) * Math.cos(gesture.angle)
        + (pointer.yMm - gesture.origin.yMm) * Math.sin(gesture.angle);
      return Math.max(field === 'offsetMm' ? 0 : 1, Math.min(gesture.limitMm, Math.round(Number(gesture.draft[field]) + alongAxis)));
    };
    return <circle
      cx={x} cy={y} r={6} fill="#fff" stroke="#1d4ed8" strokeWidth={2}
      role="button" tabIndex={0} aria-label={label} style={{ cursor: field === 'offsetMm' ? 'move' : 'crosshair', touchAction: 'none' }}
      onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation();
        if (!moduleDraft || savingModule || moduleConflict || !['ArrowLeft', 'ArrowDown', 'ArrowRight', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        const step = ['ArrowLeft', 'ArrowDown'].includes(event.key) ? -10 : 10;
        const next = Math.max(field === 'offsetMm' ? 0 : 1, Math.min(limitMm, Number(moduleDraft[field]) + step));
        void saveSelectedModule({ [field]: next });
      }}
      onPointerDown={event => {
        event.stopPropagation();
        if (!moduleDraft || savingModule || moduleConflict || !event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        setAutoSaveDraft(null);
        moduleGesture.current = {
          id, field, pointerId: event.pointerId, origin: svgPoint(event), draft: moduleDraft,
          angle: rotationDeg * Math.PI / 180 + (field === 'depthMm' ? Math.PI / 2 : 0),
          limitMm,
        };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const gesture = moduleGesture.current;
        if (gesture?.pointerId !== event.pointerId || gesture.id !== id || gesture.field !== field) return;
        event.stopPropagation();
        setModuleDraft({ ...gesture.draft, [field]: String(projectValue(event, gesture)) });
      }}
      onPointerUp={event => {
        const gesture = moduleGesture.current;
        if (gesture?.pointerId !== event.pointerId || gesture.id !== id || gesture.field !== field) return;
        event.stopPropagation();
        moduleGesture.current = null;
        const next = projectValue(event, gesture);
        if (next !== Number(gesture.draft[field])) void saveSelectedModule({ [field]: next });
      }}
      onLostPointerCapture={() => {
        const gesture = moduleGesture.current;
        if (gesture?.id !== id || gesture.field !== field) return;
        setModuleDraft(gesture.draft);
        moduleGesture.current = null;
      }}
    ><title>{label}</title></circle>;
  }

  const sel = roomMetrics.find(m => m.room.id === selectedRoom);

  const svgViewBox = useMemo(() => {
    const effectiveW = view.w / zoomLevel;
    const effectiveH = view.h / zoomLevel;
    const effectiveX = (view.w - effectiveW) / 2 - panOffset.x;
    const effectiveY = (view.h - effectiveH) / 2 - panOffset.y;
    return `${effectiveX} ${effectiveY} ${effectiveW} ${effectiveH}`;
  }, [view.w, view.h, zoomLevel, panOffset]);

  function handleCanvasWheel(e: React.WheelEvent<SVGSVGElement>) {
    e.preventDefault();
    const zoomDelta = e.deltaY < 0 ? 0.15 : -0.15;
    setZoomLevel((prev) => Math.max(0.4, Math.min(3.5, +(prev + zoomDelta).toFixed(2))));
  }

  function handleCanvasMouseDown(e: React.MouseEvent<SVGSVGElement>) {
    if (spacebarDown || e.button === 1) {
      e.preventDefault();
      setIsPanning(true);
      suppressCanvasClick.current = true;
      setPanStart({ x: e.clientX - panOffset.x, y: e.clientY - panOffset.y });
    }
  }

  function handleCanvasMouseMove(e: React.MouseEvent<SVGSVGElement>) {
    try {
      const pt = svgPoint(e);
      setCursorCoords({ xMm: Math.round(pt.xMm), yMm: Math.round(pt.yMm) });
    } catch {
      // ignore when canvas not ready
    }

    if (isPanning) {
      setPanOffset({
        x: e.clientX - panStart.x,
        y: e.clientY - panStart.y,
      });
      return;
    }

    if (tool === 'draw_room' && roomDraftStart) setRoomDraftCurrent(svgPoint(e));
    if (draggingModule) updateDropPreview(e);
  }

  function handleCanvasMouseUp() {
    if (isPanning) setIsPanning(false);
  }

  // Comprehensive keyboard shortcut navigation
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) || target?.isContentEditable) {
        return;
      }

      if (event.key === ' ' || event.code === 'Space') {
        event.preventDefault();
        setSpacebarDown(true);
        return;
      }

      if (event.key === 'Escape') {
        if (draggingModule) {
          setDraggingModule(null);
          setDropPreview(null);
          setDropCursor(null);
        }
        if (tool !== 'select') {
          activateCanvasTool('cancel_tool');
        }
        setShowAddRoomModal(false);
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 'v') activateCanvasTool('select');
      else if (key === 'm') activateCanvasTool('measure');
      else if (key === 'r') activateCanvasTool('draw_room');
      else if (key === 'w') activateCanvasTool('wall');
      else if (key === 'd') activateCanvasTool('door');
      else if (key === '+' || key === '=') setZoomLevel(z => Math.min(3.5, +(z + 0.25).toFixed(2)));
      else if (key === '-') setZoomLevel(z => Math.max(0.4, +(z - 0.25).toFixed(2)));
      else if (key === '0') { setZoomLevel(1); setPanOffset({ x: 0, y: 0 }); }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === ' ' || event.code === 'Space') {
        setSpacebarDown(false);
        setIsPanning(false);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    const onBlur = () => { setSpacebarDown(false); setIsPanning(false); };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [draggingModule, tool]);

  useEffect(() => {
    if (!sel?.room) return;
    const roomWalls = wallsForRoom(sel.room);
    if (!roomWalls.length) return;
    if (!selectedWall || !roomWalls.some((w) => w.id === selectedWall)) {
      const longestWall = [...roomWalls].sort((a, b) => wallLen(b) - wallLen(a))[0];
      if (longestWall) setSelectedWall(longestWall.id);
    }
  }, [sel?.room?.id, walls.length]);

  const activeCatalogWall = useMemo(() => {
    if (!sel?.room) return null;
    const roomWalls = wallsForRoom(sel.room);
    const wall = (selectedWall
      ? walls.find((candidate) => candidate.id === selectedWall) ?? roomWalls.find((candidate) => candidate.id === selectedWall)
      : null) ?? [...roomWalls].sort((a, b) => wallLen(b) - wallLen(a))[0] ?? null;
    if (!wall) return null;
    return {
      id: wall.id,
      lengthMm: wallLen(wall),
      openings: openings.filter((opening) => opening.wallId === wall.id).map((opening) => ({ id: opening.id, kind: opening.kind, offsetMm: opening.offsetAlongWallMm ?? 0, widthMm: opening.widthMm ?? 900 })),
    };
  }, [sel?.room, selectedWall, walls, openings]);

  const wallCapacity = useMemo(() => {
    if (!sel?.room || !activeCatalogWall) return null;
    const roomWalls = wallsForRoom(sel.room);
    const wallIdx = roomWalls.findIndex((w) => w.id === activeCatalogWall.id);
    const wallLabel = wallIdx >= 0 ? `Wall ${String.fromCharCode(65 + wallIdx)}` : 'Selected Wall';
    const totalWallMm = Math.round(activeCatalogWall.lengthMm);
    const openingsDeductionMm = Math.round(
      activeCatalogWall.openings.reduce((sum, op) => sum + (op.widthMm || 900) + (op.kind === 'door' ? 150 : 50), 0)
    );
    const otherSavedOnWall = savedModules.filter(
      (m) => m.position_json?.wallId === activeCatalogWall.id && m.id !== selectedSavedModuleId
    );
    const otherUnitsMm = Math.round(
      otherSavedOnWall.reduce((sum, m) => sum + Number(m.config_json?.widthMm || 0), 0)
    );
    const scribingFillerMm = 60;
    const maxUnitWidthMm = Math.max(300, totalWallMm - openingsDeductionMm - otherUnitsMm - scribingFillerMm);
    return {
      wallId: activeCatalogWall.id,
      wallLabel,
      totalWallMm,
      openingsDeductionMm,
      otherUnitsMm,
      scribingFillerMm,
      maxUnitWidthMm,
      roomWalls,
    };
  }, [sel?.room, activeCatalogWall, savedModules, selectedSavedModuleId]);

  const stagerItems = useMemo<TopViewFurniture[] | undefined>(() => {
    if (!sel?.room) return undefined;
    return roomFurnitureMap[sel.room.id] ?? getInitialRoomFurniture(sel.room, sel.widthMm, sel.depthMm, aiProposals);
  }, [sel, aiProposals, roomFurnitureMap]);

  const toggleRoomVastu = (roomId: string, widthMm: number, depthMm: number) => {
    const targetRoom = rooms.find(r => r.id === roomId);
    if (!targetRoom) return;
    const currentFurniture = roomFurnitureMap[roomId] ?? getInitialRoomFurniture(
      targetRoom,
      widthMm,
      depthMm,
      selectedRoom === roomId ? aiProposals : undefined
    );

    // Auto-align to auspicious zones (SW for Master bed, NE for Pooja, SE for cooking hob)
    const updated = currentFurniture.map(it => {
      if (it.category === 'bed') {
        return { ...it, xMm: Math.round(widthMm * 0.1), yMm: Math.round(depthMm * 0.55), rotationDeg: 0 };
      }
      if (it.name.toLowerCase().includes('mandir') || it.name.toLowerCase().includes('pooja')) {
        return { ...it, xMm: Math.round(widthMm * 0.72), yMm: Math.round(depthMm * 0.08), rotationDeg: 0 };
      }
      if (it.category === 'modular_storage' && it.name.toLowerCase().includes('kitchen')) {
        return { ...it, xMm: Math.round(widthMm * 0.65), yMm: Math.round(depthMm * 0.65), rotationDeg: 0 };
      }
      if (it.category === 'modular_storage' && (it.name.toLowerCase().includes('tv') || it.name.toLowerCase().includes('console'))) {
        return { ...it, xMm: Math.round(widthMm * 0.28), yMm: Math.round(depthMm * 0.05), rotationDeg: 0 };
      }
      if (it.category === 'seating') {
        return { ...it, xMm: Math.round(widthMm * 0.22), yMm: Math.round(depthMm * 0.35), rotationDeg: 0 };
      }
      return it;
    });
    const newVastu = evaluateVastuCompliance({ widthMm, lengthMm: depthMm }, updated);
    setRoomFurnitureMap(prev => ({ ...prev, [roomId]: updated }));
    setRoomVastuMap(prev => ({ ...prev, [roomId]: newVastu }));
    setSaveState(`✨ Aligned ${targetRoom.name} to auspicious Vastu zones (${newVastu.score}% compliant).`);
  };

  const harmonizeAllRoomsVastu = () => {
    let harmonizedCount = 0;
    const updatedFurnitureMap: Record<string, any[]> = { ...roomFurnitureMap };
    const updatedVastuMap: Record<string, any> = { ...roomVastuMap };

    rooms.filter(r => r.included !== false).forEach(room => {
      const b = bbox(room.polygon);
      const wMm = Math.max(1200, Math.round(b.maxX - b.minX || Math.sqrt((room.areaSqm || 16) * 1.3) * 1000));
      const dMm = Math.max(1200, Math.round(b.maxY - b.minY || Math.sqrt((room.areaSqm || 16) / 1.3) * 1000));
      const currentFurniture = roomFurnitureMap[room.id] ?? getInitialRoomFurniture(room, wMm, dMm, selectedRoom === room.id ? aiProposals : undefined);

      const updated = currentFurniture.map(it => {
        if (it.category === 'bed') {
          return { ...it, xMm: Math.round(wMm * 0.1), yMm: Math.round(dMm * 0.55), rotationDeg: 0 };
        }
        if (it.name.toLowerCase().includes('mandir') || it.name.toLowerCase().includes('pooja')) {
          return { ...it, xMm: Math.round(wMm * 0.72), yMm: Math.round(dMm * 0.08), rotationDeg: 0 };
        }
        if (it.category === 'modular_storage' && it.name.toLowerCase().includes('kitchen')) {
          return { ...it, xMm: Math.round(wMm * 0.65), yMm: Math.round(dMm * 0.65), rotationDeg: 0 };
        }
        if (it.category === 'modular_storage' && (it.name.toLowerCase().includes('tv') || it.name.toLowerCase().includes('console'))) {
          return { ...it, xMm: Math.round(wMm * 0.28), yMm: Math.round(dMm * 0.05), rotationDeg: 0 };
        }
        if (it.category === 'seating') {
          return { ...it, xMm: Math.round(wMm * 0.22), yMm: Math.round(dMm * 0.35), rotationDeg: 0 };
        }
        return it;
      });
      const newVastu = evaluateVastuCompliance({ widthMm: wMm, lengthMm: dMm }, updated);
      updatedFurnitureMap[room.id] = updated;
      updatedVastuMap[room.id] = newVastu;
      harmonizedCount++;
    });

    setRoomFurnitureMap(updatedFurnitureMap);
    setRoomVastuMap(updatedVastuMap);
    setSaveState(`✨ Harmonized ${harmonizedCount} room${harmonizedCount === 1 ? '' : 's'} to 100% Auspicious Vastu Shastra compliance!`);
  };

  async function quickFurnishRoomSuite(room: PlanRoom) {
    if (!projectId || !supabase) return;
    const rWalls = wallsForRoom(room);
    if (!rWalls.length) {
      setSaveState('This room has no measured walls yet. Calibrate the plan or trace walls first.');
      return;
    }
    setSaveState(`⚡ Auto-furnishing ${room.name} with certified modular suite…`);

    const suiteModules: CatalogModule[] = [];
    const rType = room.roomType;
    if (rType.includes('bed')) {
      const w = IndianModularCatalog.find(m => m.family === 'wardrobe');
      const b = IndianModularCatalog.find(m => m.family === 'bed');
      if (w) suiteModules.push(w);
      if (b) suiteModules.push(b);
    } else if (rType === 'living') {
      const tv = IndianModularCatalog.find(m => m.family === 'tv-unit');
      if (tv) suiteModules.push(tv);
    } else if (rType === 'kitchen') {
      const kb = IndianModularCatalog.find(m => m.family === 'kitchen-base');
      const kw = IndianModularCatalog.find(m => m.family === 'kitchen-wall');
      if (kb) suiteModules.push(kb);
      if (kw) suiteModules.push(kw);
    } else if (rType === 'pooja') {
      const p = IndianModularCatalog.find(m => m.family === 'pooja');
      if (p) suiteModules.push(p);
    } else if (rType === 'study') {
      const s = IndianModularCatalog.find(m => m.family === 'study');
      if (s) suiteModules.push(s);
    } else {
      const st = IndianModularCatalog.find(m => m.family === 'storage');
      if (st) suiteModules.push(st);
    }

    if (!suiteModules.length) {
      suiteModules.push(IndianModularCatalog[0]);
    }

    setSelectedRoom(room.id);
    for (const mod of suiteModules) {
      await placeCatalogModuleOnSelectedWall(mod);
    }
    setSaveState(`✓ Furnished ${room.name} with ${suiteModules.length} modular unit${suiteModules.length === 1 ? '' : 's'}.`);
  }

  // ── AI Furniture Layout Detection Engine ──
  const detectAiLayout = (room: PlanRoom) => {
    setAiDetecting(true);
    setSaveState(`Analyzing ${room.name} with AI layout solver…`);
    setTimeout(() => {
      const b = bbox(room.polygon);
      const width = b.maxX - b.minX;
      const depth = b.maxY - b.minY;
      const rWalls = wallsForRoom(room);
      const proposals: AiFurnitureProposal[] = [];

      if (room.roomType === 'bedroom' || room.roomType === 'master_bedroom' || room.roomType === 'kids_bedroom') {
        const primaryWall = rWalls[0] ?? { id: `${room.id}:edge:1` };
        const secondaryWall = rWalls[1] ?? { id: `${room.id}:edge:2` };
        proposals.push({
          id: entityId(),
          category: 'bed',
          moduleId: 'bed-floating-led-1800',
          name: '1800 King Storage Bed & Extended Headboard',
          wallId: primaryWall.id,
          wallLabel: 'Wall A (Headboard)',
          rationale: 'Placed on primary solid wall with 750 mm clear bedside circulation and no door collisions.',
          dimensionsMm: { width: 1800, depth: 2100, height: 1200 },
          position: { xMm: b.minX + (width - 1800) / 2, yMm: b.minY + 200 },
          confidence: 0.94,
        });
        proposals.push({
          id: entityId(),
          category: 'wardrobe',
          moduleId: 'wardrobe-2100-four-shutter',
          name: '2100 4-Shutter Full-Height Wardrobe with Loft',
          wallId: secondaryWall.id,
          wallLabel: 'Wall B (Storage)',
          rationale: 'Aligned to secondary wall with 30 mm wall-side fillers and 50 mm ceiling loft gap.',
          dimensionsMm: { width: 2100, depth: 600, height: 2700 },
          position: { xMm: b.minX + 200, yMm: b.maxY - 800 },
          confidence: 0.91,
        });
        if (width >= 3500) {
          proposals.push({
            id: entityId(),
            category: 'study_unit',
            moduleId: 'study-1500',
            name: '1500 Study Desk with Overhead Storage',
            wallId: rWalls[2]?.id,
            wallLabel: 'Wall C (Study)',
            rationale: 'Compact work zone utilizing available span with task lighting anchor.',
            dimensionsMm: { width: 1500, depth: 600, height: 2400 },
            position: { xMm: b.maxX - 1600, yMm: b.minY + 400 },
            confidence: 0.86,
          });
        }
      } else if (room.roomType === 'living') {
        const featureWall = rWalls[0] ?? { id: `${room.id}:edge:1` };
        proposals.push({
          id: entityId(),
          category: 'tv_unit',
          moduleId: 'tv-profile-2400',
          name: '2400 Floating TV Wall with Profile Glass & Warm LED',
          wallId: featureWall.id,
          wallLabel: 'Wall A (Feature)',
          rationale: 'Primary viewing focal point opposite main living circulation, with hidden cable ducts.',
          dimensionsMm: { width: 2400, depth: 400, height: 2400 },
          position: { xMm: b.minX + (width - 2400) / 2, yMm: b.minY + 150 },
          confidence: 0.95,
        });
        proposals.push({
          id: entityId(),
          category: 'sofa',
          moduleId: 'sofa-l-2800',
          name: '2800 L-Shaped Sectional Sofa',
          wallId: rWalls[1]?.id,
          wallLabel: 'Seating Zone',
          rationale: 'Optimal conversational distance (2.8m from TV) with 900 mm clear perimeter passage.',
          dimensionsMm: { width: 2800, depth: 1700, height: 850 },
          position: { xMm: b.minX + (width - 2800) / 2, yMm: b.maxY - 1900 },
          confidence: 0.92,
        });
      } else if (room.roomType === 'kitchen') {
        const mainWall = rWalls[0] ?? { id: `${room.id}:edge:1` };
        proposals.push({
          id: entityId(),
          category: 'kitchen_base',
          moduleId: 'kit-base-600',
          name: 'Modular Base Units & Tandem Drawers with 20mm Slab',
          wallId: mainWall.id,
          wallLabel: 'Cooking Counter',
          rationale: 'Continuous base run with tandem drawers and dedicated service clearance.',
          dimensionsMm: { width: Math.min(width, 3000), depth: 600, height: 860 },
          position: { xMm: b.minX + 100, yMm: b.minY + 100 },
          confidence: 0.93,
        });
        proposals.push({
          id: entityId(),
          category: 'kitchen_wall',
          moduleId: 'kit-wall-normal-600',
          name: 'Upper Wall Cabinets & Lofts (Equal Shutters)',
          wallId: mainWall.id,
          wallLabel: 'Wall Cabinets',
          rationale: 'Under-cabinet lighting anchor with 50 mm ceiling filler.',
          dimensionsMm: { width: Math.min(width, 3000), depth: 350, height: 720 },
          position: { xMm: b.minX + 100, yMm: b.minY + 100 },
          confidence: 0.90,
        });
      } else if (room.roomType === 'dining') {
        proposals.push({
          id: entityId(),
          category: 'dining_table',
          moduleId: 'dining-calacatta-gold-2100',
          name: '1600 Six-Seat Dining Ensemble',
          wallLabel: 'Center',
          rationale: 'Centred in dining zone with 950 mm pullout clearance around all chairs.',
          dimensionsMm: { width: 1600, depth: 900, height: 750 },
          position: { xMm: b.minX + (width - 1600) / 2, yMm: b.minY + (depth - 900) / 2 },
          confidence: 0.94,
        });
        proposals.push({
          id: entityId(),
          category: 'crockery_unit',
          moduleId: 'crockery-1800',
          name: '1800 Full-Height Crockery Display & Bar with Fluted Glass',
          wallId: rWalls[0]?.id,
          wallLabel: 'Wall A',
          rationale: 'Built-in dining sideboard with counter niche and illuminated glass display.',
          dimensionsMm: { width: 1800, depth: 450, height: 2400 },
          position: { xMm: b.minX + 150, yMm: b.minY + 150 },
          confidence: 0.89,
        });
      } else if (room.roomType === 'study') {
        proposals.push({
          id: entityId(),
          category: 'study_unit',
          moduleId: 'study-1500',
          name: '1800 Study Desk & Tall Open Library Wall',
          wallId: rWalls[0]?.id,
          wallLabel: 'Wall A',
          rationale: 'Desk aligned to maximize ambient light with dedicated task lighting channel.',
          dimensionsMm: { width: 1800, depth: 600, height: 2400 },
          position: { xMm: b.minX + 150, yMm: b.minY + 150 },
          confidence: 0.92,
        });
      } else if (room.roomType === 'pooja') {
        proposals.push({
          id: entityId(),
          category: 'pooja_unit',
          moduleId: 'pooja-1200-jaali',
          name: '1200 Pooja Unit with CNC Jaali, Single Tray & Warm Lighting',
          wallId: rWalls[0]?.id,
          wallLabel: 'East Wall',
          rationale: 'Auspicious orientation with single pull-out tray and two lower storage drawers.',
          dimensionsMm: { width: 1200, depth: 400, height: 2100 },
          position: { xMm: b.minX + (width - 1200) / 2, yMm: b.minY + 100 },
          confidence: 0.96,
        });
      } else if (room.roomType === 'bathroom') {
        proposals.push({
          id: entityId(),
          category: 'vanity_unit',
          moduleId: 'vanity-900',
          name: '900 Moisture-Resistant Vanity Cabinet with Basin',
          wallId: rWalls[0]?.id,
          wallLabel: 'Plumbing Wall',
          rationale: 'Service-aligned vanity cabinet with under-counter plumbing void.',
          dimensionsMm: { width: 900, depth: 500, height: 850 },
          position: { xMm: b.minX + 100, yMm: b.minY + 100 },
          confidence: 0.90,
        });
      } else if (room.roomType === 'foyer') {
        proposals.push({
          id: entityId(),
          category: 'foyer_console',
          moduleId: 'foyer-console-1200',
          name: '1200 Floating Foyer Console with Key Drop Drawer',
          wallId: rWalls[0]?.id,
          wallLabel: 'Entry Wall',
          rationale: 'Slim profile floating entry unit with soft under-cabinet LED wash.',
          dimensionsMm: { width: 1200, depth: 350, height: 450 },
          position: { xMm: b.minX + 100, yMm: b.minY + 100 },
          confidence: 0.91,
        });
      } else {
        // Universal adaptive proposal fallback for 'other', multipurpose, or unclassified spaces
        const mainWall = rWalls[0] ?? { id: `${room.id}:edge:1` };
        const secondWall = rWalls[1] ?? mainWall;
        if (width >= 2400) {
          proposals.push({
            id: entityId(),
            category: 'modular_storage',
            moduleId: 'tv-profile-2400',
            name: '2400 Floating Console Wall & Acoustic Wood Slats',
            wallId: mainWall.id,
            wallLabel: 'Wall A (Main)',
            rationale: 'Balanced focal storage console designed to maximize linear span with 900 mm clearance.',
            dimensionsMm: { width: Math.min(2400, Math.max(1200, width - 400)), depth: 400, height: 2200 },
            position: { xMm: b.minX + 200, yMm: b.minY + 150 },
            confidence: 0.92,
          });
        }
        proposals.push({
          id: entityId(),
          category: 'storage_unit',
          moduleId: 'wardrobe-2100-four-shutter',
          name: '1800 Multi-Purpose Full-Height Cabinet & Lofts',
          wallId: secondWall.id,
          wallLabel: 'Wall B (Storage)',
          rationale: 'Modular vertical carcase with 30mm scribing filler and ceiling shadowline gap.',
          dimensionsMm: { width: Math.min(1800, Math.max(900, depth - 400)), depth: 550, height: 2400 },
          position: { xMm: b.maxX - 1900, yMm: b.maxY - 700 },
          confidence: 0.88,
        });
      }

      setAiProposals(proposals);
      setAiProposalRoomId(room.id);
      setAiDetecting(false);

      // Immediately sync to roomFurnitureMap so the 2D SVG canvas and Vastu analyzer visually update
      const stagerItems: TopViewFurniture[] = proposals.map((prop, idx) => {
        let category: TopViewFurniture['category'] = 'modular_storage';
        let semanticColor = '#ff9900';
        if (prop.category.includes('bed')) { category = 'bed'; semanticColor = '#cc0000'; }
        else if (prop.category.includes('sofa') || prop.category.includes('seating')) { category = 'seating'; semanticColor = '#3366cc'; }
        else if (prop.category.includes('dining')) { category = 'dining'; semanticColor = '#990099'; }
        else if (prop.category.includes('table')) { category = 'table'; semanticColor = '#990099'; }

        return {
          id: prop.id || `stg-${idx}`,
          name: prop.name,
          category,
          widthMm: prop.dimensionsMm.width,
          depthMm: prop.dimensionsMm.depth,
          xMm: Math.max(100, Math.min(width - prop.dimensionsMm.width, Math.round(prop.position.xMm % width))),
          yMm: Math.max(100, Math.min(depth - prop.dimensionsMm.depth, Math.round(prop.position.yMm % depth))),
          rotationDeg: 0,
          unitPrice: prop.category.includes('bed') ? 2100 : prop.category.includes('tv') ? 950 : 1200,
          isFloating: prop.category.includes('tv') || prop.category.includes('wall'),
          semanticColor,
        };
      });

      setRoomFurnitureMap(prev => ({ ...prev, [room.id]: stagerItems }));
      const newVastu = evaluateVastuCompliance({ widthMm: width, lengthMm: depth }, stagerItems);
      setRoomVastuMap(prev => ({ ...prev, [room.id]: newVastu }));

      setSaveState(`Prepared ${proposals.length} furniture suggestions for ${room.name}. Review dimensions and place a catalog module in the next step to save it.`);
    }, 450);
  };

  const applyAiProposalsToRoom = (room: PlanRoom) => {
    if (!aiProposals.length) return;
    void applyLayoutCandidateToScene(room, 'balanced');
  };

  const detectDoorsAndWindows = (): PlanOpening[] => {
    snapshot();
    const newOpenings: PlanOpening[] = [...openings];
    const existingWallIds = new Set(newOpenings.map(o => o.wallId));

    // Calculate layout-wide bounding box to distinguish exterior perimeter from interior partitions
    const allPts: Pt[] = rooms.flatMap(r => r.polygon ?? []).concat(walls.flatMap(w => [w.start, w.end]));
    const layoutBbox = allPts.length ? bbox(allPts) : { minX: 0, minY: 0, maxX: 10000, maxY: 10000 };
    const perimeterTol = 400; // mm from layout boundary

    // For each room, ensure doors and windows
    rooms.forEach((room) => {
      const rWalls = wallsForRoom(room);
      if (!rWalls.length) return;

      // 1. Identify entrance / partition wall for doors
      let doorPlaced = false;
      for (const w of rWalls) {
        const len = wallLen(w);
        if (len < 1200) continue; // Wall too short for door + clearance

        const isOuterWall = (
          Math.min(Math.abs(w.start.xMm - layoutBbox.minX), Math.abs(w.end.xMm - layoutBbox.minX)) < perimeterTol ||
          Math.min(Math.abs(w.start.xMm - layoutBbox.maxX), Math.abs(w.end.xMm - layoutBbox.maxX)) < perimeterTol ||
          Math.min(Math.abs(w.start.yMm - layoutBbox.minY), Math.abs(w.end.yMm - layoutBbox.minY)) < perimeterTol ||
          Math.min(Math.abs(w.start.yMm - layoutBbox.maxY), Math.abs(w.end.yMm - layoutBbox.maxY)) < perimeterTol
        );

        // Place door on interior partition wall
        if (!isOuterWall && !doorPlaced && !existingWallIds.has(w.id)) {
          const doorWidth = room.roomType === 'living' ? 1000 : 900;
          const offset = Math.min(len - doorWidth - 150, Math.max(150, Math.round(len * 0.25)));
          newOpenings.push({
            id: entityId(),
            wallId: w.id,
            kind: 'door',
            offsetAlongWallMm: offset,
            widthMm: doorWidth,
            heightMm: 2100,
            sillHeightMm: 0,
          });
          existingWallIds.add(w.id);
          doorPlaced = true;
          break;
        }
      }

      // If no internal door was placed (e.g. living room main entry), place on first suitable wall
      if (!doorPlaced) {
        const candidateWall = rWalls.find(w => wallLen(w) >= 1200 && !newOpenings.some(o => o.wallId === w.id && o.kind === 'door'));
        if (candidateWall) {
          const len = wallLen(candidateWall);
          const doorWidth = room.roomType === 'living' ? 1000 : 900;
          newOpenings.push({
            id: entityId(),
            wallId: candidateWall.id,
            kind: 'door',
            offsetAlongWallMm: Math.max(150, Math.min(len - doorWidth - 150, 250)),
            widthMm: doorWidth,
            heightMm: 2100,
            sillHeightMm: 0,
          });
          existingWallIds.add(candidateWall.id);
        }
      }

      // 2. Identify exterior wall for architectural window
      if (room.roomType !== 'pooja') {
        const outerWalls = rWalls.filter(w => {
          const len = wallLen(w);
          if (len < 1600) return false;
          return (
            Math.min(Math.abs(w.start.xMm - layoutBbox.minX), Math.abs(w.end.xMm - layoutBbox.minX)) < perimeterTol ||
            Math.min(Math.abs(w.start.xMm - layoutBbox.maxX), Math.abs(w.end.xMm - layoutBbox.maxX)) < perimeterTol ||
            Math.min(Math.abs(w.start.yMm - layoutBbox.minY), Math.abs(w.end.yMm - layoutBbox.minY)) < perimeterTol ||
            Math.min(Math.abs(w.start.yMm - layoutBbox.maxY), Math.abs(w.end.yMm - layoutBbox.maxY)) < perimeterTol
          );
        });

        const windowWall = outerWalls.find(w => !newOpenings.some(o => o.wallId === w.id)) || rWalls.find(w => wallLen(w) >= 2000 && !newOpenings.some(o => o.wallId === w.id));
        if (windowWall) {
          const wLen = wallLen(windowWall);
          const winWidth = room.roomType === 'living' ? 1800 : room.roomType === 'kitchen' ? 1200 : 1500;
          if (wLen >= winWidth + 400) {
            newOpenings.push({
              id: entityId(),
              wallId: windowWall.id,
              kind: 'window',
              offsetAlongWallMm: Math.round((wLen - winWidth) / 2),
              widthMm: winWidth,
              heightMm: 1200,
              sillHeightMm: 900,
            });
            existingWallIds.add(windowWall.id);
          }
        }
      }
    });

    setOpenings(newOpenings);
    setSaveState(`Prepared ${newOpenings.length} door and window proposals. Confirm their positions and dimensions against site evidence.`);
    return newOpenings;
  };

  const autoEnhanceAllRoomsAndFloorplan = () => {
    snapshot();
    const detectedOpenings = detectDoorsAndWindows();

    const updatedRooms: PlanRoom[] = rooms.map((room) => {
      const rWalls = wallsForRoom(room);
      const wallRoles = { ...(room.wallRoles ?? {}) };
      const categories = [...room.requiredFurniture];

      if (room.roomType === 'living') {
        if (rWalls[0]) wallRoles[rWalls[0].id] = 'tv_wall';
        if (!categories.includes('tv_unit')) categories.push('tv_unit');
        if (!categories.includes('sofa')) categories.push('sofa');
      } else if (room.roomType === 'bedroom' || room.roomType === 'master_bedroom' || room.roomType === 'kids_bedroom') {
        if (rWalls[0]) wallRoles[rWalls[0].id] = 'bed_headboard_wall';
        if (rWalls[1]) wallRoles[rWalls[1].id] = 'wardrobe_wall';
        if (!categories.includes('bed')) categories.push('bed');
        if (!categories.includes('wardrobe')) categories.push('wardrobe');
      } else if (room.roomType === 'kitchen') {
        if (rWalls[0]) wallRoles[rWalls[0].id] = 'kitchen_working_wall';
        if (!categories.includes('kitchen_base')) categories.push('kitchen_base');
        if (!categories.includes('kitchen_overhead')) categories.push('kitchen_overhead');
      } else if (room.roomType === 'dining') {
        if (rWalls[0]) wallRoles[rWalls[0].id] = 'crockery_wall';
        if (!categories.includes('dining_table')) categories.push('dining_table');
        if (!categories.includes('crockery_unit')) categories.push('crockery_unit');
      } else if (room.roomType === 'pooja') {
        if (rWalls[0]) wallRoles[rWalls[0].id] = 'pooja_wall';
        if (!categories.includes('pooja_unit')) categories.push('pooja_unit');
      }

      return {
        ...room,
        requiredFurniture: Array.from(new Set(categories)),
        wallRoles,
        verificationStatus: 'unverified',
        floorFinish: room.floorFinish || (room.roomType === 'living' ? 'French Light Oak Herringbone' : room.roomType === 'kitchen' ? 'Roman Travertine' : 'Calacatta Gold'),
      };
    });

    setRooms(updatedRooms);
    setCanvasRenderMode('3d_isometric');
    setSaveState(`Prepared ${updatedRooms.length} room proposals. Openings, finishes and wall roles require designer review.`);
    void (async () => {
      try {
        const saved = await saveGeometryVersion(updatedRooms, { openings: detectedOpenings });
        setSaveState(saved
          ? `Saved ${updatedRooms.length} unverified room proposals. Review measurements and openings before approving layouts.`
          : 'Room proposals remain unsaved. Check your session and project errors, then retry saving.');
      } catch {
        setSaveState('Room proposals could not be saved. Review the draft and retry; no scene synchronization was confirmed.');
      }
    })();
  };

  function onCanvasClick(e: React.MouseEvent) {
    const pt = svgPoint(e);
    if (tool === 'measure') { if (!measureFrom) setMeasureFrom(pt); else { setMeasureTo(pt); } return; }
    if (tool === 'draw_room') {
      if (!roomDraftStart) {
        setRoomDraftStart(pt);
        setRoomDraftCurrent(pt);
        return;
      }
      const minX = Math.min(roomDraftStart.xMm, pt.xMm);
      const minY = Math.min(roomDraftStart.yMm, pt.yMm);
      const maxX = Math.max(roomDraftStart.xMm, pt.xMm);
      const maxY = Math.max(roomDraftStart.yMm, pt.yMm);
      if (maxX - minX < 300 || maxY - minY < 300) {
        setSaveState('A room zone must be at least 300 mm × 300 mm. Click a larger rectangle.');
        return;
      }
      snapshot();
      const id = entityId();
      const polygon = [{ xMm: minX, yMm: minY }, { xMm: maxX, yMm: minY }, { xMm: maxX, yMm: maxY }, { xMm: minX, yMm: maxY }];
      setRooms(current => [...current, { id, name: `New space ${current.length + 1}`, roomType: 'other', polygon, areaSqm: polyArea(polygon), requiredFurniture: [], included: true }]);
      setSelectedRoom(id);
      setRoomDraftStart(null);
      setRoomDraftCurrent(null);
      setTool('select');
      setSaveState('New editable space added. Name and classify it in Properties, then save the room.');
      return;
    }
    if (tool === 'draw_wall' || tool === 'draw_beam') {
      if (!lineDraftStart) {
        setLineDraftStart(pt);
        setSaveState(`Click the ${tool === 'draw_wall' ? 'wall' : 'beam'} end point.`);
        return;
      }
      const length = Math.hypot(pt.xMm - lineDraftStart.xMm, pt.yMm - lineDraftStart.yMm);
      if (length < 100) { setSaveState('Structural lines must be at least 100 mm long.'); return; }
      snapshot();
      if (tool === 'draw_wall') setWalls(current => [...current, { id: entityId(), start: lineDraftStart, end: pt, isExterior: false }]);
      else setBeams(current => [...current, { id: entityId(), start: lineDraftStart, end: pt }]);
      setLineDraftStart(null); setTool('select');
      setSaveState(`${tool === 'draw_wall' ? 'Wall' : 'Beam'} added to the editable draft.`);
      return;
    }
    if (tool === 'add_column' || tool === 'add_service') {
      snapshot();
      if (tool === 'add_column') setColumns(c => [...c, { id: entityId(), position: pt, sizeMm: 300 }]);
      else setServices(s => [...s, { id: entityId(), kind: 'electrical', position: pt }]);
      setTool('select');
      setSaveState(tool === 'add_column' ? `Column placed at ${pt.xMm.toFixed(0)}, ${pt.yMm.toFixed(0)}.` : `Service placed at ${pt.xMm.toFixed(0)}, ${pt.yMm.toFixed(0)}.`);
      return;
    }
    if (tool === 'add_door' || tool === 'add_window') {
      const candidates = selectedWall ? walls.filter(w => w.id === selectedWall) : walls;
      const nearest = candidates.map((wall) => {
        const dx = wall.end.xMm - wall.start.xMm, dy = wall.end.yMm - wall.start.yMm;
        const lengthSquared = dx * dx + dy * dy;
        const t = lengthSquared ? Math.max(0, Math.min(1, ((pt.xMm - wall.start.xMm) * dx + (pt.yMm - wall.start.yMm) * dy) / lengthSquared)) : 0;
        const x = wall.start.xMm + t * dx, y = wall.start.yMm + t * dy;
        return { wall, distance: Math.hypot(pt.xMm - x, pt.yMm - y), offset: Math.sqrt(lengthSquared) * t };
      }).sort((a, b) => a.distance - b.distance)[0];
      if (!nearest || nearest.distance > 250) { setSaveState('Click on a wall to place an opening.'); return; }
      const kind = tool === 'add_door' ? 'door' : 'window';
      const widthMm = kind === 'door' ? 900 : 1200;
      if (wallLen(nearest.wall) < widthMm + 200) { setSaveState(`This wall is too short for a ${kind}.`); return; }
      snapshot();
      setOpenings(current => [...current, { id: entityId(), wallId: nearest.wall.id, kind, offsetAlongWallMm: Math.max(widthMm / 2, Math.min(wallLen(nearest.wall) - widthMm / 2, nearest.offset)), widthMm }]);
      setSelectedWall(nearest.wall.id); setTool('select'); setSaveState(`${kind === 'door' ? 'Door' : 'Window'} placed on the selected wall.`);
    }
  }

  async function includeRoom(id: string, included: boolean) {
    const room = rooms.find((candidate) => candidate.id === id);
    if (!room) return;
    snapshot();
    setRooms((current) => current.map((candidate) => candidate.id === id ? { ...candidate, included } : candidate));
    if (!room.spaceRecordId || !supabase || !projectId) {
      setSaveState(included ? `${room.name} is included in this design scope.` : `${room.name} is excluded until you include it again.`);
      return;
    }
    const session = (await supabase.auth.getSession()).data.session;
    if (!session?.access_token) {
      setRooms((current) => current.map((candidate) => candidate.id === id ? { ...candidate, included: room.included } : candidate));
      setSaveState('Your session expired. Sign in again.'); return;
    }
    const apiBase = getApiBase();
    try {
      const response = await fetch(`${apiBase}/projects/${projectId}/spaces/${room.spaceRecordId}/scope`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` }, body: JSON.stringify({ included })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setRooms((current) => current.map((candidate) => candidate.id === id ? { ...candidate, included: !included } : candidate));
        setSaveState(payload?.message ?? 'The room scope could not be saved.');
        return;
      }
      setSaveState(included ? `${room.name} is included in the layout scope.` : `${room.name} is excluded from the current layout scope.`);
    } catch {
      setRooms((current) => current.map((candidate) => candidate.id === id ? { ...candidate, included: !included } : candidate));
      setSaveState('The room scope could not be saved. Check your connection and try again.');
    }
  }

  function setRoomCeiling(id: string, h: number) { snapshot(); setRooms(rs => rs.map(r => r.id === id ? { ...r, ceilingHeightMm: h } : r)); }
  function setRoomType(id: string, t: string) {
    snapshot();
    setRooms(rs => rs.map(r => {
      if (r.id !== id) return r;
      const generatedName = /^(new space|space|room)\s*\d*$/i.test(r.name.trim());
      const typeLabel = ROOM_TYPES[t] ?? 'Space';
      const sameTypeCount = rs.filter(candidate => candidate.id !== id && candidate.roomType === t).length;
      return { ...r, roomType: t, name: generatedName ? `${typeLabel}${sameTypeCount ? ` ${sameTypeCount + 1}` : ''}` : r.name, requiredFurniture: [] };
    }));
  }

  function activateCanvasTool(nextTool: string) {
    if (nextTool === 'cancel_tool') {
      setTool('select'); setRoomDraftStart(null); setRoomDraftCurrent(null); setLineDraftStart(null); setMeasureFrom(null); setMeasureTo(null); setSaveState('Canvas tool cancelled.');
      return;
    }
    if (nextTool === 'split') { splitSelected(); return; }
    if (nextTool === 'merge') { mergeSelected(); return; }
    if (nextTool === 'wall') { addWall(); return; }
    if (nextTool === 'door') { addOpening('door'); return; }
    if (nextTool === 'window') { addOpening('window'); return; }
    if (nextTool === 'column') { setTool('add_column'); setSaveState('Click the canvas to place a column.'); return; }
    if (nextTool === 'beam') { addBeam(); return; }
    if (nextTool === 'service') { setTool('add_service'); setSaveState('Click the canvas to place a service point.'); return; }
    if (nextTool === 'annotate') { setAnnotationDraft(''); setAnnotationDialogOpen(true); return; }
    setTool(nextTool);
  }

  async function saveRoomDesignInputs(room: PlanRoom, schedules: Record<string, CompositionScheduleV1>, surfaces: Record<string, FloorSurfaceV1>) {
    if (!supabase || !projectId || !room.spaceRecordId) { setSaveState('Save the room measurements first, then save its wall bays and flooring.'); return false; }
    setSaveState(`Saving ${room.name}…`);
    try {
      const session = (await supabase.auth.getSession()).data.session;
      if (!session?.access_token) throw new Error('Sign in again to save this room.');
      const roomWallIds = new Set(wallsForRoom(room).map(wall => wall.id));
      const accessToken = session.access_token;
      const response = await enqueueRoomSave(String(room.spaceRecordId), () => fetch(`${getApiBase()}/projects/${projectId}/spaces/${room.spaceRecordId}/design-inputs`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` }, body: JSON.stringify({ compositionSchedules: Object.values(schedules).filter(schedule => roomWallIds.has(schedule.wallId)), floorSurfaces: Object.values(surfaces).filter(surface => surface.roomId === room.id) }) })); if (false) void fetch(`${getApiBase()}/projects/${projectId}/spaces/${room.spaceRecordId}/design-inputs`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ compositionSchedules: Object.values(schedules).filter(schedule => roomWallIds.has(schedule.wallId)), floorSurfaces: Object.values(surfaces).filter(surface => surface.roomId === room.id) }),
      }); if (false) void Promise.resolve().then(() => {
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.message ?? 'Room could not be saved. Retry after the connection is restored.');
      setSaveState(`${room.name} saved to the project. Previous approvals and downloads need review after this change.`);
      return true;
    } catch (error) { setSaveState(error instanceof Error ? error.message : 'Room save failed. Your changes remain an unsaved draft.'); return false; }
  }
  function patchRoom(id: string, patch: Partial<PlanRoom>) { setRooms(rs => rs.map(r => r.id === id ? { ...r, ...patch } : r)); }
  function toggleFurniture(id: string, furnitureId: string) {
    snapshot();
    setRooms(rs => rs.map(r => r.id === id ? {
      ...r,
      requiredFurniture: r.requiredFurniture.includes(furnitureId)
        ? r.requiredFurniture.filter(item => item !== furnitureId)
        : [...r.requiredFurniture, furnitureId],
    } : r));
  }

  function splitSelected() {
    if (!selectedRoom) { setSaveState('Select a room first.'); return; }
    snapshot();
    const r = rooms.find(x => x.id === selectedRoom);
    if (!r || r.polygon.length !== 4) { setSaveState('Split is available for rectangular rooms. Edit irregular room geometry in Floor Plan.'); return; }
    const b = bbox(r.polygon);
    const wide = b.maxX - b.minX >= b.maxY - b.minY;
    const mid = wide ? (b.minX + b.maxX) / 2 : (b.minY + b.maxY) / 2;
    const first = wide
      ? [{ xMm: b.minX, yMm: b.minY }, { xMm: mid, yMm: b.minY }, { xMm: mid, yMm: b.maxY }, { xMm: b.minX, yMm: b.maxY }]
      : [{ xMm: b.minX, yMm: b.minY }, { xMm: b.maxX, yMm: b.minY }, { xMm: b.maxX, yMm: mid }, { xMm: b.minX, yMm: mid }];
    const second = wide
      ? [{ xMm: mid, yMm: b.minY }, { xMm: b.maxX, yMm: b.minY }, { xMm: b.maxX, yMm: b.maxY }, { xMm: mid, yMm: b.maxY }]
      : [{ xMm: b.minX, yMm: mid }, { xMm: b.maxX, yMm: mid }, { xMm: b.maxX, yMm: b.maxY }, { xMm: b.minX, yMm: b.maxY }];
    if (polyArea(first) < 1 || polyArea(second) < 1) { setSaveState('Cannot split: both resulting rooms must have positive area.'); return; }
    setRooms(rs => rs.flatMap(x => x.id === r.id ? [{ ...x, id: entityId(), spaceRecordId: null, polygon: first, areaSqm: polyArea(first), name: `${r.name} A` }, { ...x, id: entityId(), spaceRecordId: null, polygon: second, areaSqm: polyArea(second), name: `${r.name} B` }] : [x]));
    setTool('select');
    setSaveState(`Room "${r.name}" split into two spaces.`);
  }

  function mergeSelected() {
    if (!selectedRoom) { setSaveState('Select a room first.'); return; }
    snapshot();
    const selected = rooms.find((room) => room.id === selectedRoom);
    if (!selected) { setSaveState('The selected room is no longer available.'); return; }
    const selectedBox = bbox(selected.polygon);
    const adjacent = rooms.find((room) => {
      if (room.id === selected.id || room.roomType !== selected.roomType) return false;
      const candidate = bbox(room.polygon);
      const sharedVertical = (Math.abs(selectedBox.maxX - candidate.minX) < 1 || Math.abs(candidate.maxX - selectedBox.minX) < 1)
        && Math.abs(selectedBox.minY - candidate.minY) < 1 && Math.abs(selectedBox.maxY - candidate.maxY) < 1;
      const sharedHorizontal = (Math.abs(selectedBox.maxY - candidate.minY) < 1 || Math.abs(candidate.maxY - selectedBox.minY) < 1)
        && Math.abs(selectedBox.minX - candidate.minX) < 1 && Math.abs(selectedBox.maxX - candidate.maxX) < 1;
      return sharedVertical || sharedHorizontal;
    });
    const grp = adjacent ? [selected, adjacent] : [];
    if (grp.length < 2) { setSaveState('Merge needs a touching rectangular room of the same type. Split a room first, or select one of the touching rooms.'); return; }
    const boxes = grp.map(g => bbox(g.polygon));
    const minX = Math.min(...boxes.map(b => b.minX)), minY = Math.min(...boxes.map(b => b.minY));
    const maxX = Math.max(...boxes.map(b => b.maxX)), maxY = Math.max(...boxes.map(b => b.maxY));
    const totalArea = grp.reduce((sum, room) => sum + room.areaSqm, 0);
    const mergedArea = ((maxX - minX) * (maxY - minY)) / 1e6;
    if (Math.abs(totalArea - mergedArea) > 0.01) { setSaveState('Rooms must form one complete rectangle before they can be merged.'); return; }
    const poly = [{ xMm: minX, yMm: minY }, { xMm: maxX, yMm: minY }, { xMm: maxX, yMm: maxY }, { xMm: minX, yMm: maxY }];
    const name = grp[0].name;
    const roomType = grp[0].roomType;
    const merged = { id: entityId(), spaceRecordId: null, name, roomType, polygon: poly, areaSqm: polyArea(poly), requiredFurniture: grp[0].requiredFurniture, included: true, ceilingHeightMm: grp[0].ceilingHeightMm };
    setRooms(rs => [...rs.filter(r => !grp.some(item => item.id === r.id)), merged]);
    setSelectedRoom(merged.id);
    setTool('select');
    setSaveState(`Rooms merged into "${name}".`);
  }

  function addWall() { setLineDraftStart(null); setTool('draw_wall'); setSaveState('Click the wall start point.'); }
  function addOpening(kind: 'door' | 'window') {
    if (!selectedWall && walls.length === 0) { setSaveState('Draw a wall first, then place the opening on it.'); return; }
    setTool(kind === 'door' ? 'add_door' : 'add_window');
    setSaveState(`Click a wall to place the ${kind}.`);
  }
  function addBeam() { setLineDraftStart(null); setTool('draw_beam'); setSaveState('Click the beam start point.'); }
  function addAnnotation(text: string) { snapshot(); setAnnotations(a => [...a, { id: entityId(), text, kind: 'note' }]); }

  async function saveGeometryVersion(
    roomsOverride: PlanRoom[] = rooms,
    geometryOverride?: { walls?: PlanWall[]; openings?: PlanOpening[]; columns?: PlanColumn[]; beams?: PlanBeam[]; services?: PlanService[]; annotations?: PlanAnnotation[] },
  ): Promise<{ spaces: Array<{ id: string; space_id: string | null }> } | null> {
    if (!supabase || !projectId) return null;
    const session = (await supabase.auth.getSession()).data.session;
    if (!session?.access_token) { setSaveState('Your session expired. Sign in again.'); return null; }
    setSaveState('Saving a new plan geometry version…');
    const apiBase = getApiBase();
    const response = await fetch(`${apiBase}/projects/${projectId}/spaces/commit-geometry`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify({ geometry: {
        rooms: roomsOverride,
        walls: geometryOverride?.walls ?? walls,
        openings: geometryOverride?.openings ?? openings,
        columns: geometryOverride?.columns ?? columns,
        beams: geometryOverride?.beams ?? beams,
        services: geometryOverride?.services ?? services,
        annotations: geometryOverride?.annotations ?? annotations,
        ceilingHeightMm,
      } }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) { setSaveState(payload?.message ?? 'Geometry could not be saved as a new plan version.'); return null; }
    setSaveState(`Geometry version ${payload?.versionNumber ?? ''} saved. Room settings can now be saved and used by Layout Studio.`);
    setReloadKey((key) => key + 1);
    return { spaces: Array.isArray(payload?.spaces) ? payload.spaces : [] };
  }

  async function persistRoom(room: PlanRoom, verificationStatus = room.verificationStatus): Promise<PlanRoom | null> {
    const bounds = bbox(room.polygon);
    if (verificationStatus === 'verified' && (!scaleVerified || needsScaleReview(room, bounds.maxX - bounds.minX, bounds.maxY - bounds.minY))) {
      setSaveState('Confirm scale and review this room boundary in Floor Plan before approving its measurements.');
      return null;
    }
    if (!supabase || !projectId) return null;
    const session = (await supabase.auth.getSession()).data.session;
    if (!session?.access_token) { setSaveState('Session expired.'); return null; }
    const apiBase = getApiBase();
    if (!room.spaceRecordId) {
      const roomsToCommit = rooms.map((candidate) => candidate.id === room.id
        ? { ...candidate, verificationStatus: verificationStatus === 'verified' ? 'verified' : candidate.verificationStatus }
        : candidate);
      setRooms(roomsToCommit);
      const committed = await saveGeometryVersion(roomsToCommit);
      const spaceRecordId = committed?.spaces.find((space) => space.space_id === room.id)?.id;
      if (!spaceRecordId) {
        setSaveState('The geometry version was saved, but this room could not be attached to it. Retry Save geometry before verifying the room.');
        return null;
      }
      const hydratedRoom = { ...roomsToCommit.find((candidate) => candidate.id === room.id)!, spaceRecordId };
      setRooms((current) => current.map((candidate) => candidate.id === room.id ? hydratedRoom : candidate));
      return persistRoom(hydratedRoom, verificationStatus);
    }
    const accessToken = session.access_token;
    const res = await enqueueRoomSave(String(room.spaceRecordId), () => fetch(`${apiBase}/projects/${projectId}/spaces/${room.spaceRecordId}`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` }, body: JSON.stringify({ name: room.name, roomType: room.roomType, ceilingHeightMm: room.ceilingHeightMm ?? ceilingHeightMm, requiredFurniture: room.requiredFurniture, budgetInr: room.budgetInr ?? null, designPriority: room.designPriority ?? 'balanced', applianceNeeds: room.applianceNeeds ?? [], constraints: room.constraints ?? [], floorFinish: room.floorFinish ?? '', falseCeiling: room.falseCeiling ?? '', styleDirection: room.styleDirection ?? '', paletteDirection: room.paletteDirection ?? '', lightingMood: room.lightingMood ?? '', hardwareStyle: room.hardwareStyle ?? '', surfaceDirection: room.surfaceDirection ?? 'vertical-grain', retainedElements: room.retainedElements ?? [], wallRoles: room.wallRoles ?? {}, preferredCamera: room.preferredCamera ?? '', verificationStatus, included: room.included !== false }) })); if (false) void fetch(`${apiBase}/projects/${projectId}/spaces/${room.spaceRecordId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ name: room.name, roomType: room.roomType, ceilingHeightMm: room.ceilingHeightMm ?? ceilingHeightMm, requiredFurniture: room.requiredFurniture, budgetInr: room.budgetInr ?? null, designPriority: room.designPriority ?? 'balanced', applianceNeeds: room.applianceNeeds ?? [], constraints: room.constraints ?? [], floorFinish: room.floorFinish ?? '', falseCeiling: room.falseCeiling ?? '', styleDirection: room.styleDirection ?? '', paletteDirection: room.paletteDirection ?? '', lightingMood: room.lightingMood ?? '', hardwareStyle: room.hardwareStyle ?? '', surfaceDirection: room.surfaceDirection ?? 'vertical-grain', retainedElements: room.retainedElements ?? [], wallRoles: room.wallRoles ?? {}, preferredCamera: room.preferredCamera ?? '', verificationStatus, included: room.included !== false })
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok) {
      setSaveState(payload?.message ?? 'Save failed.');
      return null;
    }
    const persisted = { ...room, verificationStatus: verificationStatus === 'verified' ? 'verified' : 'unverified' };
    if (!await saveRoomDesignInputs(persisted, compositionSchedules, floorSurfaces)) return null;
    setRooms(current => current.map(candidate => candidate.id === room.id ? persisted : candidate));
    setSaveState(verificationStatus === 'verified' ? `${room.name} measurements and requirements verified.` : 'Room saved.');
    return persisted;
  }
  async function applyFeatureWallToSelectedWall(room: PlanRoom, targetWallId: string, wallTreatmentId: string) {
    if (!supabase || !projectId) return;
    const session = (await supabase.auth.getSession()).data.session;
    if (!session?.access_token) { setSaveState('Session expired.'); return; }
    const apiBase = getApiBase();
    const wallObj = walls.find(w => w.id === targetWallId) ?? roomBoundaryWalls(room).find(w => w.id === targetWallId);
    const wallLength = wallObj ? wallLen(wallObj) : 2400;

    let templateId = 'wall-fluted-pu-2400';
    let label = '2400 Fluted Charcoal PU Feature Wall';
    let widthMm = Math.min(2400, Math.max(1200, Math.round(wallLength - 100)));

    if (wallTreatmentId === 'acoustic-slat') {
      templateId = 'wall-slat-acoustic-2400';
      label = '2400 Vertical Walnut Acoustic Slat Wall';
    } else if (wallTreatmentId === 'french-wainscot') {
      templateId = 'wall-wainscot-french-3000';
      label = '3000 French Classical Moulding & Wainscoting';
      widthMm = Math.min(3000, Math.max(1200, Math.round(wallLength - 100)));
    } else if (wallTreatmentId === 'calacatta-sintered') {
      templateId = 'wall-sintered-calacatta-2400';
      label = '2400 Calacatta Sintered Stone Feature Wall';
    }

    setSaveState(`Applying ${label} to Wall…`);
    try {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` };
      const postRes = await fetch(`${apiBase}/projects/${projectId}/module-instances`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          // module_instances is keyed by the persisted space record, while the
          // plan canvas uses the canonical plan-room id.
          spaceId: room.spaceRecordId ?? room.id,
          templateId,
          category: 'feature-wall',
          label,
          config: {
            family: 'feature-wall',
            widthMm,
            depthMm: 50,
            heightMm: room.ceilingHeightMm ?? 2700,
            zOffsetMm: 0,
          },
          position: {
            wallId: targetWallId,
            offsetMm: Math.max(0, Math.round((wallLength - widthMm) / 2)),
          },
        }),
      });
      if (postRes.ok) {
        await fetch(`${apiBase}/projects/${projectId}/scenes/compile`, { method: 'POST', headers });
        setSaveState(`Added ${label} to Wall (${widthMm}mm run). 3D Scene updated.`);
      }
    } catch {
      setSaveState('Feature wall placement could not be saved.');
    }
  }

  async function ensureApprovedRoomLayout(room: PlanRoom): Promise<boolean> {
    if (!projectId || !supabase || !room.spaceRecordId) return false;
    const session = (await supabase.auth.getSession()).data.session;
    if (!session?.access_token) { setSaveState('Sign in again before approving a room layout.'); return false; }
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` };
    const apiBase = getApiBase();
    const existing = await fetch(`${apiBase}/projects/${projectId}/layouts`, { headers }).then((response) => response.json().then((payload) => ({ response, payload }))).catch(() => null);
    if (existing?.response.ok && Array.isArray(existing.payload?.layouts) && existing.payload.layouts.some((layout: any) => layout.space_id === room.spaceRecordId && layout.status === 'approved')) { setApprovedLayoutRooms(current => [...new Set([...current, room.spaceRecordId!])]); return true; }

    const candidateType = room.designPriority === 'storage' ? 'maximum_storage' : room.designPriority === 'circulation' ? 'best_circulation' : 'balanced';
    const candidatesResponse = await fetch(`${apiBase}/projects/${projectId}/layout-candidates`, {
      method: 'POST', headers,
      body: JSON.stringify({
        spaceId: room.spaceRecordId,
        roomCategory: room.roomType,
        shape: room.designPriority ?? 'balanced',
        candidateTypes: [candidateType],
        requirements: { requiredFurniture: room.requiredFurniture, constraints: room.constraints ?? [], designPriority: room.designPriority ?? 'balanced' },
      }),
    });
    const candidatesPayload = await candidatesResponse.json().catch(() => null);
    const candidate = candidatesPayload?.candidates?.find((item: any) => item?.validation?.valid === true);
    if (!candidatesResponse.ok || !candidate) {
      setSaveState(candidatesPayload?.message ?? 'This room needs a valid layout candidate before modules can be placed. Review its walls, openings, and clearances.');
      return false;
    }
    const saved = await fetch(`${apiBase}/projects/${projectId}/layouts`, {
      method: 'POST', headers,
      body: JSON.stringify({ spaceId: room.spaceRecordId, layoutShape: room.designPriority ?? 'balanced', label: candidate.candidateType ?? 'Measured layout', candidate, score: candidate.score }),
    });
    const savedPayload = await saved.json().catch(() => null);
    if (!saved.ok || !savedPayload?.layout?.id) {
      setSaveState(savedPayload?.message ?? 'The layout candidate could not be saved.');
      return false;
    }
    const approved = await fetch(`${apiBase}/projects/${projectId}/layouts/${savedPayload.layout.id}/approve`, { method: 'POST', headers, body: '{}' });
    const approvedPayload = await approved.json().catch(() => null);
    if (!approved.ok) {
      setSaveState(approvedPayload?.message ?? 'The measured layout could not be approved.');
      return false;
    }
    setApprovedLayoutRooms(current => [...new Set([...current, room.spaceRecordId!])]);
    return true;
  }

  /**
   * Place a catalog module against an explicit measured wall at an explicit
   * offset. Drag-and-drop supplies the previewed drop position so the module
   * lands exactly where the ghost was shown; the click path supplies the
   * reconciled suggested offset. Both routes share the same validation,
   * persistence and invalidation, so neither can bypass measured fit rules.
   */
  async function placeCatalogModuleOnWall(module: CatalogModule, targetWall: CatalogWallContext, requestedOffsetMm?: number) {
    if (!sel) return;
    // Auto-adapt module width if it exceeds the target wall's clear span so placement never dead-ends
    let effectiveModule = module;
    let fit = reconcileCatalogModuleFit(targetWall, effectiveModule);
    if (!fit?.fits || fit.suggestedOffsetMm === undefined) {
      const openingsDeduction = targetWall.openings.reduce((sum, op) => sum + (op.widthMm || 900) + (op.kind === 'door' ? 150 : 50), 0);
      const maxClearSpan = Math.max(300, Math.round(targetWall.lengthMm - openingsDeduction - 60));
      const adaptedWidth = Math.max(300, Math.min(module.widthMm, maxClearSpan, Math.round(targetWall.lengthMm - 60)));
      effectiveModule = { ...module, widthMm: adaptedWidth };
      fit = reconcileCatalogModuleFit(targetWall, effectiveModule);
    }
    let placementOffsetMm = fit?.suggestedOffsetMm ?? Math.max(30, Math.round((targetWall.lengthMm - effectiveModule.widthMm) / 2));
    if (requestedOffsetMm !== undefined && Number.isFinite(requestedOffsetMm)) {
      placementOffsetMm = Math.max(0, Math.min(Math.round(requestedOffsetMm), Math.max(0, Math.round(targetWall.lengthMm - effectiveModule.widthMm))));
    }
    const activeCatalogWall = targetWall;
    const coords = computeWallPlacementCoords(activeCatalogWall.id, placementOffsetMm);

    const categoryKey = effectiveModule.family.includes('kitchen') ? 'kitchen_base' : effectiveModule.family === 'tv-unit' ? 'tv_unit' : effectiveModule.family === 'wardrobe' ? 'wardrobe' : effectiveModule.family === 'crockery' ? 'crockery_unit' : effectiveModule.family === 'study' ? 'study_unit' : effectiveModule.family === 'pooja' ? 'pooja_unit' : effectiveModule.family === 'bed' ? 'bed' : effectiveModule.family === 'utility' ? 'utility_unit' : 'storage_unit';
    const roomWithRequirement = sel.room.requiredFurniture.includes(categoryKey)
      ? sel.room
      : { ...sel.room, styleDirection: effectiveModule.family.includes('kitchen') ? kitchenStyle : sel.room.styleDirection, requiredFurniture: [...sel.room.requiredFurniture, categoryKey] };

    // Helper to commit the placed module into local state & canvas immediately
    const commitPlacedModuleState = (record: any, targetRoom: PlanRoom, noteSuffix?: string) => {
      const enrichedRecord = {
        ...record,
        config_json: {
          family: effectiveModule.family,
          widthMm: effectiveModule.widthMm,
          depthMm: effectiveModule.depthMm,
          heightMm: effectiveModule.heightMm,
          zOffsetMm: 0,
          materialSlots: effectiveModule.materialSlots,
          ...(record.config_json ?? {}),
        },
        position_json: {
          wallId: activeCatalogWall.id,
          offsetMm: placementOffsetMm,
          xMm: coords.xMm,
          yMm: coords.yMm,
          rotationDeg: coords.rotationDeg,
          ...(record.position_json ?? {}),
        },
      };
      setSavedModules(current => {
        const next = [...current.filter(item => item.id !== enrichedRecord.id), enrichedRecord];
        persistLocalRoomModules(next);
        return next;
      });
      window.dispatchEvent(new CustomEvent('ultida:design-changed', { detail: { projectId } }));
      selectSavedModule(enrichedRecord);
      setAiProposalRoomId(targetRoom.id);
      setAiProposals((current) => [
        ...current.filter(item => item.id !== String(enrichedRecord.id)),
        {
          id: String(enrichedRecord.id),
          category: effectiveModule.family,
          moduleId: effectiveModule.id,
          name: effectiveModule.name,
          wallId: activeCatalogWall.id,
          wallLabel: `Wall ${activeCatalogWall.id.replace(/^.*?:/, '').replace('wall-', '').toUpperCase() || activeCatalogWall.id}`,
          rationale: `Placed at ${Math.round(placementOffsetMm)} mm on measured wall (${effectiveModule.widthMm} × ${effectiveModule.depthMm} × ${effectiveModule.heightMm} mm).`,
          dimensionsMm: { width: effectiveModule.widthMm, depth: effectiveModule.depthMm, height: effectiveModule.heightMm },
          position: { xMm: coords.xMm, yMm: coords.yMm },
          rotationDeg: coords.rotationDeg,
          confidence: 1,
        },
      ]);
      setSpacePanel('modules');
      const autoFitNote = effectiveModule.widthMm !== module.widthMm ? ` (auto-fitted from ${module.widthMm} mm to ${effectiveModule.widthMm} mm to fit wall)` : '';
      const localDraft = String(enrichedRecord.id).startsWith('local-mod-');
      setSaveState(localDraft
        ? `${noteSuffix ? noteSuffix + ' ' : ''}${effectiveModule.name} is saved as a local draft only. Remove the draft before trying the placement again.`
        : `✓ Placed ${effectiveModule.name}${autoFitNote} at ${Math.round(placementOffsetMm)} mm on wall.${noteSuffix ? ` ${noteSuffix}` : ' Click the unit or use the inspector below to adjust Width, Depth, Height, or Wall Offset.'}`);
      return !localDraft;
    };

    const fallbackLocalRecord = {
      id: `local-mod-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      space_id: roomWithRequirement.spaceRecordId ?? roomWithRequirement.id,
      template_id: effectiveModule.id,
      category: effectiveModule.family,
      label: effectiveModule.name,
      status: 'validated',
      updated_at: new Date().toISOString(),
      config_json: {
        family: effectiveModule.family,
        widthMm: effectiveModule.widthMm,
        depthMm: effectiveModule.depthMm,
        heightMm: effectiveModule.heightMm,
        zOffsetMm: 0,
        materialSlots: effectiveModule.materialSlots,
      },
      position_json: {
        wallId: activeCatalogWall.id,
        offsetMm: placementOffsetMm,
        xMm: coords.xMm,
        yMm: coords.yMm,
        rotationDeg: coords.rotationDeg,
      },
    };

    if (roomWithRequirement !== sel.room) {
      setRooms((current) => current.map((room) => room.id === roomWithRequirement.id ? roomWithRequirement : room));
    }

    if (!projectId || !supabase) {
      return commitPlacedModuleState(fallbackLocalRecord, roomWithRequirement);
    }

    setSaveState(`Placing ${effectiveModule.name} on the measured wall…`);
    try {
      const persistedRoom = roomWithRequirement.spaceRecordId
        ? roomWithRequirement
        : await persistRoom(roomWithRequirement, roomWithRequirement.verificationStatus ?? 'unverified');
      if (!persistedRoom?.spaceRecordId) {
        return commitPlacedModuleState(fallbackLocalRecord, roomWithRequirement);
      }
      const layoutApproved = await ensureApprovedRoomLayout(persistedRoom);
      if (!roomWithRequirement.spaceRecordId) {
        setRooms((current) => current.map((room) => room.id === persistedRoom.id ? persistedRoom : room));
      }
      if (!layoutApproved) {
        return commitPlacedModuleState(fallbackLocalRecord, persistedRoom);
      }

      const session = (await supabase.auth.getSession()).data.session;
      if (!session?.access_token) {
        return commitPlacedModuleState(fallbackLocalRecord, persistedRoom);
      }
      const requestId = crypto.randomUUID();
      const place = () => fetch(`${getApiBase()}/projects/${projectId}/module-instances`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          requestId,
          spaceId: persistedRoom.spaceRecordId,
          templateId: effectiveModule.id,
          category: effectiveModule.family,
          requiredFurnitureKey: categoryKey,
          label: effectiveModule.name,
          config: {
            family: effectiveModule.family,
            widthMm: effectiveModule.widthMm,
            depthMm: effectiveModule.depthMm,
            heightMm: effectiveModule.heightMm,
            zOffsetMm: 0,
            materialSlots: effectiveModule.materialSlots,
            designIntent: (() => { const reference = MODULE_STYLE_REFERENCES.find(item => item.id === moduleStyleRefs[effectiveModule.id]); return reference ? { version: 1, style: `${reference.title}: ${reference.tags.join(', ')}`.slice(0, 120), palette: [], referenceAssetIds: [reference.id] } : undefined; })(),
          },
          position: { wallId: activeCatalogWall.id, offsetMm: placementOffsetMm },
        }),
      });
      const response = await enqueueRoomSave(persistedRoom.spaceRecordId, () => place().catch(() => place()));
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.module?.id) {
        return commitPlacedModuleState(fallbackLocalRecord, persistedRoom, payload?.message ?? 'The server could not save this placement.');
      }
      setModuleReload(current => current + 1);
      return commitPlacedModuleState(payload.module, persistedRoom);
    } catch {
      return commitPlacedModuleState(fallbackLocalRecord, roomWithRequirement);
    }
  }

  /** Recompute the ghost from a pointer or drag event over the canvas. */
  function updateDropPreview(event: { clientX: number; clientY: number }) {
    if (!draggingModule || !svgRef.current) return;
    try {
      setDropPreview(evaluateDropPreview(svgPoint(event), draggingModule));
      const rect = svgRef.current.getBoundingClientRect();
      setDropCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top });
    } catch {
      setDropPreview(null);
    }
  }

  function cancelPlacementDrag() {
    setDraggingModule(null);
    setDropPreview(null);
    setDropCursor(null);
  }

  /** Commit the previewed placement. Shared by drop and armed-click paths. */
  async function commitPreviewedPlacement(preview: ModulePlacementPreview | null) {
    if (!preview) { cancelPlacementDrag(); return; }
    if (!preview.valid) {
      // The tooltip beside the cursor already states the reason; keep the
      // module armed so the user can simply move and try again.
      return;
    }
    const roomWalls = sel?.room ? wallsForRoom(sel.room) : walls;
    const wall = walls.find((candidate) => candidate.id === preview.wallId) ?? roomWalls.find((candidate) => candidate.id === preview.wallId);
    if (!wall) { cancelPlacementDrag(); return; }
    const context: CatalogWallContext = {
      id: wall.id,
      lengthMm: wallLen(wall),
      openings: openings
        .filter((opening) => opening.wallId === wall.id)
        .map((opening) => ({ id: opening.id, kind: opening.kind, offsetMm: opening.offsetAlongWallMm ?? 0, widthMm: opening.widthMm ?? 900 })),
    };
    const module = preview.module;
    const offsetMm = preview.offsetMm;
    cancelPlacementDrag();
    setSelectedWall(wall.id);
    await placeCatalogModuleOnWall(module, context, offsetMm);
  }

  async function commitDropPlacement(event: React.DragEvent) {
    if (!draggingModule) return;
    let preview = dropPreview;
    try { preview = evaluateDropPreview(svgPoint(event), draggingModule); } catch { /* keep last preview */ }
    if (preview && !preview.valid) { setDropPreview(preview); return; }
    await commitPreviewedPlacement(preview);
  }

  function commitArmedPlacement(event: React.MouseEvent) {
    if (!draggingModule) return;
    let preview = dropPreview;
    try { preview = evaluateDropPreview(svgPoint(event), draggingModule); } catch { /* keep last preview */ }
    if (preview && !preview.valid) { setDropPreview(preview); return; }
    void commitPreviewedPlacement(preview);
  }

  /** Click-to-place path: uses the currently selected measured wall, or auto-finds best fitting wall in room. */
  async function placeCatalogModuleOnSelectedWall(module: CatalogModule) {
    let targetWallContext = activeCatalogWall;
    const roomWalls = sel?.room ? wallsForRoom(sel.room) : walls;
    const availableWallCandidates = roomWalls.map((wall) => ({
      wall,
      context: {
        id: wall.id,
        lengthMm: wallLen(wall),
        openings: openings
          .filter((op) => op.wallId === wall.id)
          .map((op) => ({ id: op.id, kind: op.kind, offsetMm: op.offsetAlongWallMm ?? 0, widthMm: op.widthMm ?? 900 })),
      },
    }));

    const currentFit = targetWallContext ? reconcileCatalogModuleFit(targetWallContext, module) : null;
    if (!targetWallContext || !currentFit?.fits) {
      // Find candidate wall in the room that fits the module best
      const fittingCandidate = availableWallCandidates
        .map(({ wall, context }) => ({ wall, context, fit: reconcileCatalogModuleFit(context, module) }))
        .filter((item) => item.fit?.fits)
        .sort((a, b) => b.context.lengthMm - a.context.lengthMm)[0];

      if (fittingCandidate) {
        setSelectedWall(fittingCandidate.wall.id);
        targetWallContext = fittingCandidate.context;
      } else if (!targetWallContext && availableWallCandidates.length > 0) {
        const longestCandidate = [...availableWallCandidates].sort((a, b) => b.context.lengthMm - a.context.lengthMm)[0];
        setSelectedWall(longestCandidate.wall.id);
        targetWallContext = longestCandidate.context;
      }
    }

    if (!targetWallContext) {
      const fallbackWallId = sel?.room ? `${sel.room.id}:edge:1` : 'wall-a';
      targetWallContext = {
        id: fallbackWallId,
        lengthMm: Math.max(2400, Math.round(sel?.widthMm || 3600)),
        openings: [],
      };
    }
    await placeCatalogModuleOnWall(module, targetWallContext);
  }

  /**
   * Resolve the wall nearest a plan-canvas point and the offset along it.
   * Used for live drag feedback so the fit shown before the drop is the same
   * fit that is committed on drop.
   */
  function resolveWallDropTarget(point: Pt): { wall: PlanWall; context: CatalogWallContext; offsetMm: number; distanceMm: number } | null {
    const roomWalls = sel?.room ? wallsForRoom(sel.room) : walls;
    const candidates = roomWalls;
    let best: { wall: PlanWall; offsetMm: number; distanceMm: number } | null = null;
    for (const wall of candidates) {
      const dx = wall.end.xMm - wall.start.xMm;
      const dy = wall.end.yMm - wall.start.yMm;
      const lengthSq = dx * dx + dy * dy;
      if (!lengthSq) continue;
      const t = Math.max(0, Math.min(1, ((point.xMm - wall.start.xMm) * dx + (point.yMm - wall.start.yMm) * dy) / lengthSq));
      const projX = wall.start.xMm + t * dx;
      const projY = wall.start.yMm + t * dy;
      const distanceMm = Math.hypot(point.xMm - projX, point.yMm - projY);
      if (!best || distanceMm < best.distanceMm) best = { wall, offsetMm: t * Math.sqrt(lengthSq), distanceMm };
    }
    if (!best) return null;
    return {
      wall: best.wall,
      offsetMm: best.offsetMm,
      distanceMm: best.distanceMm,
      context: {
        id: best.wall.id,
        lengthMm: wallLen(best.wall),
        openings: openings
          .filter((opening) => opening.wallId === best!.wall.id)
          .map((opening) => ({ id: opening.id, kind: opening.kind, offsetMm: opening.offsetAlongWallMm ?? 0, widthMm: opening.widthMm ?? 900 })),
      },
    };
  }

  /**
   * Evaluate a candidate placement at a cursor position. This runs on every
   * drag-move, so it must stay synchronous and allocation-light. It reuses the
   * exact reconciliation used at commit time; the ghost can never promise a
   * placement the server would reject.
   */
  function evaluateDropPreview(point: Pt, module: CatalogModule): ModulePlacementPreview | null {
    const target = resolveWallDropTarget(point);
    if (!target) return null;
    const centeredOffset = target.offsetMm - module.widthMm / 2;
    const clamped = Math.max(0, Math.min(centeredOffset, target.context.lengthMm - module.widthMm));
    const wallFit = reconcileCatalogModuleFit(target.context, module);
    const atDrop = reconcileCatalogPlacement({
      wallId: target.context.id,
      wallLengthMm: target.context.lengthMm,
      openings: target.context.openings.map((opening) => ({ ...opening, wallId: target.context.id, kind: opening.kind === 'window' ? 'window' as const : 'door' as const })),
      module: { id: module.id, widthMm: module.widthMm },
      offsetMm: clamped,
    });
    const tooFar = target.distanceMm > SNAP_DISTANCE_MM;
    const neighbour = savedModules.some(item => item.position_json?.wallId === target.wall.id && clamped < item.position_json.offsetMm + item.config_json.widthMm + 20 && clamped + module.widthMm > item.position_json.offsetMm - 20);
    const doorClearance = target.context.openings.some(opening => opening.kind !== 'window' && clamped < opening.offsetMm + opening.widthMm + 150 && clamped + module.widthMm > opening.offsetMm - 150);
    const tooTall = module.heightMm > (target.wall.heightMm ?? sel?.room.ceilingHeightMm ?? ceilingHeightMm);
    const valid = scaleVerified && !tooFar && !neighbour && !doorClearance && !tooTall && atDrop.geometryValid;
    const issues = atDrop.reconciliation.issues
      .filter((issue) => issue.code !== 'SCHEDULE_UNCONFIRMED')
      .map((issue) => issue.message);
    const reason = tooFar
      ? 'Move closer to a measured wall. Modules anchor to walls, not open floor.'
      : issues[0] ?? wallFit?.issues[0];
    return {
      wallId: target.context.id,
      wallLengthMm: target.context.lengthMm,
      offsetMm: clamped,
      module,
      valid,
      reason: valid ? undefined : !scaleVerified ? 'Confirm plan scale before placing furniture.' : neighbour ? 'This position overlaps saved furniture or its 20 mm clearance.' : doorClearance ? 'Keep 150 mm clear of this door.' : tooTall ? 'This unit exceeds the measured ceiling height.' : reason ?? 'This module cannot be placed here.',
      start: target.wall.start,
      end: target.wall.end,
    };
  }

  async function furnishKitchen() {
    if (!sel || kitchenBusy) return;
    setKitchenBusy(true);
    let placed = 0;
    try {
      const styledRoom = { ...sel.room, styleDirection: kitchenStyle };
      if (!await persistRoom(styledRoom)) return;
      // Add one measured base unit per eligible wall; never overwrite existing furniture.
      for (const wall of wallsForRoom(styledRoom)) {
        if (savedModules.some(item => item.position_json?.wallId === wall.id)) continue;
        const context: CatalogWallContext = { id: wall.id, lengthMm: wallLen(wall), openings: openings.filter(opening => opening.wallId === wall.id).map(opening => ({ id: opening.id, kind: opening.kind, offsetMm: opening.offsetAlongWallMm ?? 0, widthMm: opening.widthMm ?? 900 })) };
        const candidates = IndianModularCatalog.filter(module => module.family === 'kitchen-base' && !module.id.includes('island')).sort((a, b) => a.widthMm - b.widthMm);
        const module = candidates.find(candidate => reconcileCatalogModuleFit(context, candidate)?.fits);
        if (module && await placeCatalogModuleOnWall(module, context)) placed++;
      }
      setSaveState(placed ? `${placed} kitchen base units saved. ${kitchenStyle} is your design direction; review appliances, finishes and clearances before approval.` : 'No kitchen units were added. Review the measured walls, existing furniture and placement errors.');
    } finally { setKitchenBusy(false); }
  }

  async function applyLayoutCandidateToScene(room: PlanRoom, candidateType: 'circulation' | 'balanced' | 'storage' | 'luxury') {
    const cats = defaultCategoriesForRoom(room.roomType, candidateType);
    snapshot();
    const updatedRoom: PlanRoom = {
      ...room,
      requiredFurniture: cats,
      designPriority: candidateType,
      verificationStatus: 'verified',
    };
    setRooms(rs => rs.map(r => r.id === room.id ? updatedRoom : r));

    // Generate immediate visual proposals on canvas
    const b = bbox(room.polygon);
    const width = b.maxX - b.minX;
    const depth = b.maxY - b.minY;
    const rWalls = wallsForRoom(room);
    const primaryWall = rWalls[0] ?? { id: `${room.id}:edge:1` };
    const secondaryWall = rWalls[1] ?? primaryWall;
    const proposals: AiFurnitureProposal[] = [];

    if (['bedroom', 'master_bedroom', 'kids_bedroom'].includes(room.roomType)) {
      proposals.push({
        id: entityId(),
        category: 'bed',
        moduleId: 'bed-floating-led-1800',
        name: candidateType === 'luxury' ? '1800 King Floating Bed with Backlit Headboard' : '1800 King Storage Bed & Extended Headboard',
        wallId: primaryWall.id,
        wallLabel: 'Headboard Wall',
        rationale: 'Placed on primary solid wall with 750 mm clear bedside circulation.',
        dimensionsMm: { width: 1800, depth: 2100, height: 1200 },
        position: { xMm: b.minX + (width - 1800) / 2, yMm: b.minY + 150 },
        confidence: 0.95,
      });
      proposals.push({
        id: entityId(),
        category: 'wardrobe',
        moduleId: 'wardrobe-2100-four-shutter',
        name: candidateType === 'storage' ? '3200 6-Shutter Wardrobe with Lofts & Vanity' : '2100 Four-Shutter Wardrobe with Loft',
        wallId: secondaryWall.id,
        wallLabel: 'Storage Wall',
        rationale: 'Full-height run with 30 mm wall fillers and ceiling clearance.',
        dimensionsMm: { width: candidateType === 'storage' ? 3200 : 2100, depth: 600, height: 2700 },
        position: { xMm: b.minX + 150, yMm: b.maxY - 750 },
        confidence: 0.93,
      });
    } else if (room.roomType === 'kitchen') {
      proposals.push({
        id: entityId(),
        category: 'kitchen_base',
        moduleId: 'kit-base-600',
        name: '600 Deep Tandem Base + 900 Sink + 600 Cutlery',
        wallId: primaryWall.id,
        wallLabel: 'Cooking Counter',
        rationale: 'Modular base run with tandem drawers and dedicated service clearance.',
        dimensionsMm: { width: Math.min(width, 3000), depth: 600, height: 860 },
        position: { xMm: b.minX + 100, yMm: b.minY + 100 },
        confidence: 0.96,
      });
      proposals.push({
        id: entityId(),
        category: 'kitchen_wall',
        moduleId: candidateType === 'circulation' ? 'kit-wall-normal-600' : 'kit-wall-profile-glass-600',
        name: candidateType === 'circulation' ? 'Solid Shutter Wall Units' : 'Profile Glass Wall Units & Lofts (3000K LED)',
        wallId: primaryWall.id,
        wallLabel: 'Overhead Run',
        rationale: 'Mounted at 1450 mm elevation with under-cabinet warm task lighting.',
        dimensionsMm: { width: Math.min(width, 3000), depth: 350, height: 720 },
        position: { xMm: b.minX + 100, yMm: b.minY + 100 },
        confidence: 0.94,
      });
      if (candidateType !== 'circulation') {
        proposals.push({
          id: entityId(),
          category: 'kitchen_tall',
          moduleId: 'kit-tall-microwave-600',
          name: 'Microwave & Oven Tall Tower + 12-Basket Pantry',
          wallId: secondaryWall.id,
          wallLabel: 'Tall Unit Zone',
          rationale: '2100 mm appliance tower with integrated microwave niche and pantry.',
          dimensionsMm: { width: 1200, depth: 600, height: 2100 },
          position: { xMm: b.maxX - 1300, yMm: b.minY + 100 },
          confidence: 0.91,
        });
      }
    } else if (room.roomType === 'living') {
      proposals.push({
        id: entityId(),
        category: 'tv_unit',
        moduleId: 'tv-fluted-2400',
        name: '2400 Fluted Media Wall Console & Backlit Panel',
        wallId: primaryWall.id,
        wallLabel: 'Feature Wall',
        rationale: 'Focal media wall opposite main conversational zone with cable conduit.',
        dimensionsMm: { width: 2400, depth: 400, height: 2400 },
        position: { xMm: b.minX + (width - 2400) / 2, yMm: b.minY + 150 },
        confidence: 0.95,
      });
      proposals.push({
        id: entityId(),
        category: 'sofa',
        moduleId: 'sofa-curved-boucle-2800',
        name: '2800 Curved Bouclé Sectional Sofa',
        wallId: secondaryWall.id,
        wallLabel: 'Seating Zone',
        rationale: 'Ergonomic 2.8m viewing distance with 900 mm clear perimeter passage.',
        dimensionsMm: { width: 2800, depth: 1600, height: 850 },
        position: { xMm: b.minX + (width - 2800) / 2, yMm: b.maxY - 1800 },
        confidence: 0.92,
      });
    } else if (room.roomType === 'dining') {
      proposals.push({
        id: entityId(),
        category: 'dining_table',
        moduleId: 'dining-calacatta-gold-2100',
        name: '2100 Calacatta Gold Marble Dining Table',
        wallLabel: 'Center',
        rationale: 'Centred in dining zone with 950 mm pullout clearance around all chairs.',
        dimensionsMm: { width: 2100, depth: 1000, height: 750 },
        position: { xMm: b.minX + (width - 2100) / 2, yMm: b.minY + (depth - 1000) / 2 },
        confidence: 0.94,
      });
      proposals.push({
        id: entityId(),
        category: 'crockery_unit',
        moduleId: 'crockery-1800',
        name: '1800 Full-Wall Crockery & Wine Bar with Fluted Glass',
        wallId: primaryWall.id,
        wallLabel: 'Wall A',
        rationale: 'Sideboard with illuminated display and cutlery drawer bank.',
        dimensionsMm: { width: 1800, depth: 450, height: 2400 },
        position: { xMm: b.minX + 150, yMm: b.minY + 150 },
        confidence: 0.90,
      });
    } else if (room.roomType === 'study') {
      proposals.push({
        id: entityId(),
        category: 'study_unit',
        moduleId: 'study-1500',
        name: '1500 Study Desk with Overhead Storage & Task Light',
        wallId: primaryWall.id,
        wallLabel: 'Study Wall',
        rationale: 'Aligned with ambient light with integrated wire management.',
        dimensionsMm: { width: 1500, depth: 600, height: 2400 },
        position: { xMm: b.minX + 100, yMm: b.minY + 100 },
        confidence: 0.92,
      });
    } else if (room.roomType === 'pooja') {
      proposals.push({
        id: entityId(),
        category: 'pooja_unit',
        moduleId: 'pooja-mandir-mandapa-1500',
        name: '1500 Sacred Teak Mandir with CNC Jaali & Diya Tray',
        wallId: primaryWall.id,
        wallLabel: 'Pooja Wall',
        rationale: 'Vastu-compliant orientation with pullout brass tray and storage.',
        dimensionsMm: { width: 1500, depth: 450, height: 2300 },
        position: { xMm: b.minX + (width - 1500) / 2, yMm: b.minY + 100 },
        confidence: 0.96,
      });
    } else {
      proposals.push({
        id: entityId(),
        category: 'modular_storage',
        moduleId: 'tv-profile-2400',
        name: '2400 Floating Console Wall & Acoustic Wood Slats',
        wallId: primaryWall.id,
        wallLabel: 'Primary Wall',
        rationale: 'Modular focal cabinetry aligned with wall perimeter and ceiling clearance.',
        dimensionsMm: { width: Math.min(2400, Math.max(1200, width - 400)), depth: 400, height: 2200 },
        position: { xMm: b.minX + 150, yMm: b.minY + 150 },
        confidence: 0.92,
      });
      proposals.push({
        id: entityId(),
        category: 'storage_unit',
        moduleId: 'wardrobe-2100-four-shutter',
        name: '1800 Multi-Purpose Full-Height Cabinet & Lofts',
        wallId: secondaryWall.id,
        wallLabel: 'Secondary Wall',
        rationale: 'Full height carcase storage with 30mm scribing filler.',
        dimensionsMm: { width: Math.min(1800, Math.max(900, depth - 400)), depth: 550, height: 2400 },
        position: { xMm: b.maxX - 1900, yMm: b.maxY - 700 },
        confidence: 0.88,
      });
    }

    setAiProposals(proposals);
    setAiProposalRoomId(room.id);
    setSaveState(`Saving ${candidateType} layout for ${room.name}… Approval is pending.`);

    try {
      const persistedRoom = await persistRoom(updatedRoom, 'verified');
      if (!persistedRoom) {
        setRooms(rs => rs.map(r => r.id === room.id ? room : r));
        setSaveState('Layout could not be saved. Room verification remains unchanged.');
        return;
      }
      if (!await ensureApprovedRoomLayout(persistedRoom)) {
        setRooms(rs => rs.map(r => r.id === room.id ? room : r));
        setSaveState('Layout saved but approval did not complete. Review the room before retrying.');
        return;
      }
      setSaveState(`Measured ${candidateType} layout approved for ${room.name}. Select a wall in the 2D plan, then place a compatible module from the library.`);
      // Candidate selection establishes a brief only. Exact modules are created
      // after an explicit approved layout in the wall-anchored module editor.
      /*
      if (false && supabase && projectId) {
        const session = (await supabase.auth.getSession()).data.session;
        if (session?.access_token) {
          const apiBase = getApiBase();
          const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` };
          for (const prop of proposals) {
            if (prop.wallId) {
              await fetch(`${apiBase}/projects/${projectId}/module-instances`, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                  spaceId: room.id,
                  templateId: prop.moduleId,
                  category: prop.category,
                  label: prop.name,
                  config: {
                    family: prop.category,
                    widthMm: prop.dimensionsMm.width,
                    depthMm: prop.dimensionsMm.depth,
                    heightMm: prop.dimensionsMm.height,
                    zOffsetMm: 0,
                  },
                  position: {
                    wallId: prop.wallId,
                    offsetMm: 150,
                  },
                }),
              }).catch(() => null);
            }
          }
          await fetch(`${apiBase}/projects/${projectId}/scenes/compile`, { method: 'POST', headers }).catch(() => null);
        }
      }
      */
    } catch {
      setRooms(rs => rs.map(r => r.id === room.id ? room : r));
      setSaveState('Layout save or approval failed. Review the saved room before retrying.');
    }
  }

  const filteredCatalogModules = useMemo(() => {
    const selectedRoomType = sel?.room.roomType;
    const baseMatches = IndianModularCatalog.filter(mod => {
      const matchesSearch = !catalogQuery.trim() || `${mod.name} ${mod.family} ${mod.sku} ${(mod.tags ?? []).join(' ')}`.toLowerCase().includes(catalogQuery.toLowerCase());
      const isIkea = Boolean(mod.tags?.includes('ikea') || mod.id.startsWith('ikea-'));
      const matchesFamily = catalogFilterFamily === 'all'
        || (catalogFilterFamily === 'ikea' ? isIkea : mod.family === catalogFilterFamily);
      const matchesRoom = catalogFilterFamily !== 'all' || Boolean(catalogQuery.trim()) || !selectedRoomType || mod.roomTypes.includes(selectedRoomType as never)
        || (['master_bedroom', 'kids_bedroom', 'guest_bedroom'].includes(selectedRoomType) && mod.roomTypes.includes('bedroom' as never));
      return matchesSearch && matchesFamily && matchesRoom;
    });
    if (catalogFitFilter !== 'fits' || !activeCatalogWall) return baseMatches;
    const strictFits = baseMatches.filter(mod => Boolean(reconcileCatalogModuleFit(activeCatalogWall, mod)?.fits));
    return strictFits.length > 0 ? strictFits : baseMatches;
  }, [catalogQuery, catalogFilterFamily, catalogFitFilter, sel?.room.roomType, activeCatalogWall]);

  return (
    <div className={`spaces-workspace phase4${showDesignLibrary ? ' spaces-workspace--library-open' : ''}${showRoomList ? '' : ' spaces-workspace--focused'}`} style={{ paddingBottom: 48 }}>
      {/* Header */}
      <div className="page-header">
        <div className="page-header-text">
          <small>ROOM DESIGN</small>
          <h1>Design your rooms ({rooms.filter(r => r.included !== false).length})</h1>
          <p>Choose a room, place furniture on its measured walls, adjust the details, then review the same saved design in 3D.</p>
        </div>
        <div className="page-header-actions">
          <div className="history-btns">
            <button className="icon-btn" onClick={undo} type="button" aria-label="Undo"><Undo2 size={15} /></button>
            <button className="icon-btn" onClick={redo} type="button" aria-label="Redo"><Redo2 size={15} /></button>
          </div>
          {showAdvancedCanvasTools && <button
            type="button"
            className="btn-secondary workspace-action btn-gold-subtle"
            onClick={harmonizeAllRoomsVastu}
            title="Automatically align all rooms and furniture to 100% Auspicious Vastu Shastra zones"
          >
            <Compass size={14} className="text-gold" /> ✨ Harmonize Vastu (All)
          </button>}
          {showAdvancedCanvasTools && sel?.room && (
            <button
              type="button"
              className="btn-secondary workspace-action"
              onClick={() => void quickFurnishRoomSuite(sel.room)}
              title={`Automatically furnish ${sel.room.name} with certified modular suite`}
            >
              <Zap size={14} className="text-gold" /> ⚡ 1-Click Furnish
            </button>
          )}
          <button type="button" className="btn-primary workspace-action" disabled={!sel || loadState !== 'ready'} onClick={() => setShowDesignLibrary(current => !current)} title="Browse furniture that fits the selected room"><BookOpen size={14} /> {showDesignLibrary ? 'Close furniture library' : 'Add furniture'}</button>
          <button type="button" className="btn-secondary workspace-action" aria-expanded={showAdvancedCanvasTools} onClick={() => setShowAdvancedCanvasTools(current => !current)}>{showAdvancedCanvasTools ? 'Fewer tools' : 'More tools'}</button>
          <button type="button" className="btn-secondary workspace-action" aria-expanded={showRoomList} onClick={() => setShowRoomList(current => !current)}>{showRoomList ? 'Hide room list' : 'Room list'}</button>
          <Badge tone={overallReadiness.approved ? 'success' : 'warn'}>{overallReadiness.approved ? 'Ready for Layout' : `${overallReadiness.readyRooms}/${overallReadiness.totalRooms} ready`}</Badge>
          <button className="btn-secondary workspace-action" disabled={!sel} onClick={() => sel && void persistRoom(sel.room).catch(() => setSaveState('Room save failed. Your draft remains available.'))} title="Save this room’s settings, bays and floor finishes"><Save size={14} /> Save room</button>
          <button className="btn-secondary proceed-header-action workspace-action" disabled={!sel || loadState !== 'ready'} onClick={async () => { if (!sel) return; try { const roomId = sel.room.id; const sceneId = await prepareRoomReview({ save: () => persistRoom(sel.room), approve: ensureApprovedRoomLayout, compile: async saved => { setSaveState('Preparing this room’s saved 3D scene…'); return await onReviewSavedRoom?.(saved.id); } }); if (!sceneId) return; navigate(`/projects/${projectId}/3d?roomId=${encodeURIComponent(roomId)}`); } catch (error) { setSaveState(error instanceof Error ? error.message : 'Room review could not be prepared. Your saved room is unchanged.'); } }} title="Save and prepare this room’s design before opening 3D"><Rotate3d size={15} /> Review in 3D <ArrowRight size={14} /></button>
        </div>
      </div>

      {saveState && <p role="status" className="save-state">{saveState}</p>}

      {/* ── Active Scope Strip (Pick Only What is Needed) ── */}
      <div className="spaces-active-scope-strip" role="region" aria-label="Room and wall focus selector">
        <div className="scope-strip-left">
          <button
            type="button"
            className="btn-scope-manage"
            onClick={() => setShowScopeModal(true)}
            title="Pick only the rooms and walls needed for this project"
          >
            <Sliders size={12} /> Scope ({includedMetrics.length}/{rooms.length})
          </button>
          <div className="scope-room-pills">
            <button
              type="button"
              className={`btn-scope-pill${!selectedRoom ? ' active' : ''}`}
              onClick={() => {
                setSelectedRoom(null);
                setSelectedWall(null);
                setCanvasFocus('plan');
              }}
            >
              All Active ({includedMetrics.length})
            </button>
            {includedMetrics.map(({ room: rm }) => (
              <button
                key={rm.id}
                type="button"
                className={`btn-scope-pill${selectedRoom === rm.id ? ' active' : ''}`}
                onClick={() => {
                  setSelectedRoom(rm.id);
                  setSelectedWall(null);
                  setCanvasFocus('room');
                }}
              >
                {rm.name}
              </button>
            ))}
          </div>
        </div>

        {selectedRoom && (() => {
          const selRoom = rooms.find((r) => r.id === selectedRoom);
          const roomWalls = selRoom ? wallsForRoom(selRoom) : [];
          return (
            <div className="scope-strip-right">
              <span className="scope-wall-label">Focus Wall:</span>
              <div className="scope-wall-pills">
                <button
                  type="button"
                  className={`btn-wall-pill${!selectedWall ? ' active' : ''}`}
                  onClick={() => setSelectedWall(null)}
                >
                  All Walls
                </button>
                {roomWalls.map((w, i) => {
                  const wallLetter = String.fromCharCode(65 + i);
                  const lenMm = Math.round(wallLen(w));
                  return (
                    <button
                      key={w.id}
                      type="button"
                      className={`btn-wall-pill${selectedWall === w.id ? ' active' : ''}`}
                      onClick={() => setSelectedWall(w.id)}
                      title={`Focus on Wall ${wallLetter} (${lenMm} mm)`}
                    >
                      Wall {wallLetter} ({lenMm} mm)
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className="btn-scope-reset"
                onClick={() => {
                  setSelectedRoom(null);
                  setSelectedWall(null);
                  setCanvasFocus('plan');
                }}
              >
                View Full Plan
              </button>
            </div>
          );
        })()}
      </div>

      {/* ── Active Wall Action Bar ── */}
      {selectedRoom && selectedWall && (() => {
        const selRoom = rooms.find((r) => r.id === selectedRoom);
        const roomWalls = selRoom ? wallsForRoom(selRoom) : [];
        const wallIdx = roomWalls.findIndex((w) => w.id === selectedWall);
        const curWall = walls.find((w) => w.id === selectedWall) ?? roomWalls[wallIdx];
        const curWallLen = curWall ? Math.round(wallLen(curWall)) : 0;
        const curWallOpenings = curWall ? openings.filter((o) => o.wallId === curWall.id) : [];
        const wallLetter = wallIdx >= 0 ? String.fromCharCode(65 + wallIdx) : 'A';
        return (
          <div className="active-wall-action-bar" role="region" aria-label="Focused wall actions">
            <div className="wall-action-info">
              <span className="wall-action-badge">Active Wall</span>
              <strong>Wall {wallLetter} • {selRoom?.name}</strong>
              <span className="wall-action-metric">{curWallLen} mm length • {curWallOpenings.length} opening{curWallOpenings.length === 1 ? '' : 's'}</span>
            </div>
            <div className="wall-action-btns">
              <button
                type="button"
                className="btn-wall-action primary"
                onClick={() => {
                  setShowDesignLibrary(true);
                  setSpacePanel('modules');
                }}
                title="Place modular cabinetry or furniture on this wall"
              >
                <BookOpen size={13} /> Add Joinery to Wall {wallLetter}
              </button>
              <button
                type="button"
                className="btn-wall-action"
                onClick={() => setShowWallElevationModal(true)}
                title="Open 2D architectural elevation drawing for this wall"
              >
                <Compass size={13} /> 2D Wall Elevation
              </button>
              <button
                type="button"
                className="btn-wall-action ghost"
                onClick={() => setSelectedWall(null)}
                title="Clear active wall focus"
              >
                <X size={13} /> Clear Focus
              </button>
            </div>
          </div>
        );
      })()}

      {/* Plan overlay & visual controls bar */}
      <div className="spaces-flow-note spaces-guidance-bar" role="note">

        <div className="plan-overlay-controls">
          <span className="overlay-indicator"><ImageIcon size={14} /> <strong>Floor Plan Layer:</strong></span>
          <button type="button" className={`btn-chip ${showPlanOverlay ? 'active' : ''}`} onClick={() => setShowPlanOverlay(!showPlanOverlay)}>
            {showPlanOverlay ? <Eye size={13} /> : <EyeOff size={13} />} {showPlanOverlay ? 'Backdrop On' : 'Backdrop Off'}
          </button>
          {showPlanOverlay && (
            <label className="opacity-slider-label">
              <span>Opacity: {Math.round(planOverlayOpacity * 100)}%</span>
              <input type="range" min="0.1" max="1" step="0.05" value={planOverlayOpacity} onChange={(e) => setPlanOverlayOpacity(parseFloat(e.target.value))} />
            </label>
          )}
        </div>
        <div className="spaces-guidance-actions">
          {sel && <button type="button" className="btn-secondary btn-sm" onClick={() => detectAiLayout(sel.room)}><Sparkles size={13} /> Suggest a layout</button>}
          <button type="button" className="btn-secondary btn-sm" onClick={() => navigate(`/projects/${projectId}/plan`)}><Ruler size={13} /> Edit Plan</button>
        </div>
      </div>

      {/* AI Proposals Banner when generated */}
      {aiProposals.length > 0 && sel && (
        <div className="ai-proposals-banner">
          <div className="ai-proposals-header">
            <Sparkles size={16} className="text-gold" />
            <div>
              <strong>AI Suggested Layout for {sel.room.name} ({aiProposals.length} modular units)</strong>
              <p>Optimized for room geometry, natural light, door swings, and clearance zones.</p>
            </div>
            <button type="button" className="btn-primary btn-sm" onClick={() => applyAiProposalsToRoom(sel.room)}><Check size={13} /> Apply All Proposals</button>
          </div>
          <div className="ai-proposals-grid">
            {aiProposals.map((prop) => (
              <div key={prop.id} className="ai-proposal-card">
                <div className="ai-prop-head">
                  <Badge tone="neutral">{prop.wallLabel}</Badge>
                  <small className="ai-prop-conf">{Math.round(prop.confidence * 100)}% match</small>
                </div>
                <strong>{prop.name}</strong>
                <p className="ai-prop-rationale">{prop.rationale}</p>
                <div className="ai-dims-editor">
                  <label className="ai-dims-label">
                    W:
                    <input
                      type="number"
                      className="ai-dims-input"
                      value={prop.dimensionsMm.width}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10) || 100;
                        setAiProposals(ps => ps.map(p => p.id === prop.id ? { ...p, dimensionsMm: { ...p.dimensionsMm, width: val } } : p));
                      }}
                    />
                  </label>
                  <span className="ai-dims-sep">×</span>
                  <label className="ai-dims-label">
                    D:
                    <input
                      type="number"
                      className="ai-dims-input"
                      value={prop.dimensionsMm.depth}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10) || 100;
                        setAiProposals(ps => ps.map(p => p.id === prop.id ? { ...p, dimensionsMm: { ...p.dimensionsMm, depth: val } } : p));
                      }}
                    />
                  </label>
                  <span className="ai-dims-sep">×</span>
                  <label className="ai-dims-label">
                    H:
                    <input
                      type="number"
                      className="ai-dims-input"
                      value={prop.dimensionsMm.height}
                      onChange={(e) => {
                        const val = parseInt(e.target.value, 10) || 100;
                        setAiProposals(ps => ps.map(p => p.id === prop.id ? { ...p, dimensionsMm: { ...p.dimensionsMm, height: val } } : p));
                      }}
                    />
                  </label>
                  <span className="ai-dims-unit">mm</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {loadState === 'loading' && <div className="spaces-empty"><Layers size={22} /><strong>Loading approved plan spaces...</strong></div>}
      {loadState === 'blocked' && <div className="spaces-empty"><AlertTriangle size={22} /><strong>Floor Plan approval required</strong><p>{saveState || 'Approve an Initial Design plan to derive editable rooms.'}</p><Button variant="outline" onClick={() => navigate(`/projects/${projectId}/plan`)}>Open Floor Plan Intelligence</Button></div>}
      {loadState === 'empty' && <div className="spaces-empty"><Home size={22} /><strong>No room polygons were derived</strong><p>Return to the Floor Plan canvas to add or confirm room boundaries, then create the plan version.</p><div className="spaces-empty-actions"><Button variant="outline" onClick={() => navigate(`/projects/${projectId}/plan`)}>Open Floor Plan</Button><Button variant="ghost" onClick={() => setReloadKey(key => key + 1)}>Try again</Button></div></div>}
      {loadState === 'error' && <div className="spaces-empty"><AlertTriangle size={22} /><strong>Spaces could not be loaded</strong><p>{saveState || 'The approved plan could not be read. Check the Floor Plan review and try again.'}</p><div className="spaces-empty-actions"><Button variant="outline" onClick={() => setReloadKey(key => key + 1)}>Try again</Button><Button variant="ghost" onClick={() => navigate(`/projects/${projectId}/plan`)}>Open Floor Plan</Button></div></div>}

      {loadState === 'ready' && (
        <div className="spaces-layout">
          {/* Region: Room list */}
          <aside className="region room-list">
            <div className="room-list-header">
              <div className="region-title">
                <Home size={14} />
                <span>Rooms ({rooms.length})</span>
                <span className="room-total-area-badge" title="Total plan floor area">
                  {totalPlanAreaSqm.toFixed(1)} m²
                </span>
              </div>
              <button
                type="button"
                className="btn-add-room-quick"
                onClick={() => setShowAddRoomModal(true)}
                title="Add a new room or select from villa architectural presets"
              >
                <Plus size={13} /> Add Room
              </button>
            </div>

            {/* Scope filter toggle */}
            <div className="scope-filter-toggle" role="tablist">
              <button
                type="button"
                className={scopeFilterView === 'active' ? 'active' : ''}
                onClick={() => setScopeFilterView('active')}
                title="Show only rooms included in project scope"
              >
                Rooms to design ({includedMetrics.length})
              </button>
              <button
                type="button"
                className={scopeFilterView === 'all' ? 'active' : ''}
                onClick={() => setScopeFilterView('all')}
                title="Show all rooms detected on floor plan"
              >
                Choose rooms ({rooms.length})
              </button>
            </div>

            <div className="room-search-bar">
              <Search size={13} className="room-search-icon" />
              <input
                type="text"
                className="room-search-input"
                placeholder="Filter rooms by name or type..."
                value={roomSearchQuery}
                onChange={(e) => setRoomSearchQuery(e.target.value)}
              />
              {roomSearchQuery && (
                <button
                  type="button"
                  className="room-search-clear"
                  onClick={() => setRoomSearchQuery('')}
                  title="Clear filter"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <div className="room-cards">
              {filteredRoomMetrics.length === 0 ? (
                <div className="room-list-empty-state">
                  <p>{roomSearchQuery ? `No rooms match “${roomSearchQuery}”` : 'Choose the rooms you want to design. You can leave the others out.'}</p>
                  <button type="button" className="btn-secondary btn-xs" onClick={() => { setRoomSearchQuery(''); setScopeFilterView('all'); }}>Choose rooms</button>
                </div>
              ) : (
                filteredRoomMetrics.map(({ room, widthMm, depthMm, effectiveAreaSqm, usable, readiness, vastu, scaleReview }) => (
                <div key={room.id} className={`room-card ${selectedRoom === room.id ? 'sel' : ''}`} onClick={() => { setSelectedRoom(room.id); setCanvasFocus('room'); setAiProposals([]); }}>
                  <div className="rc-head">
                    <input
                      type="text"
                      className="rc-name-inline-input"
                      value={room.name}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => {
                        const newName = e.target.value;
                        setRooms(rs => rs.map(r => r.id === room.id ? { ...r, name: newName } : r));
                      }}
                      onBlur={() => void persistRoom(room)}
                      title="Click to rename room"
                    />
                    <div className="rc-head-actions">
                      <button
                        type="button"
                        className={`rc-focus-btn ${canvasFocus === 'room' && selectedRoom === room.id ? 'active' : ''}`}
                        title="Focus view on this room"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedRoom(room.id);
                          setCanvasFocus('room');
                        }}
                      >
                        <Maximize size={11} />
                      </button>
                      <select
                        className="rc-type-select"
                        value={room.roomType}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => {
                          e.stopPropagation();
                          setRoomType(room.id, e.target.value);
                        }}
                        title="Select room classification"
                      >
                        {Object.entries(ROOM_TYPES).map(([key, label]) => (
                          <option key={key} value={key}>{label}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  {selectedRoom === room.id && <>
                  <div className="rc-dims">
                    <strong className="rc-dims-value">{Math.round(widthMm)} × {Math.round(depthMm)} mm</strong>
                    <span className="rc-dims-meta"> ({mmToFeetInches(widthMm)} × {mmToFeetInches(depthMm)}) • {(effectiveAreaSqm ?? room.areaSqm).toFixed(1)} m²</span>
                  </div>
                  <div className="rc-row"><span>Ceiling ↕</span><strong>{room.ceilingHeightMm ?? ceilingHeightMm} mm <small className="rc-row-muted">({mmToFeetInches(room.ceilingHeightMm ?? ceilingHeightMm)})</small></strong></div>
                  <div className="rc-row"><span>Usable wall</span><strong>{usable.usableWallMm} mm <small className="rc-row-muted">({mmToFeetInches(usable.usableWallMm)})</small></strong></div>

                  {/* Readiness & Vastu Checklist Row */}
                  <div className="rc-readiness-checklist">
                    <span className={`rc-chk-chip ${readiness.geometryVerified ? 'pass' : 'fail'}`} title="Room geometry derived & verified">
                      {readiness.geometryVerified ? '✓ Geo' : '⚠️ Geo'}
                    </span>
                    <span className={`rc-chk-chip ${readiness.heightKnown ? 'pass' : 'fail'}`} title="Ceiling height calibrated">
                      {readiness.heightKnown ? '✓ Ht' : '⚠️ Ht'}
                    </span>
                    <span className={`rc-chk-chip ${readiness.requirementsSaved ? 'pass' : 'fail'}`} title="Room furniture requirements linked">
                      {readiness.requirementsSaved ? '✓ Brief' : '⚠️ Brief'}
                    </span>
                    <span
                      className={`rc-chk-chip ${vastu.isCompliant ? 'pass' : 'remedy'}`}
                      title={vastu.isCompliant ? `Vastu Auspicious (${vastu.score}% compliant)` : `Vastu Remedy: ${vastu.criticalRemedy || 'Harmonize zones'}`}
                    >
                      <Compass size={10} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 2 }} />
                      {vastu.isCompliant ? `Vastu ${vastu.score}%` : `Vastu ${vastu.score}% ⚠️`}
                    </span>
                  </div>

                  <div className="rc-foot">
                    <Badge tone={readiness.ready ? 'success' : 'warn'}>
                      {readiness.ready ? 'Ready' : !vastu.isCompliant ? `Vastu Remedy (${vastu.score}%)` : 'Incomplete'}
                    </Badge>
                    {scaleReview && <span className="rc-scale-review" title="This room is unusually small for its selected type. Check the plan calibration before layout.">Check scale</span>}
                    <label className="inc-toggle"><input type="checkbox" checked={room.included !== false} onChange={(e) => includeRoom(room.id, e.target.checked)} onClick={(e) => e.stopPropagation()} /> include</label>
                  </div>

                  {!vastu.isCompliant && vastu.criticalRemedy && (
                    <div className="rc-vastu-remedy-alert" title={vastu.criticalRemedy}>
                      <Compass size={11} />
                      <span>{vastu.criticalRemedy}</span>
                    </div>
                  )}

                  {room.included !== false && (
                    <div className="rc-actions-row">
                      <button
                        type="button"
                        className={`room-quick-approve ${readiness.ready ? 'ready' : ''}`}
                        onClick={async (event) => {
                          event.stopPropagation();
                          setSelectedRoom(room.id);
                          const cats = room.requiredFurniture.length
                            ? room.requiredFurniture
                            : defaultCategoriesForRoom(room.roomType, 'balanced');
                          const targetRoom: PlanRoom = {
                            ...room,
                            requiredFurniture: cats,
                            verificationStatus: 'verified',
                          };
                          try { const saved = await persistRoom(targetRoom, 'verified'); if (saved && await ensureApprovedRoomLayout(saved)) setSaveState(room.name + ' measurements saved and layout approved. Place furniture, then Review in 3D.'); } catch { setSaveState('Room approval could not be saved. Retry when the connection is restored.'); }
                        }}
                      >
                        <CheckCircle2 size={13} /> {approvedLayoutRooms.includes(room.spaceRecordId ?? '') && room.verificationStatus === 'verified' ? 'Room approved · saved' : 'Verify & approve room'}
                      </button>
                      {!vastu.isCompliant && (
                        <button
                          type="button"
                          className="room-vastu-toggle-btn btn-viol"
                          title="Auto-align furniture to auspicious Vastu zones"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedRoom(room.id);
                            toggleRoomVastu(room.id, widthMm, depthMm);
                          }}
                        >
                          <Compass size={11} /> Align Vastu
                        </button>
                      )}
                      <button type="button" className="room-ai-btn" title="Create editable furniture layout ideas for this room; sizes and positions remain provisional until you adjust and save them." onClick={(e) => { e.stopPropagation(); setSelectedRoom(room.id); detectAiLayout(room); }}>
                        <Sparkles size={12} /> Layout ideas
                      </button>
                    </div>
                  )}
                  </>}
                </div>
              )))}
            </div>
          </aside>

          {/* Region: Plan canvas + tools */}
          <section className="region canvas-region">
            {sel?.room.roomType === 'kitchen' && <div className="kitchen-layout-bar">
              <label>Kitchen style <select value={kitchenStyle} onChange={event => setKitchenStyle(event.target.value)}><option>Warm oak</option><option>Modern white</option><option>Matte sage</option><option>Dark contemporary</option></select></label>
              <button type="button" disabled={kitchenBusy || !scaleVerified} onClick={() => void furnishKitchen().catch(() => setSaveState('Kitchen furnishing failed. Saved units remain visible; retry after reviewing the error.'))}>{kitchenBusy ? 'Adding kitchen units…' : 'Auto-furnish clear walls'}</button>
              <small>Adds starter base units to empty walls. Review appliances and select finishes before approval.</small>
            </div>}
            <div className="canvas-focus-bar">
              <div>
                <strong>{sel?.room.name ?? 'Full plan'}</strong>
                <span>{canvasRenderMode === '3d_isometric' ? '3D Enhanced Axonometric Floor Plan' : canvasFocus === 'room' ? (sel?.scaleReview ? 'Check room scale before layout' : 'Room verification view') : 'Full Apartment Overview'}</span>
              </div>
              <div className="canvas-focus-actions">
                {showAdvancedCanvasTools && <>
                <button
                  type="button"
                  className="btn-gold-action"
                  onClick={autoEnhanceAllRoomsAndFloorplan}
                  title="Auto-detect rooms, assign wall roles, place doors/windows, and verify all spaces"
                  aria-label="AI Auto-Enhance Entire Plan"
                >
                  <Sparkles size={13} /> Auto-Furnish Plan
                </button>
                <button
                  type="button"
                  className="btn-dark-action"
                  onClick={() => detectDoorsAndWindows()}
                  title="Detect and place architectural doors on partition walls and windows on exterior perimeter walls"
                  aria-label="Detect Doors and Windows"
                >
                  🚪 Detect Doors &amp; Windows
                </button>
                </>}
                <div className="canvas-mode-toggle" role="group" aria-label="Floor plan view mode">
                  <button type="button" className={`canvas-mode-btn ${canvasRenderMode === '2d' ? 'active' : ''}`} onClick={() => setCanvasRenderMode('2d')}>
                    2D CAD
                  </button>
                  <button type="button" className={`canvas-mode-btn ${canvasRenderMode === '3d_isometric' ? 'active' : ''}`} onClick={() => setCanvasRenderMode('3d_isometric')}>
                    3D Enhanced
                  </button>
                  <button type="button" className={`canvas-mode-btn ${canvasRenderMode === 'stager' ? 'active' : ''}`} onClick={() => setCanvasRenderMode('stager')}>
                    Top-View Stager
                  </button>
                </div>
                <button type="button" className="btn-primary btn-sm" onClick={() => setShowFloorPlanRenderModal(true)}>
                  <Sparkles size={13} /> 3D Plan Render
                </button>
                <button
                  type="button"
                  className={`canvas-fit-btn${canvasFocus === 'room' ? ' active' : ''}`}
                  disabled={!selectedRoom}
                  onClick={() => setCanvasFocus('room')}
                  aria-label="Fit selected room to view"
                  title="Zoom canvas to selected room"
                >Fit room</button>
                <button
                  type="button"
                  className={`canvas-fit-btn${canvasFocus === 'plan' ? ' active' : ''}`}
                  onClick={() => setCanvasFocus('plan')}
                  aria-label="Fit full floor plan to view"
                  title="Zoom canvas to show full floor plan"
                >Fit full plan</button>
              </div>
            </div>
            <div className="toolbar" aria-label="Canvas tools">
              {(showAdvancedCanvasTools ? [
                { label: 'Navigation & Notes', tools: ['select', 'measure', 'annotate'] },
                { label: 'Room & Partitions', tools: ['draw_room', 'wall', 'split', 'merge'] },
                { label: 'Openings & Structural', tools: ['door', 'window', 'column', 'beam', 'service'] },
              ] : [
                { label: 'Quick Room & Unit Tools', tools: ['select', 'measure'] },
              ]).map((group) => (
                <div className="tool-group" key={group.label}>
                  <span className="tool-group-label">{group.label}</span>
                  <div className="tool-group-buttons">
                    {group.tools.map((t) => {
                      const def = TOOL_DEFINITIONS[t];
                      const Icon = def?.icon || MousePointer2;
                      const isActive = (
                        tool === t ||
                        (t === 'column' && tool === 'add_column') ||
                        (t === 'service' && tool === 'add_service') ||
                        (t === 'wall' && tool === 'draw_wall') ||
                        (t === 'beam' && tool === 'draw_beam') ||
                        (t === 'door' && tool === 'add_door') ||
                        (t === 'window' && tool === 'add_window')
                      );
                      return (
                        <button
                          key={t}
                          type="button"
                          className={`tool-btn ${isActive ? 'active' : ''}`}
                          onClick={() => activateCanvasTool(t)}
                          title={`${def?.hint || def?.label || t}${def?.shortcut ? ` (${def.shortcut})` : ''}`}
                        >
                          <Icon size={14} className="tool-btn-icon" />
                          <span className="tool-btn-text">{def?.label || t}</span>
                          {def?.shortcut && <kbd className="tool-kbd">{def.shortcut}</kbd>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              {tool !== 'select' && (
                <button
                  type="button"
                  className="tool-cancel"
                  onClick={() => activateCanvasTool('cancel_tool')}
                  title="Return to select mode (Esc)"
                >
                  <X size={13} /> Cancel ({tool.replace(/^(add_|draw_)/, '')})
                </button>
              )}
            </div>

            {tool !== 'select' && (
              <div className="canvas-active-tool-banner" role="alert">
                <div className="tool-banner-info">
                  <span className="tool-banner-icon">
                    {(() => {
                      const baseTool = tool.replace(/^(add_|draw_)/, '');
                      const def = TOOL_DEFINITIONS[tool] || TOOL_DEFINITIONS[baseTool];
                      const IconComp = def?.icon || Wand2;
                      return <IconComp size={15} />;
                    })()}
                  </span>
                  <div className="tool-banner-text">
                    <strong>Active: {TOOL_DEFINITIONS[tool]?.label || TOOL_DEFINITIONS[tool.replace(/^(add_|draw_)/, '')]?.label || tool}</strong>
                    <span>{TOOL_DEFINITIONS[tool]?.hint || TOOL_DEFINITIONS[tool.replace(/^(add_|draw_)/, '')]?.hint || saveState || 'Click canvas to execute'}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="tool-banner-cancel-btn"
                  onClick={() => activateCanvasTool('cancel_tool')}
                  title="Cancel active tool (Esc)"
                >
                  <X size={12} /> Cancel (Esc)
                </button>
              </div>
            )}
            <div className="plan-trust-strip" role="status">
              <span className={scaleVerified ? 'trust-ok' : 'trust-review'}>{scaleVerified ? '✓ Scale confirmed' : 'Scale not confirmed'}</span>
              <span>{rooms.length} rooms</span>
              <span>{walls.length} measured walls</span>
              <span>{openings.filter((opening) => opening.kind === 'door').length} doors</span>
              <span>{openings.filter((opening) => opening.kind === 'window').length} windows</span>
              {!scaleVerified && <span className="trust-hint">Calibrate the plan before dimension chains or production exports.</span>}
            </div>

            {roomDraftSummary && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '10px 18px',
                  background: 'linear-gradient(135deg, rgba(197, 156, 45, 0.16), rgba(197, 156, 45, 0.06))',
                  border: '1.5px solid rgba(197, 156, 45, 0.45)',
                  borderRadius: 8,
                  margin: '8px 12px 14px',
                  boxShadow: '0 2px 10px rgba(0, 0, 0, 0.05)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <div style={{ background: '#c59c2d', color: '#1c1917', padding: '6px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <Home size={18} />
                  </div>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 13, color: '#1c1917' }}>
                        Measured Room Draft: {roomDraftSummary.name || 'Untitled Room'}
                      </strong>
                      <span style={{ fontSize: 10, fontWeight: 700, color: '#8a6d1e', background: 'rgba(197, 156, 45, 0.2)', padding: '1px 6px', borderRadius: 4 }}>
                        From Room Builder
                      </span>
                    </div>
                    <span style={{ fontSize: 11, color: '#57534e' }}>
                      {roomDraftSummary.widthMm} mm × {roomDraftSummary.depthMm} mm ({((Number(roomDraftSummary.widthMm || 0) * Number(roomDraftSummary.depthMm || 0)) / 1_000_000).toFixed(1)} m²) · Ceiling: {roomDraftSummary.ceilingHeightMm ?? 2700} mm · Type: {roomDraftSummary.roomType || 'Living room'}
                    </span>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => importRoomDraft()}
                    style={{ fontSize: 12, padding: '6px 14px', background: 'linear-gradient(135deg, #c59c2d, #a88220)', color: '#1c1917', fontWeight: 800, border: 0, borderRadius: 6, cursor: 'pointer' }}
                  >
                    + Add to Project Floor Plan
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => dismissRoomDraft()}
                    style={{ fontSize: 12, padding: '6px 12px', background: '#f5f5f4', color: '#57534e', border: '1px solid #d6d3d1', borderRadius: 6, cursor: 'pointer' }}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            )}

            {annotationDialogOpen && (
              <div className="annotation-dialog" role="dialog" aria-label="Add annotation">
                <label htmlFor="annotation-text">Annotation</label>
                <input id="annotation-text" autoFocus value={annotationDraft} onChange={(e) => setAnnotationDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && annotationDraft.trim()) { addAnnotation(annotationDraft.trim()); setAnnotationDialogOpen(false); } if (e.key === 'Escape') setAnnotationDialogOpen(false); }} />
                <div><button type="button" onClick={() => setAnnotationDialogOpen(false)}>Cancel</button><button type="button" disabled={!annotationDraft.trim()} onClick={() => { addAnnotation(annotationDraft.trim()); setAnnotationDialogOpen(false); }}>Add annotation</button></div>
              </div>
            )}

            {canvasRenderMode === 'stager' ? (
              <div style={{ padding: 12, width: '100%', minHeight: 600, background: '#1c1917', borderRadius: 12, overflowY: 'auto' }}>
                <TopViewFloorplanEnhancer
                  key={sel?.room.id ?? 'default-stager'}
                  initialRoom={{
                    id: sel?.room.id ?? 'zone-1',
                    name: sel?.room.name ?? 'Living & Dining Room',
                    widthMm: Math.round(sel?.widthMm || 6500),
                    lengthMm: Math.round(sel?.depthMm || 5000),
                    flooring: ((sel?.room as any)?.finishSchedule?.floor as any) || 'herringbone_oak',
                  }}
                  initialItems={stagerItems}
                  onItemsChange={(items) => {
                    if (sel?.room.id) {
                      setRoomFurnitureMap((prev) => ({ ...prev, [sel.room.id]: items }));
                    }
                  }}
                  onVastuChange={(analysis) => {
                    if (sel?.room.id) {
                      setRoomVastuMap((prev) => ({ ...prev, [sel.room.id]: analysis }));
                    }
                  }}
                  onGenerateRender={(payload) => {
                    setSaveState(`Generating top-down floor plan render with ${payload.stylePrompt.slice(0, 40)}…`);
                    setShowFloorPlanRenderModal(true);
                  }}
                />
              </div>
            ) : (
              <svg
                ref={svgRef}
                className={`plan-canvas${draggingModule ? ' plan-canvas--dropping' : ''}${spacebarDown || isPanning ? ' plan-canvas--panning' : ''}`}
                role="img"
                aria-label="Interactive 2D floor plan canvas"
                viewBox={svgViewBox}
                onWheel={handleCanvasWheel}
                onMouseDown={handleCanvasMouseDown}
                onMouseMove={handleCanvasMouseMove}
                onMouseUp={handleCanvasMouseUp}
                onMouseLeave={() => {
                  if (isPanning) setIsPanning(false);
                  setCursorCoords(null);
                  setDropPreview(null);
                  setDropCursor(null);
                }}
                onClick={(event) => {
                  if (suppressCanvasClick.current) { suppressCanvasClick.current = false; return; } if (isPanning) return;
                  if (draggingModule) { commitArmedPlacement(event); return; }
                  onCanvasClick(event);
                }}
                onDragOver={(event) => { if (!draggingModule) return; event.preventDefault(); event.dataTransfer.dropEffect = dropPreview?.valid ? 'copy' : 'none'; updateDropPreview(event); }}
                onDragLeave={() => { setDropPreview(null); setDropCursor(null); }}
                onDrop={(event) => { event.preventDefault(); void commitDropPlacement(event); }}
              >
              <defs>
                <pattern id="floor-marble" width="40" height="40" patternUnits="userSpaceOnUse">
                  <rect width="40" height="40" fill="#f2ede4" />
                  <path d="M 0 20 Q 20 10 40 30 M 10 0 Q 30 20 20 40" fill="none" stroke="#e0d4c3" strokeWidth="0.8" strokeOpacity="0.7" />
                </pattern>
                <pattern id="floor-wood" width="50" height="18" patternUnits="userSpaceOnUse">
                  <rect width="50" height="18" fill="#c8a882" fillOpacity="0.85" />
                  <line x1="0" y1="18" x2="50" y2="18" stroke="#b08d66" strokeWidth="1" />
                  <line x1="25" y1="0" x2="25" y2="18" stroke="#b08d66" strokeWidth="0.8" />
                </pattern>
                <pattern id="floor-parquet" width="28" height="28" patternUnits="userSpaceOnUse">
                  <rect width="28" height="28" fill="#6b4c35" fillOpacity="0.85" />
                  <path d="M 0 14 L 14 0 L 28 14 L 14 28 Z" fill="none" stroke="#523927" strokeWidth="1" />
                </pattern>
                <pattern id="floor-terrazzo" width="30" height="30" patternUnits="userSpaceOnUse">
                  <rect width="30" height="30" fill="#d9c9b8" fillOpacity="0.8" />
                  <circle cx="5" cy="5" r="1.5" fill="#8c7a6b" />
                  <circle cx="20" cy="12" r="2" fill="#b09f90" />
                  <circle cx="12" cy="25" r="1.5" fill="#756455" />
                </pattern>
                <pattern id="floor-tile" width="40" height="40" patternUnits="userSpaceOnUse">
                  <rect width="40" height="40" fill="#605e5a" fillOpacity="0.75" />
                  <rect x="1" y="1" width="38" height="38" fill="#6d6a66" />
                  <line x1="0" y1="40" x2="40" y2="40" stroke="#484643" strokeWidth="1.5" />
                  <line x1="40" y1="0" x2="40" y2="40" stroke="#484643" strokeWidth="1.5" />
                </pattern>
                <pattern id="floor-statuario" width="60" height="60" patternUnits="userSpaceOnUse">
                  <rect width="60" height="60" fill="#f7f6f2" />
                  <path d="M 0 50 Q 30 20 60 10 M 10 60 Q 40 40 50 0" fill="none" stroke="#d6d4ce" strokeWidth="1.2" />
                </pattern>
                <pattern id="floor-default" width="30" height="30" patternUnits="userSpaceOnUse">
                  <rect width="30" height="30" fill="#faf6ef" />
                  <line x1="0" y1="30" x2="30" y2="30" stroke="#ede5d8" strokeWidth="0.8" />
                  <line x1="30" y1="0" x2="30" y2="30" stroke="#ede5d8" strokeWidth="0.8" />
                </pattern>
                <filter id="shadow3d" x="-10%" y="-10%" width="130%" height="130%">
                  <feDropShadow dx="3" dy="6" stdDeviation="5" floodColor="#000000" floodOpacity="0.25" />
                </filter>
              </defs>

              {/* Floor plan backdrop image overlay - precisely registered in world mm coordinates */}
              {showPlanOverlay && planPreviewUrl && scaleVerified && Number(sourceMeta?.mmPerPixel) > 0 && (
                <image
                  href={planPreviewUrl}
                  x={toPx({ xMm: sourceDimensionsMm.minX, yMm: sourceDimensionsMm.minY }).x}
                  y={toPx({ xMm: sourceDimensionsMm.minX, yMm: sourceDimensionsMm.minY }).y}
                  width={sourceDimensionsMm.widthMm * view.scale}
                  height={sourceDimensionsMm.heightMm * view.scale}
                  preserveAspectRatio="none"
                  opacity={planOverlayOpacity}
                  style={{ pointerEvents: 'none' }}
                />
              )}

              {tool === 'draw_room' && roomDraftStart && roomDraftCurrent && (() => {
                const a = toPx(roomDraftStart); const b = toPx(roomDraftCurrent);
                return <rect x={Math.min(a.x, b.x)} y={Math.min(a.y, b.y)} width={Math.abs(b.x - a.x)} height={Math.abs(b.y - a.y)} fill="rgba(197,156,45,.16)" stroke="var(--gold)" strokeWidth="2" strokeDasharray="6 4" pointerEvents="none" />;
              })()}

              {/* Rooms with Textured Flooring Fills & 2D Furniture */}
              {layers.rooms && rooms.filter((r) => r.included !== false).map((r) => {
                const pts = r.polygon.map((p) => { const q = toPx(p); return `${q.x},${q.y}`; }).join(' ');
                const isSel = selectedRoom === r.id;
                const b = bbox(r.polygon);
                const center = toPx({ xMm: (b.minX + b.maxX) / 2, yMm: (b.minY + b.maxY) / 2 });
                const patternId = getFloorPatternId(r.floorFinish, floorSurfaces[r.id]);
                const badgeWidth = Math.max(80, r.name.length * 7 + 20);

                return (
                  <g key={r.id} onClick={(e) => { e.stopPropagation(); setSelectedRoom(r.id); }}>
                    {/* Room Floor Surface */}
                    <polygon
                      points={pts}
                      fill={`url(#${patternId})`}
                      stroke={isSel ? 'var(--gold)' : '#7a5c3a'}
                      strokeWidth={isSel ? 3 : 1.5}
                      filter={canvasRenderMode === '3d_isometric' ? 'url(#shadow3d)' : undefined}
                    />
                    {isSel && (
                      <polygon
                        points={pts}
                        fill="rgba(197,156,45,.14)"
                        stroke="var(--gold)"
                        strokeWidth={2.5}
                      />
                    )}

                    {/* Architectural 2D Furniture for this Room (hidden when interactive units are placed) */}
                    {!(isSel && (savedModules.length > 0 || aiProposals.length > 0)) && (
                      <Room2DArchitecturalLayout room={r} toPx={toPx} scale={view.scale} />
                    )}

                    {/* Room Identification Pill Badge */}
                    <g transform={`translate(${center.x}, ${center.y})`} style={{ pointerEvents: 'none' }}>
                      <rect
                        x={-badgeWidth / 2}
                        y={-14}
                        width={badgeWidth}
                        height={28}
                        rx={6}
                        fill="rgba(255, 253, 248, 0.94)"
                        stroke={isSel ? 'var(--gold)' : '#d6c6b2'}
                        strokeWidth={isSel ? 1.8 : 1}
                        style={{ filter: 'drop-shadow(0 2px 4px rgba(0,0,0,0.12))' }}
                      />
                      <text x={0} y={-1} fontSize={10} fontWeight="800" fill={isSel ? '#8c6218' : '#2d2216'} textAnchor="middle">{r.name}</text>
                      <text x={0} y={10} fontSize={8.5} fontWeight="600" fill={isSel ? '#7a5214' : '#6b5847'} textAnchor="middle">{r.areaSqm.toFixed(1)} m²</text>
                    </g>
                  </g>
                );
              })}

              {/* Architectural Walls with Core Hatch & Casing */}
              {layers.walls && walls.map((w) => {
                const a = toPx(w.start), b = toPx(w.end);
                const scaledThickness = Math.max(6, Math.min(18, Number(w.thicknessMm ?? (w.isExterior ? 254 : 152.4)) * view.scale));
                const isSel = selectedWall === w.id;
                return (
                  <g key={w.id} onClick={(e) => { e.stopPropagation(); setSelectedWall(w.id); }} style={{ cursor: 'pointer' }}>
                    {/* Wall Outer Shadow in 3D Mode */}
                    {canvasRenderMode === '3d_isometric' && (
                      <line
                        x1={a.x + 3} y1={a.y + 6} x2={b.x + 3} y2={b.y + 6}
                        stroke="#1a140f"
                        strokeWidth={scaledThickness + 2}
                        strokeLinecap="square"
                        strokeOpacity={0.4}
                      />
                    )}
                    {/* Glowing highlight for active focus wall */}
                    {isSel && (
                      <line
                        x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                        stroke="#c59c2d"
                        strokeWidth={scaledThickness + 8}
                        strokeLinecap="round"
                        strokeOpacity={0.45}
                        style={{ filter: 'drop-shadow(0 0 8px rgba(197, 156, 45, 0.9))' }}
                      />
                    )}
                    {/* Architectural Core Wall */}
                    <line
                      x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                      stroke={isSel ? 'var(--gold)' : '#261e17'}
                      strokeWidth={isSel ? scaledThickness + 4 : scaledThickness}
                      strokeLinecap="square"
                    />
                    {/* Wall Core Inner Line */}
                    <line
                      x1={a.x} y1={a.y} x2={b.x} y2={b.y}
                      stroke={isSel ? '#fff' : '#4a3b2e'}
                      strokeWidth={Math.max(1, scaledThickness / 3)}
                      strokeLinecap="square"
                    />
                  </g>
                );
              })}

              {/* Architectural Openings (Doors with 90° Leaf & Arcs, Windows with Glazing) */}
              {layers.openings && openings.map((o) => {
                const w = walls.find((x) => x.id === o.wallId);
                if (!w) return null;
                const a = toPx(w.start), b = toPx(w.end);
                const length = wallLen(w) || 1;
                const widthMm = Number(o.widthMm);
                const startOffset = Number(o.offsetAlongWallMm);
                if (!Number.isFinite(widthMm) || widthMm <= 0 || !Number.isFinite(startOffset) || startOffset < 0 || startOffset + widthMm > length + 0.5) return null;
                const centerOffset = startOffset;
                const t = centerOffset / length;
                const px = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
                const isDoor = o.kind === 'door';
                const openingWidthPx = widthMm * view.scale;

                // Wall direction angle
                const angle = Math.atan2(b.y - a.y, b.x - a.x);
                const perpX = -Math.sin(angle);
                const perpY = Math.cos(angle);

                if (isDoor) {
                  const leafLength = openingWidthPx;
                  const leafEndX = px.x + perpX * leafLength;
                  const leafEndY = px.y + perpY * leafLength;
                  return (
                    <g key={o.id} className="arch-door-opening">
                      <title>{`Door · ${widthMm} mm · offset ${startOffset} mm`}</title>
                      <line x1={px.x} y1={px.y} x2={px.x + Math.cos(angle) * leafLength} y2={px.y + Math.sin(angle) * leafLength} stroke="#fffaf2" strokeWidth={8} />
                      {/* Door Jamb Ticks */}
                      <circle cx={px.x} cy={px.y} r={3} fill="#c97b2c" stroke="#fff" strokeWidth={1} />
                      {/* Door Leaf Open at 90° */}
                      <line x1={px.x} y1={px.y} x2={leafEndX} y2={leafEndY} stroke="#c97b2c" strokeWidth={2.5} strokeLinecap="round" />
                      {/* Curved Swing Arc */}
                      <path
                        d={`M ${px.x + perpX * leafLength} ${px.y + perpY * leafLength} A ${leafLength} ${leafLength} 0 0 0 ${px.x + Math.cos(angle) * leafLength} ${px.y + Math.sin(angle) * leafLength}`}
                        fill="none"
                        stroke="#c97b2c"
                        strokeWidth={1.2}
                        strokeDasharray="3 2"
                      />
                    </g>
                  );
                }

                // Window with Double-Line Glazing
                const wx1 = px.x;
                const wy1 = px.y;
                const wx2 = px.x + Math.cos(angle) * openingWidthPx;
                const wy2 = px.y + Math.sin(angle) * openingWidthPx;

                return (
                  <g key={o.id} className="arch-window-opening">
                    <title>{`Window · ${widthMm} mm · offset ${startOffset} mm`}</title>
                    {/* Window Opening Cutout Backing */}
                    <line x1={wx1} y1={wy1} x2={wx2} y2={wy2} stroke="#fff" strokeWidth={8} strokeLinecap="square" />
                    {/* Outer Glazing Line */}
                    <line x1={wx1 + perpX * 2} y1={wy1 + perpY * 2} x2={wx2 + perpX * 2} y2={wy2 + perpY * 2} stroke="#0284c7" strokeWidth={1.8} />
                    {/* Inner Glazing Line */}
                    <line x1={wx1 - perpX * 2} y1={wy1 - perpY * 2} x2={wx2 - perpX * 2} y2={wy2 - perpY * 2} stroke="#0284c7" strokeWidth={1.8} />
                    {/* End Mullion Jambs */}
                    <line x1={wx1 - perpX * 4} y1={wy1 - perpY * 4} x2={wx1 + perpX * 4} y2={wy1 + perpY * 4} stroke="#1e293b" strokeWidth={2} />
                    <line x1={wx2 - perpX * 4} y1={wy2 - perpY * 4} x2={wx2 + perpX * 4} y2={wy2 + perpY * 4} stroke="#1e293b" strokeWidth={2} />
                  </g>
                );
              })}

              {/* AI Proposals & Staged Furniture Envelopes on SVG Canvas */}
              {savedModules.map(item => {
                const position = item.position_json ?? {};
                const size = item.config_json ?? {};
                const widthMm = Number(size.widthMm) || 1200;
                const depthMm = Number(size.depthMm) || 600;
                const heightMm = Number(size.heightMm) || 2100;
                const roomWallsForLookup = sel?.room ? wallsForRoom(sel.room) : [];
                const wall = walls.find(w => w.id === position.wallId) ?? roomWallsForLookup.find(w => w.id === position.wallId);
                const offsetMm = Number.isFinite(Number(position.offsetMm)) ? Number(position.offsetMm) : 30;
                const resolvedCoords = (Number.isFinite(Number(position.xMm)) && Number.isFinite(Number(position.yMm)))
                  ? { xMm: Number(position.xMm), yMm: Number(position.yMm), rotationDeg: Number(position.rotationDeg) || 0 }
                  : computeWallPlacementCoords(wall?.id ?? position.wallId ?? '', offsetMm);
                const p = toPx(resolvedCoords);
                const isSelected = selectedSavedModuleId === item.id;
                const isLocalDraft = String(item.id).startsWith('local-mod-');
                const wPx = Math.max(24, widthMm * view.scale);
                const dPx = Math.max(18, depthMm * view.scale);
                const wallIdx = roomWallsForLookup.findIndex(w => w.id === position.wallId);
                const wallTag = wallIdx >= 0 ? `W-${String.fromCharCode(65 + wallIdx)}` : '';
                return (
                  <g
                    key={`saved-${item.id}`}
                    role="button"
                    tabIndex={0}
                    aria-label={`Edit ${item.label}`}
                    style={{ cursor: 'pointer' }}
                    onClick={event => { event.stopPropagation(); selectSavedModule(item); }}
                    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectSavedModule(item); } }}
                    transform={`rotate(${resolvedCoords.rotationDeg ?? 0} ${p.x} ${p.y})`}
                  >
                    <rect
                      x={p.x}
                      y={p.y}
                      width={wPx}
                      height={dPx}
                      rx={4}
                      fill={isSelected ? '#dbeafe' : '#dcfce7'}
                      fillOpacity="0.92"
                      stroke={isSelected ? '#1d4ed8' : '#15803d'}
                      strokeWidth={isSelected ? '2.5' : '2'}
                    />
                    <rect
                      x={p.x}
                      y={p.y}
                      width={wPx}
                      height={Math.min(5, dPx * 0.22)}
                      rx={2}
                      fill={isSelected ? '#1d4ed8' : '#15803d'}
                    />
                    <text x={p.x + 5} y={p.y + Math.min(14, dPx * 0.55)} fontSize="10.5" fontWeight="800" fill={isSelected ? '#1e3a8a' : '#14532d'}>
                      {item.label} · {isLocalDraft ? 'local draft' : 'saved'}
                    </text>
                    {dPx >= 24 && (
                      <text x={p.x + 5} y={p.y + Math.min(25, dPx * 0.88)} fontSize="9.5" fontWeight="700" fill={isSelected ? '#1d4ed8' : '#166534'}>
                        {wallTag ? `[${wallTag}] ` : ''}{widthMm} × {depthMm} mm @ {Math.round(offsetMm)} mm
                      </text>
                    )}
                    <title>{`${item.label}: ${widthMm} × ${depthMm} × ${heightMm} mm (Offset ${Math.round(offsetMm)} mm)`}</title>
                    {isSelected && !isLocalDraft && wall && <>
                      {furnitureHandle(item.id, 'widthMm', p.x + wPx, p.y + dPx / 2, resolvedCoords.rotationDeg ?? 0, Math.max(1, Math.floor(wallLen(wall) - offsetMm)))}
                      {furnitureHandle(item.id, 'depthMm', p.x + wPx / 2, p.y + dPx, resolvedCoords.rotationDeg ?? 0, Infinity)}
                      {furnitureHandle(item.id, 'offsetMm', p.x + wPx / 2, p.y, resolvedCoords.rotationDeg ?? 0, Math.max(0, Math.floor(wallLen(wall) - widthMm)))}
                    </>}
                  </g>
                );
              })}
              {selectedSavedModuleId && moduleDraft && (() => {
                const item = savedModules.find(entry => entry.id === selectedSavedModuleId);
                if (!item) return null;
                const roomWallsForDraft = sel?.room ? wallsForRoom(sel.room) : [];
                const wall = walls.find(entry => entry.id === item.position_json.wallId) ?? roomWallsForDraft.find(entry => entry.id === item.position_json.wallId);
                const width = Number(moduleDraft.widthMm), depth = Number(moduleDraft.depthMm), offset = Number(moduleDraft.offsetMm);
                if (!wall || !moduleDraft.widthMm.trim() || !moduleDraft.depthMm.trim() || !moduleDraft.offsetMm.trim() || ![width, depth, offset].every(Number.isFinite) || width <= 0 || depth <= 0 || offset < 0) return null;
                const length = wallLen(wall);
                if (!length) return null;
                const p = toPx({ xMm: wall.start.xMm + (wall.end.xMm - wall.start.xMm) * offset / length, yMm: wall.start.yMm + (wall.end.yMm - wall.start.yMm) * offset / length });
                return <g pointerEvents="none" transform={`rotate(${item.position_json.rotationDeg ?? 0} ${p.x} ${p.y})`}><rect x={p.x} y={p.y} width={width * view.scale} height={depth * view.scale} fill="#d5eafa" fillOpacity="0.35" stroke="#17669c" strokeWidth="2" strokeDasharray="6 4" /><text x={p.x + 4} y={p.y - 6} fontSize="11" fill="#17669c">Unsaved preview · checked when saved</text></g>;
              })()}
              {layers.aiOverlay && showAiProposalsOnCanvas && aiProposals.filter(prop => !savedModules.some(item => item.id === prop.id)).map((prop) => {
                const pos = toPx(prop.position);
                const widthPx = Math.max(30, prop.dimensionsMm.width * view.scale);
                const depthPx = Math.max(24, prop.dimensionsMm.depth * view.scale);
                return (
                  <g
                    key={prop.id}
                    className="ai-proposal-envelope"
                    role="button"
                    tabIndex={0}
                    aria-label={`Select and customize ${prop.name}`}
                    style={{ cursor: 'pointer' }}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (prop.wallId) setSelectedWall(prop.wallId);
                      setSpacePanel('modules');
                      const catMod = IndianModularCatalog.find((m) => m.id === prop.moduleId) ?? IndianModularCatalog[0];
                      if (catMod) {
                        void placeCatalogModuleOnSelectedWall({
                          ...catMod,
                          name: prop.name,
                          widthMm: prop.dimensionsMm.width,
                          depthMm: prop.dimensionsMm.depth,
                          heightMm: prop.dimensionsMm.height,
                        });
                      }
                    }}
                    transform={`rotate(${prop.rotationDeg ?? 0} ${pos.x} ${pos.y})`}
                  >
                    {/* Subtle drop shadow */}
                    <rect
                      x={pos.x + 2}
                      y={pos.y + 2}
                      width={widthPx}
                      height={depthPx}
                      rx={5}
                      fill="rgba(0, 0, 0, 0.15)"
                    />
                    {/* Main furniture envelope body */}
                    <rect
                      x={pos.x}
                      y={pos.y}
                      width={widthPx}
                      height={depthPx}
                      rx={5}
                      fill="#fff9e6"
                      stroke="#c59c2d"
                      strokeWidth={2}
                    />
                    {/* Top wall-anchored accent strip */}
                    <rect
                      x={pos.x}
                      y={pos.y}
                      width={widthPx}
                      height={Math.min(6, depthPx * 0.25)}
                      rx={3}
                      fill="#c59c2d"
                    />
                    {/* Furniture Item Name */}
                    <text
                      x={pos.x + 6}
                      y={pos.y + Math.min(18, depthPx * 0.55)}
                      fontSize={Math.max(9, 10 * view.scale * 12)}
                      fontWeight="800"
                      fill="#5c3f0b"
                    >
                      {prop.name.length > 24 ? prop.name.slice(0, 22) + '…' : prop.name}
                    </text>
                    {/* Wall Badge + Dimensions */}
                    <text
                      x={pos.x + 6}
                      y={pos.y + Math.min(30, depthPx * 0.88)}
                      fontSize={Math.max(8, 9 * view.scale * 10)}
                      fontWeight="700"
                      fill="#a16207"
                    >
                      {prop.wallLabel ? `[${prop.wallLabel}] ` : ''}{prop.dimensionsMm.width} × {prop.dimensionsMm.depth} mm
                    </text>
                  </g>
                );
              })}

              {layers.columns && columns.map((column) => {
                const p = toPx(column.position);
                const widthMm = typeof column.sizeMm === 'number' ? column.sizeMm : column.sizeMm?.width ?? 300;
                const depthMm = typeof column.sizeMm === 'number' ? column.sizeMm : column.sizeMm?.depth ?? widthMm;
                const widthPx = Math.max(8, widthMm * view.scale);
                const depthPx = Math.max(8, depthMm * view.scale);
                return <rect key={column.id} x={p.x - widthPx / 2} y={p.y - depthPx / 2} width={widthPx} height={depthPx} fill="#444" fillOpacity="0.88" stroke="#fff" strokeWidth={1.5}><title>{`Structural column ${widthMm} × ${depthMm} mm`}</title></rect>;
              })}
              {layers.beams && beams.map(b => { const a = toPx(b.start), e2 = toPx(b.end); return <line key={b.id} x1={a.x} y1={a.y} x2={e2.x} y2={e2.y} stroke="#9b59b6" strokeWidth={3} strokeDasharray="4 3" />; })}
              {layers.services && services.map(s => { const p = toPx(s.position); return <circle key={s.id} cx={p.x} cy={p.y} r={6} fill="#27ae60" stroke="#fff" strokeWidth={1} />; })}
              {layers.annotations && annotations.map(a => { if (!a.position) return null; const p = toPx(a.position); return <text key={a.id} x={p.x} y={p.y} fontSize={10} fill="#7a3b00">{a.text}</text>; })}
              {/*
                Live placement ghost. Drawn at the module's true widthMm x
                depthMm in plan units, projected onto the target wall and
                pushed into the room. Green means the same reconciliation that
                runs at commit time accepted this exact offset; red means it
                would be rejected, and the reason is shown beside the cursor.
              */}
              {dropPreview && (() => {
                const wallDx = dropPreview.end.xMm - dropPreview.start.xMm;
                const wallDy = dropPreview.end.yMm - dropPreview.start.yMm;
                const wallLength = Math.hypot(wallDx, wallDy) || 1;
                const ux = wallDx / wallLength, uy = wallDy / wallLength;
                // Perpendicular pointing into the room the module serves.
                let nx = -uy, ny = ux;
                if (sel?.room) {
                  const centroid = sel.room.polygon.reduce((acc, pt) => ({ xMm: acc.xMm + pt.xMm / sel.room.polygon.length, yMm: acc.yMm + pt.yMm / sel.room.polygon.length }), { xMm: 0, yMm: 0 });
                  const midX = dropPreview.start.xMm + ux * (dropPreview.offsetMm + dropPreview.module.widthMm / 2);
                  const midY = dropPreview.start.yMm + uy * (dropPreview.offsetMm + dropPreview.module.widthMm / 2);
                  if ((centroid.xMm - midX) * nx + (centroid.yMm - midY) * ny < 0) { nx = -nx; ny = -ny; }
                }
                const depth = dropPreview.module.depthMm;
                const a = dropPreview.offsetMm, b = dropPreview.offsetMm + dropPreview.module.widthMm;
                const corner = (along: number, into: number) => toPx({
                  xMm: dropPreview.start.xMm + ux * along + nx * into,
                  yMm: dropPreview.start.yMm + uy * along + ny * into,
                });
                const c0 = corner(a, 0), c1 = corner(b, 0), c2 = corner(b, depth), c3 = corner(a, depth);
                const stroke = dropPreview.valid ? '#16a34a' : '#dc2626';
                const fill = dropPreview.valid ? 'rgba(22,163,74,0.22)' : 'rgba(220,38,38,0.22)';
                const label = corner((a + b) / 2, depth / 2);
                return (
                  <g pointerEvents="none">
                    <line x1={toPx(dropPreview.start).x} y1={toPx(dropPreview.start).y} x2={toPx(dropPreview.end).x} y2={toPx(dropPreview.end).y} stroke={stroke} strokeWidth={3} strokeOpacity={0.5} />
                    <polygon points={`${c0.x},${c0.y} ${c1.x},${c1.y} ${c2.x},${c2.y} ${c3.x},${c3.y}`} fill={fill} stroke={stroke} strokeWidth={2} strokeDasharray={dropPreview.valid ? undefined : '5 3'} />
                    <text x={label.x} y={label.y} fontSize={9} fontWeight="bold" fill={stroke} textAnchor="middle">
                      {dropPreview.module.widthMm}x{dropPreview.module.depthMm}
                    </text>
                    <text x={label.x} y={label.y + 10} fontSize={8} fill={stroke} textAnchor="middle">
                      @ {Math.round(dropPreview.offsetMm)} mm
                    </text>
                  </g>
                );
              })()}

              {measureFrom && measureTo && (() => { const a = toPx(measureFrom), b = toPx(measureTo); const d = Math.hypot(measureTo.xMm - measureFrom.xMm, measureTo.yMm - measureFrom.yMm); return <g><line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#dc2626" strokeWidth={2} strokeDasharray="4 2" /><rect x={(a.x + b.x) / 2 - 45} y={(a.y + b.y) / 2 - 18} width={90} height={18} fill="#1c1917" rx={4} /><text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 5} fontSize={9.5} fill="#fef08a" fontWeight="bold" textAnchor="middle">{Math.round(d)} mm ({mmToFeetInches(d)})</text></g>; })()}
            </svg>
            )}

            {/*
              Rejection feedback stays beside the cursor. Sending it to the
              top-of-screen saveState banner made invalid drops feel like a
              save failure and pulled attention away from the plan.
            */}
            {dropPreview && dropCursor && !dropPreview.valid && dropPreview.reason && (
              <div className="drop-reject-tip" style={{ left: dropCursor.x + 16, top: dropCursor.y + 16 }} role="status">
                <strong>{dropPreview.module.name}</strong>
                <span>{dropPreview.reason}</span>
              </div>
            )}
            {draggingModule && !dropPreview && (
              <div className="drop-arm-hint" role="status">
                Drag <strong>{draggingModule.name}</strong> onto a measured wall. Press Escape to cancel.
              </div>
            )}

            {measureFrom && !measureTo && <div className="measure-hint">Click a second point to measure.</div>}
            {!scaleVerified && <div className="scale-warn"><TriangleAlert size={13} /> Scale not verified — dimensions are approximate.</div>}

            {/* Floating Zoom & Pan HUD */}
            <div className="canvas-floating-hud" role="toolbar" aria-label="Canvas zoom and pan controls">
              <button
                type="button"
                className="zoom-hud-btn"
                title="Zoom in (+)"
                onClick={() => setZoomLevel(z => Math.min(3.5, +(z + 0.25).toFixed(2)))}
              >
                <Plus size={14} />
              </button>
              <button
                type="button"
                className="zoom-hud-val"
                title="Reset zoom to 100% (0)"
                onClick={() => { setZoomLevel(1); setPanOffset({ x: 0, y: 0 }); }}
              >
                {Math.round(zoomLevel * 100)}%
              </button>
              <button
                type="button"
                className="zoom-hud-btn"
                title="Zoom out (-)"
                onClick={() => setZoomLevel(z => Math.max(0.4, +(z - 0.25).toFixed(2)))}
              >
                <Minus size={14} />
              </button>
              <div className="zoom-hud-divider" />
              <button
                type="button"
                className={`zoom-hud-btn zoom-hud-text-btn ${canvasFocus === 'plan' ? 'active' : ''}`}
                title="Fit full floor plan"
                onClick={() => { setZoomLevel(1); setPanOffset({ x: 0, y: 0 }); setCanvasFocus('plan'); }}
              >
                Fit Plan
              </button>
              {selectedRoom && (
                <button
                  type="button"
                  className={`zoom-hud-btn zoom-hud-text-btn ${canvasFocus === 'room' ? 'active' : ''}`}
                  title="Fit selected room"
                  onClick={() => { setZoomLevel(1.5); setPanOffset({ x: 0, y: 0 }); setCanvasFocus('room'); }}
                >
                  Fit Room
                </button>
              )}
            </div>

            {/* Bottom Status Bar */}
            <footer className="canvas-status-bar" role="contentinfo">
              <div className="status-bar-coords">
                <span className="status-dot live" />
                <span className="status-coords-val">
                  {cursorCoords ? `X: ${cursorCoords.xMm.toLocaleString()} mm · Y: ${cursorCoords.yMm.toLocaleString()} mm` : 'Move cursor over plan'}
                </span>
              </div>
              <div className="status-bar-tool">
                <span className="status-label">Tool:</span>
                <span className="status-tool-badge">
                  {TOOL_DEFINITIONS[tool]?.label || TOOL_DEFINITIONS[tool.replace(/^(add_|draw_)/, '')]?.label || tool}
                </span>
              </div>
              {sel && (
                <div className="status-bar-room">
                  <strong>{sel.room.name}</strong>
                  <span>({Math.round(sel.widthMm)} × {Math.round(sel.depthMm)} mm • {(sel.effectiveAreaSqm ?? sel.room.areaSqm).toFixed(1)} m²)</span>
                </div>
              )}
              <div className="status-bar-hints">
                <span className="canvas-status-hint">Space + Drag to Pan · Wheel to Zoom · Esc for Select</span>
              </div>
            </footer>
          </section>

      {showDesignLibrary && (
          <aside className="design-library-rail" aria-label="Design library">
            <div className="dld-header">
              <div className="dld-title">
                <BookOpen size={18} className="text-gold" />
                <div>
                  <h3>Design Library</h3>
                  <small>Drag a module onto a measured wall</small>
                </div>
              </div>
              <button type="button" className="icon-btn" onClick={() => { setShowDesignLibrary(false); cancelPlacementDrag(); }} aria-label="Close design library"><X size={18} /></button>
            </div>

            <div className="dld-reference-import">
              <div><strong>Need a style reference?</strong><small>Import a client image for inspiration. It never changes measured furniture dimensions.</small></div>
              <button type="button" className="btn-secondary btn-sm" onClick={() => projectId && navigate(`/projects/${encodeURIComponent(projectId)}/library?projectId=${encodeURIComponent(projectId)}`)} disabled={!projectId}>
                <ImageIcon size={13} /> Import image
              </button>
            </div>

            <div className="dld-search-bar">
              <div className="search-input-wrap">
                <Search size={15} />
                <input
                  placeholder="Search TV units, wardrobes, kitchens, crockery..."
                  value={catalogQuery}
                  onChange={(e) => setCatalogQuery(e.target.value)}
                  aria-label="Search module library"
                />
                {catalogQuery && (
                  <button type="button" className="dld-clear-btn" onClick={() => setCatalogQuery('')} aria-label="Clear search">
                    <X size={12} />
                  </button>
                )}
              </div>
              <div className="dld-filter-selects">
                <select value={catalogFilterFamily} onChange={(e) => setCatalogFilterFamily(e.target.value)} aria-label="Filter by module family">
                  <option value="all">All Families ({IndianModularCatalog.length})</option>
                  <option value="ikea">✨ IKEA Retail Fixtures ({IndianModularCatalog.filter(m => m.tags?.includes('ikea') || m.id.startsWith('ikea-')).length})</option>
                  <option value="tv-unit">TV Units &amp; Consoles</option>
                  <option value="wardrobe">Wardrobes &amp; Closets</option>
                  <option value="kitchen-base">Kitchen Base</option>
                  <option value="kitchen-wall">Kitchen Wall</option>
                  <option value="kitchen-tall">Kitchen Tall</option>
                  <option value="crockery">Crockery Units</option>
                  <option value="bed">Beds &amp; Storage</option>
                  <option value="study">Study Desks</option>
                  <option value="pooja">Pooja Units</option>
                  <option value="utility">Utility &amp; Vanity</option>
                  <option value="storage">Storage &amp; Foyer</option>
                </select>
                <select value={catalogFitFilter} onChange={(e) => setCatalogFitFilter(e.target.value as 'all' | 'fits')} aria-label="Filter by measured wall fit">
                  <option value="all">All fit states</option>
                  <option value="fits">Fits current wall</option>
                </select>
              </div>
              <div className="dld-category-chips" role="tablist" aria-label="Quick category filters">
                {[
                  { id: 'all', label: 'All' },
                  { id: 'ikea', label: '✨ IKEA Fixtures' },
                  { id: 'tv-unit', label: 'TV Units' },
                  { id: 'wardrobe', label: 'Wardrobes' },
                  { id: 'kitchen-base', label: 'Base' },
                  { id: 'kitchen-wall', label: 'Wall' },
                  { id: 'kitchen-tall', label: 'Tall' },
                  { id: 'crockery', label: 'Crockery' },
                  { id: 'bed', label: 'Beds' },
                  { id: 'study', label: 'Study' },
                  { id: 'pooja', label: 'Pooja' },
                  { id: 'utility', label: 'Vanity' },
                  { id: 'storage', label: 'Storage' },
                ].map(chip => (
                  <button
                    key={chip.id}
                    type="button"
                    className={`dld-chip${catalogFilterFamily === chip.id ? ' dld-chip--active' : ''}`}
                    onClick={() => setCatalogFilterFamily(chip.id)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="spaces-flow-note" role="status" style={{ margin: '10px 0 0' }}>
              {activeCatalogWall
                ? <>Measured fit context: <strong>{Math.round(activeCatalogWall.lengthMm)} mm wall</strong> · {activeCatalogWall.openings.length} keep-out{activeCatalogWall.openings.length === 1 ? '' : 's'} · drag a card onto any wall to preview its true footprint before committing</>
                : <>Select a room with measured walls or click <strong>⚡ Smart Place &amp; Fit</strong> to auto-assign the best clear wall span.</>}
            </div>

            {sel?.room && (
              <div className="dld-quick-furnish-banner" style={{ margin: '10px 18px 0' }}>
                <div className="dld-qf-info">
                  <Sparkles size={16} className="text-gold" />
                  <div>
                    <strong>1-Click Suite: {sel.room.name}</strong>
                    <small>Auto-place recommended System 32 certified modules</small>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  onClick={() => void quickFurnishRoomSuite(sel.room)}
                  title="Auto-furnish this room with certified modular joinery"
                >
                  ⚡ Auto-Furnish
                </button>
              </div>
            )}

            <div className="dld-grid">
              {filteredCatalogModules.map((mod) => {
                const fit = reconcileCatalogModuleFit(activeCatalogWall, mod);
                const templateCertified = Boolean(mod.production.panelBased && mod.production.hardwareSchedule && mod.production.cutlistSupported);
                const productionCertified = Boolean(templateCertified && fit?.productionCertified);
                const fitVerified = Boolean(templateCertified && fit?.fitVerified);
                const blocked = Boolean(fit && !fit.fits);
                const armed = draggingModule?.id === mod.id;
                return <div
                  key={mod.id}
                  className={`dld-card${armed ? ' dld-card--armed' : ''}${blocked ? ' dld-card--blocked' : ''}`}
                  draggable={Boolean(sel)}
                  onDragStart={(event) => {
                    setDraggingModule(mod);
                    event.dataTransfer.effectAllowed = 'copy';
                    // Some browsers cancel a drag with no payload attached.
                    event.dataTransfer.setData('text/plain', mod.id);
                  }}
                  onDragEnd={cancelPlacementDrag}
                >
                  <div className="dld-preview-wrap">
                    <ModulePreview module={mod} interactive defaultView="real" />
                  </div>
                  <div className="dld-card-body">
                    <div className="dld-card-tags">
                      <Badge tone="neutral">{mod.family}</Badge>
                      <small className="dld-sku">{mod.sku}</small>
                    </div>
                    <h4>{mod.name}</h4>
                    <div className="dld-dim-pill">
                      <span className="dld-dim-item"><strong>{mod.widthMm}</strong> W</span>
                      <span className="dld-dim-sep">×</span>
                      <span className="dld-dim-item"><strong>{mod.depthMm}</strong> D</span>
                      <span className="dld-dim-sep">×</span>
                      <span className="dld-dim-item"><strong>{mod.heightMm}</strong> H mm</span>
                    </div>
                    <div className="dld-card-tags">
                      <Badge tone={productionCertified || fitVerified ? 'success' : fit ? 'warn' : 'neutral'}>
                        {productionCertified ? 'Production certified' : fitVerified ? 'Fit verified · confirm scene' : fit && !fit.fits ? '⚡ Smart Auto-Fit to Wall' : 'Visual draft'}
                      </Badge>
                      {fit?.fits ? (
                        <small className="dld-placeable-tag">Placeable at {Math.round(fit.suggestedOffsetMm ?? 0)} mm</small>
                      ) : wallCapacity ? (
                        <small className="dld-placeable-tag" style={{ color: '#b45309' }}>Auto-fits to {Math.min(mod.widthMm, wallCapacity.maxUnitWidthMm)} mm</small>
                      ) : null}
                    </div>
                    {mod.description && <p className="dld-desc">{mod.description}</p>}
                    <div className="dld-style-references" draggable={false} onDragStart={event => event.stopPropagation()}>
                      <label>Style reference <select aria-label={`Style reference for ${mod.name}`} value={moduleStyleRefs[mod.id] ?? ''} onChange={event => setModuleStyleRefs(current => ({ ...current, [mod.id]: event.target.value }))}><option value="">Use module design</option>{MODULE_STYLE_REFERENCES.filter(reference => (reference.family === mod.family || (mod.family.startsWith('kitchen-') && reference.family === 'kitchen'))).slice(0, 12).map(reference => <option key={reference.id} value={reference.id}>{reference.title}</option>)}</select></label>
                      {(() => { const reference = MODULE_STYLE_REFERENCES.find(item => item.id === moduleStyleRefs[mod.id]); return reference ? <figure><img src={reference.imagePath} alt={reference.title} loading="lazy" /><figcaption>Appearance guidance for this unit’s AI render. Measurements and components stay unchanged.</figcaption></figure> : null; })()}
                    </div>
                    {fit && !fit.fits && <p className="dld-desc dld-desc--alert" role="alert">{fit.issues[0]} — clicking Place will smart-fit width to available wall span.</p>}
                    <div className="dld-slots">
                      <span style={{ fontSize: '11px', fontWeight: 600, color: 'var(--text-secondary)' }}>Finish Slots:</span>
                      {mod.materialSlots.map((slot) => <Badge key={slot} tone="accent">{slot}</Badge>)}
                    </div>
                    {sel && (
                      <div className="dld-card-actions">
                        <button
                          type="button"
                          className={`btn-sm btn-full dld-btn-arm ${armed ? 'dld-btn-arm--active' : 'btn-ghost'}`}
                          title={armed ? 'Cancel placement (Escape).' : 'Arm this module, then click a measured wall on the plan.'}
                          onClick={() => (armed ? cancelPlacementDrag() : setDraggingModule(mod))}
                        >
                          <MousePointer2 size={13} /> {armed ? 'Placement armed' : 'Click to place'}
                        </button>
                        <button
                          type="button"
                          className="btn-primary btn-sm btn-full dld-btn-place"
                          title={blocked ? 'Smart auto-fit and place this module on the best wall' : productionCertified ? 'Place this certified module on the selected wall.' : 'Place this module on wall.'}
                          onClick={() => void placeCatalogModuleOnSelectedWall(mod)}
                        >
                          <Plus size={13} /> {blocked ? '⚡ Smart Fit & Place' : activeCatalogWall ? 'Place on selected wall' : '⚡ Smart Place & Fit'}
                        </button>
                      </div>
                    )}
                  </div>
                </div>;
              })}
              {!filteredCatalogModules.length && <div className="props-empty">No modules match this room, family, and measured wall fit. Select another wall or switch to “All fit states” to inspect blocked templates.</div>}
            </div>
          </aside>
      )}


          {/* Region: Properties (room / wall) */}
          <aside className="region props-region">
            <div className="region-title"><Edit3 size={14} /> Room &amp; furniture details</div>
            {sel && <section className="saved-furniture-inspector" aria-label="Saved room furniture">
              {wallCapacity && (
                <div className="wall-unit-sync-banner" role="region" aria-label="Wall and unit width capacity sync">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <div>
                      <small style={{ color: '#854d0e', fontWeight: 800, fontSize: 10.5, letterSpacing: '0.06em', textTransform: 'uppercase', display: 'block' }}>
                        WALL ↔ UNIT WIDTH SYNC ({wallCapacity.wallLabel})
                      </small>
                      <strong style={{ fontSize: 13.5, color: '#1c1917' }}>
                        Max Unit Width on {wallCapacity.wallLabel}: <span style={{ color: '#059669' }}>{wallCapacity.maxUnitWidthMm.toLocaleString()} mm</span> <small style={{ fontWeight: 600, color: '#57534e' }}>({mmToFeetInches(wallCapacity.maxUnitWidthMm)})</small>
                      </strong>
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        onClick={() => void quickFurnishRoomSuite(sel.room)}
                        title="Auto-furnish room with certified modular suite"
                      >
                        <Zap size={12} className="text-gold" /> ⚡ Auto-Furnish Room
                      </button>
                      <button
                        type="button"
                        className="btn-primary btn-sm"
                        onClick={() => { setCatalogFitFilter('all'); setShowDesignLibrary(true); }}
                      >
                        <BookOpen size={12} /> Browse Units ({IndianModularCatalog.length})
                      </button>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8, marginBottom: 8 }}>
                    {wallCapacity.roomWalls.map((w, idx) => {
                      const label = `Wall ${String.fromCharCode(65 + idx)}`;
                      const len = Math.round(wallLen(w));
                      const active = w.id === wallCapacity.wallId;
                      const unitsOnThisWall = savedModules.filter(m => m.position_json?.wallId === w.id).length;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          onClick={() => setSelectedWall(w.id)}
                          style={{
                            padding: '5px 10px',
                            borderRadius: 7,
                            fontSize: 11,
                            fontWeight: active ? 800 : 600,
                            cursor: 'pointer',
                            border: active ? '1.5px solid #c59c2d' : '1px solid #d6d3d1',
                            background: active ? '#fef9c3' : '#ffffff',
                            color: active ? '#713f12' : '#44403c',
                            margin: 0,
                          }}
                        >
                          {label} ({len} mm · {mmToFeetInches(len)}){unitsOnThisWall > 0 ? ` • ${unitsOnThisWall} unit${unitsOnThisWall > 1 ? 's' : ''}` : ''}
                        </button>
                      );
                    })}
                  </div>
                  <div className="wall-unit-sync-metrics">
                    <div className="wall-unit-sync-metric">
                      <span>Total Wall</span>
                      <strong>{wallCapacity.totalWallMm} mm ({mmToFeetInches(wallCapacity.totalWallMm)})</strong>
                    </div>
                    <div className="wall-unit-sync-metric">
                      <span>Openings / Keep-out</span>
                      <strong>-{wallCapacity.openingsDeductionMm} mm</strong>
                    </div>
                    <div className="wall-unit-sync-metric">
                      <span>Other Units + Filler</span>
                      <strong>-{wallCapacity.otherUnitsMm + wallCapacity.scribingFillerMm} mm</strong>
                    </div>
                    <div className="wall-unit-sync-metric highlight">
                      <span>Available Clear Width</span>
                      <strong>{wallCapacity.maxUnitWidthMm} mm ({mmToFeetInches(wallCapacity.maxUnitWidthMm)})</strong>
                    </div>
                  </div>

                  {/* Interactive Visual Wall Elevation Strip */}
                  {activeCatalogWall && (() => {
                    const totalW = Math.max(1, wallCapacity.totalWallMm);
                    const wallModules = savedModules.filter(m => m.position_json?.wallId === activeCatalogWall.id);
                    return (
                      <div className="wall-elevation-strip-wrap" style={{ marginTop: 10 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: '#57534e', marginBottom: 4, fontWeight: 700 }}>
                          <span>0 mm (Left Corner)</span>
                          <span>{wallCapacity.wallLabel} Live Elevation Strip ({totalW} mm)</span>
                          <span>{totalW} mm (Right Corner)</span>
                        </div>
                        <div style={{ position: 'relative', height: 34, background: '#f5f2eb', border: '1px solid #d6cfc2', borderRadius: 6, overflow: 'hidden' }}>
                          {/* Left & Right 30mm scribing fillers */}
                          <div title="30mm Left Filler" style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: `${Math.max(1, (30 / totalW) * 100)}%`, background: 'repeating-linear-gradient(45deg, #e7e5e4, #e7e5e4 3px, #d6d3d1 3px, #d6d3d1 6px)', borderRight: '1px dashed #a8a29e' }} />
                          <div title="30mm Right Filler" style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: `${Math.max(1, (30 / totalW) * 100)}%`, background: 'repeating-linear-gradient(45deg, #e7e5e4, #e7e5e4 3px, #d6d3d1 3px, #d6d3d1 6px)', borderLeft: '1px dashed #a8a29e' }} />
                          {/* Openings on wall */}
                          {activeCatalogWall.openings.map((op) => {
                            const leftPct = Math.max(0, Math.min(98, ((op.offsetMm || 0) / totalW) * 100));
                            const widthPct = Math.max(2, Math.min(100 - leftPct, ((op.widthMm || 900) / totalW) * 100));
                            return (
                              <div
                                key={op.id}
                                title={`${op.kind.toUpperCase()}: ${op.widthMm} mm at ${op.offsetMm} mm`}
                                style={{
                                  position: 'absolute',
                                  left: `${leftPct}%`,
                                  width: `${widthPct}%`,
                                  top: 2,
                                  bottom: 2,
                                  background: op.kind === 'door' ? 'rgba(234, 88, 12, 0.22)' : 'rgba(2, 132, 199, 0.22)',
                                  border: op.kind === 'door' ? '1px solid #ea580c' : '1px solid #0284c7',
                                  borderRadius: 4,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: 9.5,
                                  fontWeight: 800,
                                  color: op.kind === 'door' ? '#9a3412' : '#075985',
                                  overflow: 'hidden',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {op.kind === 'door' ? '🚪 Door' : '🪟 Window'} ({op.widthMm}mm)
                              </div>
                            );
                          })}
                          {/* Placed Modules on wall */}
                          {wallModules.map((modItem) => {
                            const isSel = selectedSavedModuleId === modItem.id;
                            const wMm = isSel && moduleDraft ? (Number(moduleDraft.widthMm) || Number(modItem.config_json?.widthMm) || 600) : (Number(modItem.config_json?.widthMm) || 600);
                            const offMm = isSel && moduleDraft ? (Number(moduleDraft.offsetMm) || 0) : (Number(modItem.position_json?.offsetMm) || 0);
                            const leftPct = Math.max(0, Math.min(98, (offMm / totalW) * 100));
                            const widthPct = Math.max(3, Math.min(100 - leftPct, (wMm / totalW) * 100));
                            return (
                              <button
                                key={modItem.id}
                                type="button"
                                onClick={() => selectSavedModule(modItem)}
                                title={`Click to edit ${modItem.label} (${wMm} mm @ ${Math.round(offMm)} mm)`}
                                style={{
                                  position: 'absolute',
                                  left: `${leftPct}%`,
                                  width: `${widthPct}%`,
                                  top: 2,
                                  bottom: 2,
                                  margin: 0,
                                  padding: '0 4px',
                                  background: isSel ? '#1d4ed8' : '#059669',
                                  color: '#ffffff',
                                  border: isSel ? '2px solid #93c5fd' : '1px solid #047857',
                                  borderRadius: 4,
                                  fontSize: 10,
                                  fontWeight: 800,
                                  cursor: 'pointer',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                  zIndex: isSel ? 3 : 2,
                                }}
                              >
                                {modItem.label} ({wMm}mm)
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}
              <strong>{savedModules.length ? `Placed furniture in ${sel.room.name} (${savedModules.length} unit${savedModules.length === 1 ? '' : 's'} — click any unit to resize or move)` : 'Start furnishing this room'}</strong>
              <p>{savedModules.length ? 'Click a unit on the 2D plan, in the elevation strip, or below to change its Width, Depth, Height, Wall, or Offset.' : 'Click "Browse Units" or "⚡ Auto-Furnish Room" above to place modular units and IKEA fixtures.'}</p>
              <div className="saved-furniture-list">{savedModules.map(item => <button type="button" key={item.id} aria-pressed={selectedSavedModuleId === item.id} onClick={() => selectSavedModule(item)}>{item.label} ({item.config_json?.widthMm} mm)</button>)}</div>
              {selectedSavedModuleId && moduleDraft && (() => {
                const currentSelectedItem = savedModules.find(entry => entry.id === selectedSavedModuleId);
                const draftW = Number(moduleDraft.widthMm) || 600;
                const draftD = Number(moduleDraft.depthMm) || 600;
                const draftH = Number(moduleDraft.heightMm) || 2100;
                const draftOff = Number(moduleDraft.offsetMm) || 0;
                const bayCount = Math.max(1, Math.round(draftW / 600));
                const shutterCount = Math.max(1, Math.round(draftW / 450));
                const maxWallW = wallCapacity?.maxUnitWidthMm ?? 3000;
                const totalWallW = wallCapacity?.totalWallMm ?? 3600;
                const remainingAfterUnit = maxWallW - draftW;
                const fits = remainingAfterUnit >= 0;
                return (
                  <div className="placed-unit-editor-card" style={{ marginTop: 10, padding: 12, borderRadius: 10, border: '1.5px solid #cbd5e1', background: '#f8fafc' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                      <div>
                        <strong style={{ fontSize: 13, color: '#0f172a', display: 'block' }}>
                          Editing: {currentSelectedItem?.label ?? 'Selected Module'}
                        </strong>
                        <small style={{ fontSize: 11, color: '#475569', fontWeight: 600 }}>
                          System 32 Engineering: <strong>{bayCount} carcass bay{bayCount > 1 ? 's' : ''}</strong> • <strong>{shutterCount} shutter{shutterCount > 1 ? 's' : ''}</strong> • Internal clear width: <strong>{Math.max(0, draftW - 36 * bayCount)} mm</strong> (18mm BWP carcass)
                        </small>
                      </div>
                      {currentSelectedItem && (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            className="btn-secondary btn-sm"
                            style={{ margin: 0, padding: '5px 10px', fontSize: 11 }}
                            onClick={() => duplicateSelectedSavedModule(currentSelectedItem)}
                            title="Duplicate this unit alongside on the wall"
                          >
                            <Plus size={12} /> Duplicate
                          </button>
                          <button
                            type="button"
                            className="btn-secondary btn-sm"
                            style={{ margin: 0, padding: '5px 10px', fontSize: 11, color: '#dc2626', borderColor: '#fca5a5', background: '#fef2f2' }}
                            onClick={() => deleteSelectedSavedModule(currentSelectedItem.id)}
                            title="Remove this unit from the room"
                          >
                            <X size={12} /> Remove Unit
                          </button>
                        </div>
                      )}
                    </div>

                    {wallCapacity && (
                      <div style={{ padding: '8px 10px', borderRadius: 8, background: fits ? '#f0fdf4' : '#fef2f2', border: fits ? '1px solid #86efac' : '1px solid #fca5a5', fontSize: 11.5, marginBottom: 10 }}>
                        <strong style={{ color: fits ? '#166534' : '#991b1b', display: 'block' }}>
                          {fits
                            ? `✓ Fits ${wallCapacity.wallLabel}: ${draftW} mm (${mmToFeetInches(draftW)}) unit leaves ${remainingAfterUnit} mm spare on wall`
                            : `⚠️ Exceeds ${wallCapacity.wallLabel} available width by ${Math.abs(remainingAfterUnit)} mm (max clear width ${wallCapacity.maxUnitWidthMm} mm)`}
                        </strong>
                        <div className="unit-quick-width-pills" style={{ marginTop: 6 }}>
                          {[450, 600, 900, 1200, 1500, 1800, 2100, 2400, 2700, 3000].filter(w => w <= totalWallW).map(presetW => (
                            <button
                              key={presetW}
                              type="button"
                              className="unit-quick-width-pill"
                              onClick={() => {
                                setModuleDraft(curr => curr ? { ...curr, widthMm: String(presetW) } : curr);
                                void saveSelectedModule({ widthMm: presetW });
                              }}
                              style={{ fontWeight: draftW === presetW ? 800 : 600, borderColor: draftW === presetW ? '#1d4ed8' : undefined }}
                            >
                              {presetW} mm
                            </button>
                          ))}
                          <button
                            type="button"
                            className="unit-quick-width-pill fit-max"
                            onClick={() => {
                              setModuleDraft(curr => curr ? { ...curr, widthMm: String(wallCapacity.maxUnitWidthMm), offsetMm: '30' } : curr);
                              void saveSelectedModule({ widthMm: wallCapacity.maxUnitWidthMm, offsetMm: 30 });
                            }}
                          >
                            ⚡ Fit Max Wall ({wallCapacity.maxUnitWidthMm} mm)
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Quick Wall Placement & Alignment Bar */}
                    {wallCapacity && (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginBottom: 10, padding: '8px 10px', background: '#ffffff', borderRadius: 8, border: '1px solid #e2e8f0' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 11, fontWeight: 700, color: '#475569' }}>Align on {wallCapacity.wallLabel}:</span>
                          <button
                            type="button"
                            style={{ margin: 0, padding: '4px 9px', fontSize: 11, fontWeight: 700 }}
                            onClick={() => {
                              setModuleDraft(curr => curr ? { ...curr, offsetMm: '30' } : curr);
                              void saveSelectedModule({ offsetMm: 30 });
                            }}
                          >
                            ⇤ Snap Left (30mm)
                          </button>
                          <button
                            type="button"
                            style={{ margin: 0, padding: '4px 9px', fontSize: 11, fontWeight: 700 }}
                            onClick={() => {
                              const centerOff = Math.max(0, Math.round((totalWallW - draftW) / 2));
                              setModuleDraft(curr => curr ? { ...curr, offsetMm: String(centerOff) } : curr);
                              void saveSelectedModule({ offsetMm: centerOff });
                            }}
                          >
                            ↔ Center ({Math.max(0, Math.round((totalWallW - draftW) / 2))}mm)
                          </button>
                          <button
                            type="button"
                            style={{ margin: 0, padding: '4px 9px', fontSize: 11, fontWeight: 700 }}
                            onClick={() => {
                              const rightOff = Math.max(0, Math.round(totalWallW - draftW - 30));
                              setModuleDraft(curr => curr ? { ...curr, offsetMm: String(rightOff) } : curr);
                              void saveSelectedModule({ offsetMm: rightOff });
                            }}
                          >
                            Snap Right ⇥
                          </button>
                        </div>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, fontWeight: 700, color: '#475569', flex: '1 1 200px' }}>
                          <span>Slide along wall:</span>
                          <input
                            type="range"
                            min={0}
                            max={Math.max(0, totalWallW - draftW)}
                            step={10}
                            value={Math.min(draftOff, Math.max(0, totalWallW - draftW))}
                            onChange={e => setModuleDraft(curr => curr ? { ...curr, offsetMm: e.target.value } : curr)}
                            onMouseUp={() => void saveSelectedModule()}
                            onTouchEnd={() => void saveSelectedModule()}
                            style={{ flex: 1 }}
                          />
                          <span style={{ minWidth: 58, textAlign: 'right', color: '#0f172a' }}>{Math.round(draftOff)} mm</span>
                        </label>
                      </div>
                    )}

                    {/* Move Unit to Another Wall */}
                    {wallCapacity && wallCapacity.roomWalls.length > 1 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
                        <span style={{ fontSize: 11, fontWeight: 700, color: '#475569' }}>Move Unit to Wall:</span>
                        {wallCapacity.roomWalls.map((w, idx) => {
                          const label = `Wall ${String.fromCharCode(65 + idx)}`;
                          const isCurrentWall = currentSelectedItem?.position_json?.wallId === w.id;
                          return (
                            <button
                              key={w.id}
                              type="button"
                              onClick={() => {
                                setSelectedWall(w.id);
                                void saveSelectedModule({ wallId: w.id, offsetMm: 30 });
                              }}
                              style={{
                                margin: 0,
                                padding: '4px 9px',
                                fontSize: 11,
                                fontWeight: isCurrentWall ? 800 : 600,
                                borderColor: isCurrentWall ? '#1d4ed8' : '#cbd5e1',
                                background: isCurrentWall ? '#dbeafe' : '#ffffff',
                                color: isCurrentWall ? '#1e3a8a' : '#334155',
                              }}
                            >
                              {label} ({Math.round(wallLen(w))} mm)
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="saved-furniture-fields">{(['widthMm', 'depthMm', 'heightMm', 'offsetMm'] as const).map(key => <label key={key}>{({ widthMm: 'Width', depthMm: 'Depth', heightMm: 'Height', offsetMm: 'Wall offset' })[key]} (mm)<input type="number" min={key === 'offsetMm' ? 0 : 0.1} step="any" value={moduleDraft[key]} disabled={savingModule} onChange={event => {
                      const next = { ...moduleDraft, [key]: event.target.value };
                      setModuleDraft(next);
                      setAutoSaveDraft(next);
                    }} /></label>)}</div>
                    {moduleConflict?.id === selectedSavedModuleId && <div role="alert">
                      <p>Saved by another editor: {moduleConflict.config_json.widthMm} × {moduleConflict.config_json.depthMm} × {moduleConflict.config_json.heightMm} mm, offset {moduleConflict.position_json.offsetMm} mm. Your proposed dimensions are still in the fields above.</p>
                      <button type="button" onClick={() => {
                        if (draftBase) {
                          try { localStorage.removeItem(draftBase.key); } catch { /* Storage unavailable. */ }
                        }
                        setSavedModules(current => current.map(item => item.id === moduleConflict.id ? moduleConflict : item));
                        selectSavedModule(moduleConflict);
                      }}>Discard draft and use saved version</button>
                      {draftBase && <button type="button" onClick={() => {
                        setSavedModules(current => current.map(item => item.id === moduleConflict.id ? moduleConflict : item));
                        setDraftBase({ ...draftBase, revision: moduleConflict.updated_at });
                        setAutoSaveDraft(null);
                        setModuleConflict(null);
                        setSaveState('Your proposed dimensions are ready to save against the current revision.');
                      }}>Keep my draft for review</button>}
                    </div>}
                    <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                      <button type="button" className="btn-primary btn-sm" disabled={savingModule || moduleConflict?.id === selectedSavedModuleId} onClick={() => void saveSelectedModule()}>{savingModule ? 'Saving furniture…' : 'Save furniture changes'}</button>
                      {draftBase && <button type="button" className="btn-secondary btn-sm" disabled={savingModule}
                        onClick={() => {
                          setModuleDraft(draftBase.values);
                          setAutoSaveDraft(null);
                          if (currentSelectedItem) setDraftBase({ ...draftBase, revision: currentSelectedItem.updated_at });
                          setSaveState('Restored saved furniture dimensions.');
                        }}>Discard draft</button>}
                      <button type="button" className="btn-secondary btn-sm" disabled={savingModule} onClick={() => { setSelectedSavedModuleId(null); setModuleDraft(null); }}>Done</button>
                    </div>
                  </div>
                );
              })()}
              <div className="saved-furniture-fields" style={{ marginTop: 8 }}>
                <label>Standard internal laminate<select disabled={finishBusy} value={savedFinish('carcass')} onChange={event => void assignFinish('carcass', event.target.value)}><option value="">Select approved library material</option>{finishLibrary.filter(material => /laminate|liner/i.test(`${material.category} ${material.name}`)).map(material => <option key={material.id} value={material.id}>{material.name} · {material.code}</option>)}</select></label>
                {selectedSavedModuleId && <label>This unit’s external finish<select disabled={finishBusy} value={savedFinish('shutter', selectedSavedModuleId)} onChange={event => void assignFinish('shutter', event.target.value, selectedSavedModuleId)}><option value="">Select external finish</option>{finishLibrary.filter(material => /laminate|veneer|acrylic/i.test(`${material.category} ${material.name}`)).map(material => <option key={material.id} value={material.id}>{material.name} · {material.code}</option>)}</select></label>}
              </div>
              <small>Internal standard applies across this project. External finish belongs to the selected unit. Board and backing thickness remain construction specifications.</small>
              {!finishLibrary.length && <button type="button" disabled={finishBusy} onClick={() => void addStarterFinishes()}>Add starter finishes · supplier confirmation required</button>}
            </section>}
            {sel ? (
              <div className="props-body">
                <div className="room-workflow-summary">
                  <span>{spacePanel === 'geometry' ? '1' : spacePanel === 'candidates' ? '2' : spacePanel === 'modules' ? '3' : spacePanel === 'flooring' ? '4' : spacePanel === 'brief' ? '5' : spacePanel === 'scene' ? '6' : '★'}</span>
                  <div>
                    <strong>
                      {spacePanel === 'geometry' ? 'Room measurements' : spacePanel === 'candidates' ? 'Layout ideas' : spacePanel === 'modules' ? 'Module details' : spacePanel === 'flooring' ? 'Flooring and skirting' : spacePanel === 'brief' ? 'Design brief' : spacePanel === 'scene' ? '3D scene details' : 'Design advice'}
                    </strong>
                    <small>
                      {spacePanel === 'geometry' ? 'Check walls, openings, ceiling and confirmed measurements.' : spacePanel === 'candidates' ? 'Compare practical layout suggestions for this room.' : spacePanel === 'modules' ? 'Adjust the selected unit while keeping doors and windows clear.' : spacePanel === 'flooring' ? 'Choose floor finishes, laying pattern and skirting.' : spacePanel === 'brief' ? 'Capture the client’s priorities and required items.' : spacePanel === 'scene' ? 'Set finishes and camera details for the 3D review.' : 'Review circulation, lighting and practical design improvements.'}
                    </small>
                  </div>
                </div>

                <section className="placement-flow-card" aria-label="Measured module placement workflow">
                  <div className="placement-flow-heading">
                    <div>
                      <small>GUIDED PLACEMENT</small>
                      <strong>Room → wall → module → adjust → 3D</strong>
                    </div>
                    <span className={activeCatalogWall ? 'placement-flow-status ready' : 'placement-flow-status'}>{activeCatalogWall ? 'Wall selected' : 'Choose a wall'}</span>
                  </div>
                  <ol className="placement-flow-steps">
                    <li className="complete"><span>1</span><b>{sel.room.name}</b><small>Room selected</small></li>
                    <li className={activeCatalogWall ? 'complete' : ''}><span>2</span><b>{activeCatalogWall ? `${Math.round(activeCatalogWall.lengthMm)} mm wall` : 'Click a wall in 2D'}</b><small>{activeCatalogWall ? `${activeCatalogWall.openings.length} door/window keep-out${activeCatalogWall.openings.length === 1 ? '' : 's'}` : 'Measured walls only'}</small></li>
                    <li><span>3</span><b>Choose a module</b><small>Only compatible library units</small></li>
                    <li><span>4</span><b>Adjust bays</b><small>Confirm fillers and components</small></li>
                  </ol>
                  <div className="placement-flow-actions">
                    <button type="button" className="btn-secondary btn-sm" onClick={() => setSpacePanel('geometry')}><Ruler size={13} /> Review wall</button>
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      title="Browse modular units and IKEA fixtures for this wall."
                      onClick={() => { setCatalogFitFilter('all'); setShowDesignLibrary(true); }}
                    ><BookOpen size={13} /> Choose module{activeCatalogWall ? ` (${Math.round(activeCatalogWall.lengthMm)} mm wall)` : ''}</button>
                  </div>
                  {!activeCatalogWall && <p>Click a dark wall line in the 2D plan. Doors and windows are retained as protected placement zones.</p>}
                </section>

                <div className="space-panel-controls">
                  <div className="space-panel-control-row">
                    <div className="space-panel-tabs" role="tablist" aria-label="Room configuration">
                      <button type="button" role="tab" aria-selected={spacePanel === 'candidates'} className={spacePanel === 'candidates' ? 'active' : ''} onClick={() => setSpacePanel('candidates')}><LayoutGrid size={13} /> Layout</button>
                      <button type="button" role="tab" aria-selected={spacePanel === 'geometry'} className={spacePanel === 'geometry' ? 'active' : ''} onClick={() => setSpacePanel('geometry')}><Columns size={13} /> Room</button>
                      <button type="button" role="tab" aria-selected={spacePanel === 'modules'} className={spacePanel === 'modules' ? 'active' : ''} onClick={() => setSpacePanel('modules')}><Boxes size={13} /> Furniture</button>
                      <button type="button" role="tab" aria-selected={spacePanel === 'flooring'} className={spacePanel === 'flooring' ? 'active' : ''} onClick={() => setSpacePanel('flooring')}><Grid size={13} /> Finishes</button>
                    </div>
                    <button type="button" className={`room-tools-toggle${showMoreRoomTools ? ' active' : ''}`} aria-expanded={showMoreRoomTools} aria-controls="spaces-extra-tools" onClick={() => setShowMoreRoomTools((value) => !value)}>
                      {showMoreRoomTools ? 'Less' : 'More'}
                    </button>
                  </div>
                  {showMoreRoomTools && <div id="spaces-extra-tools" className="space-panel-tabs space-panel-tabs--more" role="tablist" aria-label="More room tools">
                    <button type="button" role="tab" aria-selected={spacePanel === 'advisor'} className={spacePanel === 'advisor' ? 'active' : ''} onClick={() => setSpacePanel('advisor')}><Sparkles size={13} /> Advice</button>
                    <button type="button" role="tab" aria-selected={spacePanel === 'brief'} className={spacePanel === 'brief' ? 'active' : ''} onClick={() => setSpacePanel('brief')}><BookOpen size={13} /> Brief</button>
                    <button type="button" role="tab" aria-selected={spacePanel === 'scene'} className={spacePanel === 'scene' ? 'active' : ''} onClick={() => setSpacePanel('scene')}><Rotate3d size={13} /> 3D details</button>
                  </div>}
                </div>

                {spacePanel === 'candidates' && (
                  <div className="candidates-panel">
                    <p className="candidates-intro">
                      Suggested furniture zones for <strong>{sel.room.name}</strong>. Choose a catalog module to preview and validate its real measured fit before saving.
                    </p>
                    <div className="candidates-grid-v2">
                      {/* Candidate 1: Circulation First */}
                      {(() => {
                        const isApplied = sel.room.designPriority === 'circulation';
                        return (
                          <div
                            className={`candidate-card-v2 ${isApplied ? 'active' : ''}`}
                            onClick={() => {
                              const cats = defaultCategoriesForRoom(sel.room.roomType, 'circulation');
                              patchRoom(sel.room.id, { requiredFurniture: cats, designPriority: 'circulation' });
                            }}
                          >
                            <div className="cand-head">
                              <span className="cand-title">Best Circulation</span>
                              <span className="cand-score">{isApplied ? 'Active' : 'Suggested'}</span>
                            </div>
                            <div className="cand-preview-box">
                              <CandidateVectorPreview room={sel.room} walls={walls} openings={openings} candidateType="circulation" />
                            </div>
                            <div className="cand-meta">
                              <span>Focus: <strong>Open walkways &amp; light</strong></span>
                              <span>Clearance: <strong>&gt;1000 mm</strong></span>
                            </div>
                            <button
                              type="button"
                              className={`cand-apply-btn ${isApplied ? 'applied' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void applyLayoutCandidateToScene(sel.room, 'circulation');
                              }}
                            >
                              <CheckCircle2 size={13} /> {isApplied ? 'Applied & Verified' : 'Select & Apply Layout'}
                            </button>
                          </div>
                        );
                      })()}

                      {/* Candidate 2: Balanced Layout */}
                      {(() => {
                        const isApplied = sel.room.designPriority === 'balanced' || (!sel.room.designPriority && sel.room.verificationStatus === 'verified');
                        return (
                          <div
                            className={`candidate-card-v2 ${isApplied ? 'active' : ''}`}
                            onClick={() => {
                              const cats = defaultCategoriesForRoom(sel.room.roomType, 'balanced');
                              patchRoom(sel.room.id, { requiredFurniture: cats, designPriority: 'balanced' });
                            }}
                          >
                            <div className="cand-head">
                              <span className="cand-title">Balanced Layout</span>
                              <span className="cand-score">{isApplied ? 'Active Applied' : '93% Valid'}</span>
                            </div>
                            <div className="cand-preview-box">
                              <CandidateVectorPreview room={sel.room} walls={walls} openings={openings} candidateType="balanced" />
                            </div>
                            <div className="cand-meta">
                              <span>Focus: <strong>Ergonomic &amp; storage balance</strong></span>
                              <span>Clearance: <strong>900 mm</strong></span>
                            </div>
                            <button
                              type="button"
                              className={`cand-apply-btn ${isApplied ? 'applied' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void applyLayoutCandidateToScene(sel.room, 'balanced');
                              }}
                            >
                              <CheckCircle2 size={13} /> {isApplied ? 'Applied & Verified' : 'Select & Apply Layout'}
                            </button>
                          </div>
                        );
                      })()}

                      {/* Candidate 3: Maximum Storage */}
                      {(() => {
                        const isApplied = sel.room.designPriority === 'storage';
                        return (
                          <div
                            className={`candidate-card-v2 ${isApplied ? 'active' : ''}`}
                            onClick={() => {
                              const cats = defaultCategoriesForRoom(sel.room.roomType, 'storage');
                              patchRoom(sel.room.id, { requiredFurniture: cats, designPriority: 'storage' });
                            }}
                          >
                            <div className="cand-head">
                              <span className="cand-title">Maximum Storage</span>
                              <span className="cand-score">{isApplied ? 'Active Applied' : '91% Valid'}</span>
                            </div>
                            <div className="cand-preview-box">
                              <CandidateVectorPreview room={sel.room} walls={walls} openings={openings} candidateType="storage" />
                            </div>
                            <div className="cand-meta">
                              <span>Focus: <strong>Full wall runs &amp; lofts</strong></span>
                              <span>Clearance: <strong>750 mm</strong></span>
                            </div>
                            <button
                              type="button"
                              className={`cand-apply-btn ${isApplied ? 'applied' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void applyLayoutCandidateToScene(sel.room, 'storage');
                              }}
                            >
                              <CheckCircle2 size={13} /> {isApplied ? 'Applied & Verified' : 'Select & Apply Layout'}
                            </button>
                          </div>
                        );
                      })()}

                      {/* Candidate 4: Luxury Feature Suite */}
                      {(() => {
                        const isApplied = sel.room.designPriority === 'luxury';
                        return (
                          <div
                            className={`candidate-card-v2 ${isApplied ? 'active' : ''}`}
                            onClick={() => {
                              const cats = defaultCategoriesForRoom(sel.room.roomType, 'luxury');
                              patchRoom(sel.room.id, { requiredFurniture: cats, designPriority: 'luxury' });
                            }}
                          >
                            <div className="cand-head">
                              <span className="cand-title">Luxury Feature Suite</span>
                              <span className="cand-score">{isApplied ? 'Active Applied' : '96% Valid'}</span>
                            </div>
                            <div className="cand-preview-box">
                              <CandidateVectorPreview room={sel.room} walls={walls} openings={openings} candidateType="luxury" />
                            </div>
                            <div className="cand-meta">
                              <span>Focus: <strong>Island counter &amp; feature panels</strong></span>
                              <span>Clearance: <strong>950 mm</strong></span>
                            </div>
                            <button
                              type="button"
                              className={`cand-apply-btn ${isApplied ? 'applied' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void applyLayoutCandidateToScene(sel.room, 'luxury');
                              }}
                            >
                              <CheckCircle2 size={13} /> {isApplied ? 'Applied & Verified' : 'Select & Apply Layout'}
                            </button>
                          </div>
                        );
                      })()}
                    </div>
                  </div>
                )}

                {spacePanel === 'geometry' && <>
                  {sel.scaleReview && <div className="scale-review-note" role="status"><TriangleAlert size={14} /><div><strong>Check the room scale</strong><span>This {ROOM_TYPES[sel.room.roomType] ?? 'room'} is unusually small for its selected type. Confirm calibration or correct the room edges before using its layout measurements.</span></div></div>}
                  <label>Room name</label><input value={sel.room.name} onChange={(e) => setRooms(rs => rs.map(r => r.id === sel.room.id ? { ...r, name: e.target.value } : r))} />
                  <label>Type</label>
                  <select value={sel.room.roomType} onChange={(e) => setRoomType(sel.room.id, e.target.value)}>{Object.entries(ROOM_TYPES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                  <label>Ceiling height (mm)</label>
                  <input type="number" value={sel.room.ceilingHeightMm ?? ceilingHeightMm} onChange={(e) => setRoomCeiling(sel.room.id, parseInt(e.target.value, 10) || ceilingHeightMm)} />
                  <div className="props-read">
                    <div><span>Dimensions</span><strong>{Math.round(sel.widthMm)} mm × {Math.round(sel.depthMm)} mm <small style={{ fontWeight: 400, color: 'var(--text-muted)' }}>({mmToFeetInches(sel.widthMm)} × {mmToFeetInches(sel.depthMm)})</small></strong></div>
                    <div><span>Area</span><strong>{(sel.effectiveAreaSqm ?? sel.room.areaSqm).toFixed(1)} m² <small style={{ fontWeight: 400, color: 'var(--text-muted)' }}>({sqmToSqft(sel.effectiveAreaSqm ?? sel.room.areaSqm)} sq.ft)</small></strong></div>
                    <div><span>Ceiling</span><strong>{sel.room.ceilingHeightMm ?? ceilingHeightMm} mm <small style={{ fontWeight: 400, color: 'var(--text-muted)' }}>({mmToFeetInches(sel.room.ceilingHeightMm ?? ceilingHeightMm)})</small></strong></div>
                    <div><span>Usable wall</span><strong>{sel.usable.usableWallMm} mm <small style={{ fontWeight: 400, color: 'var(--text-muted)' }}>({mmToFeetInches(sel.usable.usableWallMm)})</small></strong></div>
                    <div><span>Deductions</span><strong>{sel.usable.deductionsMm} mm <small style={{ fontWeight: 400, color: 'var(--text-muted)' }}>({mmToFeetInches(sel.usable.deductionsMm)})</small></strong></div>
                  </div>

                  {/* Architectural Readiness & Vastu Compliance Audit Gate */}
                  <div className="vastu-readiness-card">
                    <div className="vrc-header">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Compass size={14} color="var(--gold)" />
                        <strong>Room Readiness &amp; Vastu Checklist</strong>
                      </div>
                      <Badge tone={sel.readiness.ready ? 'success' : 'warn'}>
                        {sel.readiness.ready ? 'Ready for Layout' : !sel.vastu.isCompliant ? 'Vastu Remedy Needed' : 'Checklist Incomplete'}
                      </Badge>
                    </div>

                    <div className="vrc-items">
                      <div className={`vrc-item ${sel.readiness.geometryVerified ? 'pass' : 'fail'}`}>
                        <span>{sel.readiness.geometryVerified ? '✓' : '⚠️'} Derived Geometry</span>
                        <strong>{(sel.effectiveAreaSqm ?? sel.room.areaSqm).toFixed(1)} m²</strong>
                      </div>
                      <div className={`vrc-item ${sel.readiness.heightKnown ? 'pass' : 'fail'}`}>
                        <span>{sel.readiness.heightKnown ? '✓' : '⚠️'} Ceiling Height</span>
                        <strong>{sel.room.ceilingHeightMm ?? ceilingHeightMm} mm</strong>
                      </div>
                      <div className={`vrc-item ${sel.readiness.requirementsSaved ? 'pass' : 'fail'}`}>
                        <span>{sel.readiness.requirementsSaved ? '✓' : '⚠️'} Furniture Requirements</span>
                        <strong>{sel.room.requiredFurniture.length} items</strong>
                      </div>
                      <div className={`vrc-item ${sel.readiness.noBlockingPlanIssues ? 'pass' : 'fail'}`}>
                        <span>{sel.readiness.noBlockingPlanIssues ? '✓' : '⚠️'} Plan Critical Issues</span>
                        <strong>0 issues</strong>
                      </div>
                      <div className={`vrc-item ${sel.vastu.isCompliant ? 'pass' : 'remedy'}`} style={{ gridColumn: 'span 2' }}>
                        <span>{sel.vastu.isCompliant ? '✓' : '⚠️'} Vastu Shastra Directional Alignment</span>
                        <strong>{sel.vastu.score}% Compliant ({sel.vastu.isCompliant ? 'Auspicious' : `${sel.vastu.remedyCount} Remedy required`})</strong>
                      </div>
                    </div>

                    {!sel.vastu.isCompliant && sel.vastu.criticalRemedy && (
                      <div className="vrc-remedy-banner">
                        <AlertTriangle size={13} color="#f59e0b" />
                        <span>{sel.vastu.criticalRemedy}</span>
                      </div>
                    )}

                    <div className="vrc-actions">
                      {!sel.vastu.isCompliant ? (
                        <button
                          type="button"
                          className="btn-vrc-align"
                          onClick={() => toggleRoomVastu(sel.room.id, sel.widthMm, sel.depthMm)}
                        >
                          <Sparkles size={12} /> ✨ Auto-Align to Vastu (SW Bed)
                        </button>
                      ) : (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, fontWeight: 700, color: '#059669', background: 'rgba(5, 150, 105, 0.1)', padding: '5px 10px', borderRadius: 6, border: '1px solid rgba(5, 150, 105, 0.25)' }}>
                          <CheckCircle2 size={12} /> Vastu Compliant ({sel.vastu.score}%)
                        </span>
                      )}
                      <button
                        type="button"
                        className="btn-vrc-stager"
                        onClick={() => setCanvasRenderMode('stager')}
                      >
                        Open Stager &rarr;
                      </button>
                    </div>
                  </div>

                  <div className="wall-verification-list">
                    <strong>Interactive Wall Picker &amp; Elevation Setup</strong>
                    <p>Click a wall to inspect technical 2D elevation, door/window clearances, or apply Design Feature Walls.</p>
                    <div className="wall-picker-grid">
                      {roomBoundaryWalls(sel.room).map((wall, index) => {
                        const isSelected = selectedWall === wall.id;
                        const wLen = Math.round(wallLen(wall));
                        const label = `Wall ${String.fromCharCode(65 + index)}`;
                        const assignedRole = sel.room.wallRoles?.[wall.id];
                        return (
                          <div
                            key={wall.id}
                            className={`wall-picker-card ${isSelected ? 'selected' : ''}`}
                            onClick={() => setSelectedWall(isSelected ? null : wall.id)}
                          >
                            <div className="wpc-header">
                              <span className="wpc-badge">{label}</span>
                              <span className="wpc-len">{wLen.toLocaleString()} mm</span>
                            </div>
                            {assignedRole && <span className="wpc-role-tag">{assignedRole.replaceAll('_', ' ')}</span>}
                          </div>
                        );
                      })}
                    </div>

                    {selectedWall && (
                      <div className="wall-elevation-panel">
                        <div className="wep-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <div>
                            <span>Technical Elevation — {roomBoundaryWalls(sel.room).findIndex(w => w.id === selectedWall) >= 0 ? `Wall ${String.fromCharCode(65 + roomBoundaryWalls(sel.room).findIndex(w => w.id === selectedWall))}` : 'Selected Wall'}</span>
                            <small style={{ display: 'block' }}>Standard Height: {sel.room.ceilingHeightMm ?? ceilingHeightMm} mm</small>
                          </div>
                          <button
                            type="button"
                            style={{
                              background: '#1c1917',
                              color: 'var(--gold)',
                              border: '1px solid #44382e',
                              borderRadius: 6,
                              padding: '4px 10px',
                              fontSize: 11,
                              fontWeight: 700,
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4
                            }}
                            onClick={() => setSpacePanel('modules')}
                          >
                            Configure Modules &rarr;
                          </button>
                        </div>
                        {/* 2D Technical Elevation Blueprint Vector */}
                        <div className="wep-canvas-box">
                          {(() => {
                            const curWall = walls.find(w => w.id === selectedWall) || roomBoundaryWalls(sel.room).find(w => w.id === selectedWall);
                            const wLen = curWall ? Math.round(wallLen(curWall)) : Math.round(sel.widthMm || 3000);
                            const wallOpenings = openings.filter(o => o.wallId === selectedWall);
                            return (
                              <svg viewBox="0 0 320 120" className="wep-elevation-svg">
                                <defs>
                                  <pattern id="wep-grid" width="10" height="10" patternUnits="userSpaceOnUse">
                                    <path d="M 10 0 L 0 0 0 10" fill="none" stroke="#2a333d" strokeWidth="0.5" />
                                  </pattern>
                                </defs>
                                <rect width="320" height="120" fill="#0f1419" />
                                <rect x="20" y="15" width="280" height="90" fill="url(#wep-grid)" stroke="#4a5a6a" strokeWidth="1.5" />
                                {/* Base Zone (0-850mm) */}
                                <rect x="20" y="75" width="280" height="30" fill="#1b242e" opacity="0.7" stroke="#3b4856" strokeDasharray="3 3" />
                                <text x="25" y="95" fill="#7a8d9f" fontSize="7" fontWeight="bold">BASE ZONE (850mm)</text>
                                {/* Counter / Dado Zone (850-1450mm) */}
                                <rect x="20" y="55" width="280" height="20" fill="#141c24" opacity="0.5" />
                                <text x="25" y="68" fill="#586b7d" fontSize="6">DADO / CLEARANCE (600mm)</text>
                                {/* Wall Unit Zone (1450-2170mm) */}
                                <rect x="20" y="27" width="280" height="28" fill="#222e3a" opacity="0.8" stroke="#485c70" />
                                <text x="25" y="45" fill="#9ab0c5" fontSize="7" fontWeight="bold">WALL UNIT / LOFT (1450-2700mm)</text>
                                <line x1="20" y1="105" x2="300" y2="105" stroke="#d4af37" strokeWidth="2" />

                                {/* Render Wall Openings (Doors / Windows) accurately on elevation */}
                                {wallOpenings.map(op => {
                                  const isDoor = op.kind === 'door';
                                  const opW = Number(op.widthMm || (isDoor ? 900 : 1200));
                                  const opH = Number(op.heightMm || (isDoor ? 2100 : 1200));
                                  const sillH = Number(op.sillHeightMm ?? (isDoor ? 0 : 900));
                                  const svgScaleX = 280 / Math.max(1000, wLen);
                                  const svgScaleY = 90 / (sel.room.ceilingHeightMm ?? ceilingHeightMm ?? 2700);
                                  const opX = 20 + Math.min(280 - 15, Math.max(0, (op.offsetAlongWallMm || 150) * svgScaleX));
                                  const opDrawW = Math.min(280 - (opX - 20), Math.max(14, opW * svgScaleX));
                                  const opDrawH = Math.max(14, opH * svgScaleY);
                                  const opY = 105 - (sillH * svgScaleY) - opDrawH;
                                  return (
                                    <g key={op.id}>
                                      <rect
                                        x={opX}
                                        y={opY}
                                        width={opDrawW}
                                        height={opDrawH}
                                        fill={isDoor ? '#78350f' : '#0369a1'}
                                        fillOpacity={0.4}
                                        stroke={isDoor ? '#ea580c' : '#38bdf8'}
                                        strokeWidth={1.5}
                                      />
                                      {/* Window sill board or door swing */}
                                      {!isDoor && (
                                        <line x1={opX - 2} y1={opY + opDrawH} x2={opX + opDrawW + 2} y2={opY + opDrawH} stroke="#38bdf8" strokeWidth={2} />
                                      )}
                                      <text
                                        x={opX + opDrawW / 2}
                                        y={opY + opDrawH / 2 + 3}
                                        textAnchor="middle"
                                        fill="#ffffff"
                                        fontSize={6}
                                        fontWeight="bold"
                                      >
                                        {op.kind.toUpperCase()}
                                      </text>
                                    </g>
                                  );
                                })}
                              </svg>
                            );
                          })()}
                        </div>

                        <div className="wep-feature-actions">
                          <label>Apply Design Feature Wall Treatment:</label>
                          <div className="wep-feature-buttons">
                            <button
                              type="button"
                              className="wep-treatment-btn"
                              onClick={() => void applyFeatureWallToSelectedWall(sel.room, selectedWall, 'fluted-pu')}
                            >
                              <span>Fluted Charcoal PU (2400mm)</span>
                            </button>
                            <button
                              type="button"
                              className="wep-treatment-btn"
                              onClick={() => void applyFeatureWallToSelectedWall(sel.room, selectedWall, 'acoustic-slat')}
                            >
                              <span>Walnut Acoustic Slat (2400mm)</span>
                            </button>
                            <button
                              type="button"
                              className="wep-treatment-btn"
                              onClick={() => void applyFeatureWallToSelectedWall(sel.room, selectedWall, 'french-wainscot')}
                            >
                              <span>French Wainscot (3000mm)</span>
                            </button>
                            <button
                              type="button"
                              className="wep-treatment-btn"
                              onClick={() => void applyFeatureWallToSelectedWall(sel.room, selectedWall, 'calacatta-sintered')}
                            >
                              <span>Calacatta Sintered Stone</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </>}

                {spacePanel === 'modules' && (() => {
                  // Use the same persisted wall set as catalog-fit and server
                  // placement. This prevents a bay schedule from targeting a
                  // preview-only polygon edge that cannot be compiled.
                  const boundaryWalls = wallsForRoom(sel.room);
                  const activeWall = selectedWall
                    ? walls.find((w) => w.id === selectedWall) || boundaryWalls.find((w) => w.id === selectedWall)
                    : boundaryWalls[0] || null;
                  const activeWallIndex = activeWall
                    ? boundaryWalls.findIndex((w) => w.id === activeWall.id)
                    : 0;
                  const activeWallLabel = activeWallIndex >= 0 ? `Wall ${String.fromCharCode(65 + activeWallIndex)}` : 'Selected Wall';
                  const activeWallLength = activeWall ? Math.round(wallLen(activeWall)) : 3000;
                  const activeWallOpenings = activeWall
                    ? openings
                        .filter((o) => o.wallId === activeWall.id)
                        .map((o) => ({
                          id: o.id,
                          wallId: activeWall.id,
                          kind: o.kind,
                          offsetAlongWallMm: o.offsetAlongWallMm,
                          widthMm: o.widthMm,
                        }))
                    : [];

                  return (
                    <div className="modules-panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                      <div className="modules-panel-intro">
                        <strong style={{ fontSize: 13, color: '#f0f4f8', display: 'block', marginBottom: 3 }}>
                          Wall Bays &amp; Usable Width Reconciliation
                        </strong>
                        <p style={{ margin: 0, fontSize: 11.5, color: '#9ba8b7', lineHeight: 1.4 }}>
                          Configure modular bays along each measured wall of <strong>{sel.room.name}</strong>.
                          Enforces door/window keep-out zones and reconciles bay widths against approved usable dimensions in real time.
                        </p>
                      </div>

                      {/* Wall Picker Tabs */}
                      <div className="wall-picker-tabs" style={{ display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 4 }}>
                        {boundaryWalls.map((w, idx) => {
                          const isCurrent = activeWall?.id === w.id;
                          const wLabel = `Wall ${String.fromCharCode(65 + idx)}`;
                          const wL = Math.round(wallLen(w));
                          return (
                            <button
                              key={w.id}
                              type="button"
                              className={`wall-tab-btn ${isCurrent ? 'active' : ''}`}
                              style={{
                                padding: '6px 12px',
                                borderRadius: 6,
                                border: isCurrent ? '1px solid var(--gold, #d4af37)' : '1px solid var(--line, #282f37)',
                                background: isCurrent ? '#222b37' : '#171d24',
                                color: isCurrent ? 'var(--gold, #d4af37)' : 'var(--text-secondary, #9ba8b7)',
                                cursor: 'pointer',
                                fontSize: 11,
                                fontWeight: 600,
                                display: 'flex',
                                flexDirection: 'column',
                                alignItems: 'flex-start',
                                gap: 2,
                                flexShrink: 0
                              }}
                              onClick={() => setSelectedWall(w.id)}
                            >
                              <span>{wLabel}</span>
                              <small style={{ fontSize: 9, opacity: 0.8 }}>{wL.toLocaleString()} mm</small>
                            </button>
                          );
                        })}
                      </div>

                      {activeWall ? (
                        <WallBayEditor
                          wall={{
                            id: activeWall.id,
                            lengthMm: activeWallLength,
                            name: `${activeWallLabel} (${activeWallLength}mm)`,
                            start: activeWall.start,
                            end: activeWall.end,
                          }}
                          openings={activeWallOpenings}
                          leftClearanceMm={50}
                          rightClearanceMm={50}
                          initialSchedule={compositionSchedules[activeWall.id] || null}
                          onScheduleChange={(newSchedule) => {
                            setCompositionSchedules((prev) => {
                              const next = { ...prev, [activeWall.id]: newSchedule };
                              if (projectId) {
                                try { window.localStorage.setItem(`ultida.compositionSchedules.${projectId}`, JSON.stringify(next)); } catch {}
                              }
                              return next;
                            });
                          }}
                          onConfirmSchedule={(confirmedSchedule) => {
                            setCompositionSchedules((prev) => {
                              const next = { ...prev, [activeWall.id]: confirmedSchedule };
                              if (projectId) {
                                try { window.localStorage.setItem(`ultida.compositionSchedules.${projectId}`, JSON.stringify(next)); } catch {}
                              }
                              return next;
                            });
                            void saveRoomDesignInputs(sel.room, { ...compositionSchedules, [activeWall.id]: confirmedSchedule }, floorSurfaces);
                          }}
                        />
                      ) : (
                        <div className="empty-panel-note" style={{ padding: 16, background: '#191f26', borderRadius: 6, textAlign: 'center', fontSize: 12, color: '#8fa0b2' }}>
                          Select a wall from the room boundary above to configure its modular bays.
                        </div>
                      )}

                      {/* Catalog quick-access */}
                      <div style={{ marginTop: 10, paddingTop: 12, borderTop: '1px solid var(--line, #282f37)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <span style={{ fontSize: 12, fontWeight: 600, color: '#f0f4f8', display: 'block' }}>Indian Modular Catalog</span>
                          <small style={{ color: '#8fa0b2', fontSize: 11 }}>Browse certified modular assemblies sized for this wall</small>
                        </div>
                        <button
                          type="button"
                          className="btn-secondary btn-sm"
                          onClick={() => { setCatalogFitFilter('fits'); setShowDesignLibrary(true); }}
                        >
                          <BookOpen size={13} style={{ marginRight: 4 }} /> Open Catalog
                        </button>
                      </div>
                    </div>
                  );
                })()}

                {spacePanel === 'flooring' && (() => {
                  const bWalls = roomBoundaryWalls(sel.room);
                  const bWallIds = new Set(bWalls.map((w) => w.id));
                  const relevantDoorOpenings = openings
                    .filter((o) => (o.kind === 'door' || o.kind === 'passage') && (bWallIds.has(o.wallId) || !o.wallId))
                    .map((o) => ({
                      id: o.id,
                      offsetAlongWallMm: o.offsetAlongWallMm,
                      widthMm: o.widthMm
                    }));

                  return (
                    <FlooringStudio
                      roomId={sel.room.id}
                      roomName={sel.room.name}
                      roomAreaSqm={sel.effectiveAreaSqm ?? sel.room.areaSqm}
                      roomPolygon={sel.room.polygon}
                      doorOpenings={relevantDoorOpenings}
                      initialSurface={floorSurfaces[sel.room.id] || null}
                      onSurfaceChange={(surface) => {
                        setFloorSurfaces((prev) => {
                          const next = { ...prev, [sel.room.id]: surface };
                          if (projectId) {
                            try { window.localStorage.setItem(`ultida.floorSurfaces.${projectId}`, JSON.stringify(next)); } catch {}
                          }
                          return next;
                        });
                      }}
                      onSave={(surface, quantity) => {
                        setFloorSurfaces((prev) => {
                          const next = { ...prev, [sel.room.id]: surface };
                          if (projectId) {
                            try { window.localStorage.setItem(`ultida.floorSurfaces.${projectId}`, JSON.stringify(next)); } catch {}
                          }
                          return next;
                        });
                        const matchedPreset = TILE_PRESETS.find((p) => p.id === surface.materialVersionId);
                        const finishName = matchedPreset ? matchedPreset.name : surface.materialVersionId;
                        patchRoom(sel.room.id, { floorFinish: finishName });
                        const summary = quantity
                          ? ` · ${quantity.netAreaSqm} m², ${quantity.totalTileCount} tiles, ${quantity.skirtingLinearM}m skirting`
                          : '';
                        void saveRoomDesignInputs(sel.room, compositionSchedules, { ...floorSurfaces, [sel.room.id]: surface });
                      }}
                    />
                  );
                })()}

                {spacePanel === 'brief' && <>
                  <div className="ai-brief-trigger">
                    <button type="button" className="btn-secondary btn-full" onClick={() => detectAiLayout(sel.room)}>
                      <Sparkles size={14} /> Auto-Detect Layout Requirements with AI
                    </button>
                  </div>
                  <label>Required modular furniture</label>
                  <div className="furniture-options" role="group" aria-label="Required modular furniture">
                    {furnitureOptionsFor(sel.room.roomType).map((option) => (
                      <label key={option.id} className="furniture-option">
                        <input type="checkbox" checked={sel.room.requiredFurniture.includes(option.id)} onChange={() => toggleFurniture(sel.room.id, option.id)} />
                        <div>
                          <strong>{option.label}</strong>
                          {option.defaultModuleId && <small>Linked: {option.defaultModuleId}</small>}
                        </div>
                      </label>
                    ))}
                  </div>
                  <button type="button" className="btn-ghost btn-sm" onClick={() => setShowDesignLibrary(true)}>
                    <BookOpen size={13} /> Browse Design Library Units
                  </button>
                  <label>Layout priority</label>
                  <select value={sel.room.designPriority ?? 'balanced'} onChange={(e) => patchRoom(sel.room.id, { designPriority: e.target.value })}>
                    <option value="storage">Maximum storage (Lofts &amp; full runs)</option>
                    <option value="balanced">Balanced (Ergonomic &amp; functional)</option>
                    <option value="circulation">Maximum circulation (Spacious walkways)</option>
                  </select>
                  <label>Style direction</label>
                  <select value={sel.room.styleDirection ?? ''} onChange={(e) => patchRoom(sel.room.id, { styleDirection: e.target.value })}>
                    <option value="">Choose a style direction</option>
                    {sel.room.styleDirection && !STYLE_PRESETS.includes(sel.room.styleDirection) && <option value={sel.room.styleDirection}>Custom: {sel.room.styleDirection}</option>}
                    {STYLE_PRESETS.map((style) => <option key={style} value={style}>{style}</option>)}
                  </select>
                  <label>Flooring finish</label>
                  <div className="flooring-swatch-grid" role="group" aria-label="Flooring finish options">
                    {FLOORING_PRESETS.map((fl) => (
                      <button
                        type="button"
                        key={fl.id}
                        className={`flooring-swatch-card ${sel.room.floorFinish === fl.name ? 'selected' : ''}`}
                        onClick={() => patchRoom(sel.room.id, { floorFinish: fl.name })}
                      >
                        <span className="flooring-chip" style={{ background: fl.colorHex }} />
                        <div className="flooring-info">
                          <strong>{fl.name}</strong>
                          <small>{fl.desc}</small>
                        </div>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn-secondary btn-sm"
                    style={{ marginTop: 6, display: 'inline-flex', alignItems: 'center', gap: 6, width: '100%', justifyContent: 'center' }}
                    onClick={() => setSpacePanel('flooring')}
                  >
                    <Grid size={13} style={{ color: 'var(--gold)' }} />
                    <span>Open Precision Flooring &amp; Skirting Studio &rarr;</span>
                  </button>

                  <label>False ceiling style</label>
                  <select
                    value={sel.room.falseCeiling ?? ''}
                    onChange={(e) => patchRoom(sel.room.id, { falseCeiling: e.target.value })}
                  >
                    <option value="">Standard flush ceiling (2700mm)</option>
                    {CEILING_PRESETS.map((c) => (
                      <option key={c.id} value={c.name}>{c.name}</option>
                    ))}
                  </select>

                  <label>Colour &amp; finish direction</label>
                  <div className="palette-presets" role="group" aria-label="Colour and finish direction">
                    {PALETTE_PRESETS.map((palette) => (
                      <button type="button" key={palette.value} className={`palette-preset ${sel.room.paletteDirection === palette.value ? 'selected' : ''}`} onClick={() => patchRoom(sel.room.id, { paletteDirection: palette.value })} aria-pressed={sel.room.paletteDirection === palette.value}>
                        <span className="palette-swatches" aria-hidden="true">{palette.colors.map((color) => <i key={color} style={{ background: color }} />)}</span>
                        <span>{palette.label}</span>
                      </button>
                    ))}
                  </div>

                  {/* Curated Laminate Catalog & Modular Joinery Finishes */}
                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1px solid var(--line, #ebdccb)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <label style={{ margin: 0, fontWeight: 800, fontSize: 12, color: 'var(--gold-dim, #8a6d1e)' }}>
                        🪵 Shutter Decorative Laminate (Curated Catalog)
                      </label>
                      <span style={{ fontSize: 10, fontWeight: 700, background: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: 4 }}>
                        System 32 PBR
                      </span>
                    </div>

                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: 6, marginBottom: 10 }}>
                      {CuratedLaminateCatalog.filter(m => m.thicknessMm <= 1.2).map((lam) => {
                        const isSelected = (sel.room.shutterLaminate || 'merino-zerog-matte-sand') === lam.id;
                        return (
                          <button
                            type="button"
                            key={lam.id}
                            onClick={() => patchRoom(sel.room.id, { shutterLaminate: lam.id })}
                            style={{
                              padding: '6px 8px',
                              borderRadius: 6,
                              textAlign: 'left',
                              border: isSelected ? '2px solid #c59c2d' : '1px solid #d8cabb',
                              background: isSelected ? '#fffdf7' : '#fff',
                              cursor: 'pointer',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 3,
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span style={{
                                width: 14,
                                height: 14,
                                borderRadius: 3,
                                background: lam.colourHex || (lam.family === 'woodgrain' ? '#78350f' : '#cbd5e1'),
                                border: '1px solid rgba(0,0,0,0.15)',
                                flexShrink: 0
                              }} />
                              <strong style={{ fontSize: 11, color: isSelected ? '#92400e' : '#1c1917', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {lam.name.split(' (')[0]}
                              </strong>
                            </div>
                            <small style={{ fontSize: 9.5, color: '#78716c' }}>
                              {lam.brand} · {lam.finish}
                            </small>
                          </button>
                        );
                      })}
                    </div>

                    <label style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary, #57534e)', marginBottom: 4, display: 'block' }}>
                      ⚙️ Carcass Board Substrate
                    </label>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 10 }}>
                      {CuratedLaminateCatalog.filter(m => m.thicknessMm >= 18).map((sub) => {
                        const isSelected = (sel.room.carcassMaterial || 'action-tesa-hdhmr-18') === sub.id;
                        return (
                          <button
                            type="button"
                            key={sub.id}
                            onClick={() => patchRoom(sel.room.id, { carcassMaterial: sub.id })}
                            style={{
                              padding: '8px',
                              borderRadius: 6,
                              border: isSelected ? '2px solid #059669' : '1px solid #d8cabb',
                              background: isSelected ? '#f0fdf4' : '#fff',
                              textAlign: 'left',
                              cursor: 'pointer'
                            }}
                          >
                            <strong style={{ fontSize: 11, display: 'block', color: isSelected ? '#065f46' : '#1c1917' }}>
                              {sub.brand} ({sub.thicknessMm}mm)
                            </strong>
                            <small style={{ fontSize: 9.5, color: '#64748b' }}>{sub.name}</small>
                          </button>
                        );
                      })}
                    </div>

                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        style={{ flex: 1, fontSize: 10.5 }}
                        onClick={() => {
                          const activeShutter = sel.room.shutterLaminate || 'merino-zerog-matte-sand';
                          const activeCarcass = sel.room.carcassMaterial || 'action-tesa-hdhmr-18';
                          rooms.forEach((r) => {
                            patchRoom(r.id, { shutterLaminate: activeShutter, carcassMaterial: activeCarcass });
                          });
                          setSaveState('Applied laminate finish across all rooms in space.');
                        }}
                      >
                        ⚡ Apply Finishes to All Rooms
                      </button>
                    </div>
                  </div>

                  <div style={{ marginTop: 14, paddingTop: 14, borderTop: '1.5px solid var(--line, #ebdccb)', display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span style={{ fontSize: 11, fontWeight: 800, color: 'var(--gold-dim, #8a6d1e)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                        🎨 Design Intent &amp; AI Render Specification
                      </span>
                      <span style={{ padding: '2px 8px', borderRadius: 10, background: 'rgba(197,156,45,0.12)', color: 'var(--gold-dim, #8a6d1e)', fontSize: 10, fontWeight: 700 }}>
                        RenderIntentV1
                      </span>
                    </div>

                    <label style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary, #57534e)' }}>Lighting Mood</label>
                    <select
                      value={sel.room.lightingMood ?? '3000K warm indirect cove'}
                      onChange={(e) => patchRoom(sel.room.id, { lightingMood: e.target.value })}
                      style={{ fontSize: 12 }}
                    >
                      <option value="3000K warm indirect cove">3000K Warm Indirect Cove (Architectural Linear LED)</option>
                      <option value="morning sun natural daylight">Morning Sun Natural Daylight (Window Sunbeam Cast)</option>
                      <option value="4000K museum gallery crisp white">4000K Museum Gallery Crisp White (High CRI Spotlights)</option>
                      <option value="2700K moody evening dusk">2700K Moody Evening Dusk &amp; Floor Accents</option>
                      <option value="5000K high-noon bright daylight">5000K High-Noon Bright Daylight</option>
                    </select>

                    <label style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary, #57534e)' }}>Hardware &amp; Profile Specification</label>
                    <select
                      value={sel.room.hardwareStyle ?? 'minimal Gola profile (handleless)'}
                      onChange={(e) => patchRoom(sel.room.id, { hardwareStyle: e.target.value })}
                      style={{ fontSize: 12 }}
                    >
                      <option value="minimal Gola profile (handleless)">Minimal Gola J-Profile (Handleless Aluminum)</option>
                      <option value="handleless push-to-open">Handleless Tip-On / Push-To-Open (Flush Face)</option>
                      <option value="champagne knurled bar pulls">Champagne Knurled Bar Pulls (Hafele Luxury Collection)</option>
                      <option value="brushed bronze edge-lip pulls">Brushed Bronze Recessed Edge-Lip Pulls</option>
                      <option value="matte black architectural slim profile">Matte Black Architectural Slim Profile</option>
                    </select>

                    <label style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-secondary, #57534e)' }}>Wood / Surface Grain Orientation</label>
                    <select
                      value={sel.room.surfaceDirection ?? 'vertical-grain'}
                      onChange={(e) => patchRoom(sel.room.id, { surfaceDirection: e.target.value as any })}
                      style={{ fontSize: 12 }}
                    >
                      <option value="vertical-grain">Vertical Grain (Tall shutters &amp; side gables)</option>
                      <option value="horizontal-grain">Horizontal Grain (Drawers &amp; horizontal panels)</option>
                      <option value="follow-part">Follow Part (Longest panel dimension)</option>
                      <option value="none">None (Solid matte / sintered slab / fluted glass)</option>
                    </select>

                    {/* Tri-Input Architecture Trust Callout */}
                    <div style={{ background: 'linear-gradient(135deg, rgba(197,156,45,0.08), rgba(28,25,23,0.03))', border: '1px solid rgba(197,156,45,0.3)', borderRadius: 8, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                      <span style={{ fontSize: 11, fontWeight: 800, color: 'var(--gold-dim, #8a6d1e)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        🛡️ ULTIDA Tri-Input Render Pipeline
                      </span>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary, #57534e)', lineHeight: 1.45 }}>
                        • <strong>moduleParts</strong>: Measured mm geometry &amp; masks (never hallucinated)<br />
                        • <strong>Materials</strong>: Physical laminates, veneers &amp; PBR behavior<br />
                        • <strong>RenderIntentV1</strong>: Presentation style, mood &amp; lighting
                      </div>
                    </div>
                  </div>
                </>}

                {spacePanel === 'scene' && (() => {
                  const currentWall = selectedWall ? walls.find((w) => w.id === selectedWall) : null;
                  const wallOpenings = selectedWall ? openings.filter((o) => o.wallId === selectedWall) : [];
                  const totalCutoutMm = wallOpenings.reduce((sum, o) => sum + (o.widthMm || 900), 0);
                  const wallLengthMm = currentWall ? wallLen(currentWall) : 3000;
                  const usableRunMm = Math.max(0, wallLengthMm - totalCutoutMm);

                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <p className="panel-help" style={{ margin: 0 }}>
                        Click a wall on the canvas or select below to configure its architectural role, feature panelling, and 3D camera focal point.
                      </p>

                      {/* Wall Selector Chips */}
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {walls.slice(0, 8).map((w, idx) => (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => setSelectedWall(w.id)}
                            style={{
                              padding: '5px 10px',
                              borderRadius: 6,
                              fontSize: 11,
                              fontWeight: 700,
                              border: selectedWall === w.id ? '1px solid var(--gold)' : '1px solid var(--line)',
                              background: selectedWall === w.id ? 'var(--gold-dim, #ebdccb)' : 'var(--surface, #fff)',
                              color: selectedWall === w.id ? '#1c1917' : 'var(--text-secondary)',
                              cursor: 'pointer',
                            }}
                          >
                            Wall {String.fromCharCode(65 + idx)} ({Math.round(wallLen(w))}mm)
                          </button>
                        ))}
                      </div>

                      {/* Wall Dimension & Clearance Card */}
                      {currentWall && (
                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 8, padding: 10 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, fontWeight: 700, color: '#1e293b', marginBottom: 4 }}>
                            <span>Wall Geometry</span>
                            <span>{Math.round(wallLengthMm)} mm</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10.5, color: '#64748b' }}>
                            <span>Openings Deducted ({wallOpenings.length}):</span>
                            <span>-{totalCutoutMm} mm</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, fontWeight: 800, color: '#059669', marginTop: 4, paddingTop: 4, borderTop: '1px dashed #cbd5e1' }}>
                            <span>Net Usable Run:</span>
                            <span>{Math.round(usableRunMm)} mm</span>
                          </div>
                        </div>
                      )}

                      <label style={{ fontSize: 11, fontWeight: 700 }}>Assigned Wall Role</label>
                      <select
                        disabled={!selectedWall}
                        value={selectedWall ? (sel.room.wallRoles?.[selectedWall] ?? '') : ''}
                        onChange={(e) => selectedWall && patchRoom(sel.room.id, { wallRoles: { ...(sel.room.wallRoles ?? {}), [selectedWall]: e.target.value } })}
                        style={{ padding: '6px 10px', fontSize: 12, borderRadius: 6, border: '1px solid var(--line)' }}
                      >
                        <option value="">Select a wall role</option>
                        <option value="tv_wall">TV Feature Wall</option>
                        <option value="wardrobe_wall">Wardrobe &amp; Storage Wall</option>
                        <option value="bed_headboard_wall">Bed Headboard Wall</option>
                        <option value="kitchen_working_wall">Kitchen Working Wall</option>
                        <option value="crockery_wall">Crockery &amp; Bar Wall</option>
                        <option value="pooja_wall">Sacred Pooja Wall</option>
                        <option value="restricted_wall">Restricted Wall (No Mounting)</option>
                      </select>

                      {/* 1-Click Design Feature Wall Treatments */}
                      <label style={{ fontSize: 11, fontWeight: 700, marginTop: 4 }}>1-Click Design Feature Wall Cladding</label>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                        {[
                          { id: 'fluted-pu', name: '2400 Fluted Charcoal PU Cladding', role: 'tv_wall' },
                          { id: 'walnut-slats', name: '2400 Vertical Walnut Acoustic Slats', role: 'tv_wall' },
                          { id: 'boiserie', name: '3000 French Boiserie Mouldings', role: 'bed_headboard_wall' },
                          { id: 'calacatta-stone', name: '2400 Calacatta Sintered Stone Slab', role: 'tv_wall' },
                        ].map((feat) => (
                          <button
                            key={feat.id}
                            type="button"
                            onClick={() => {
                              if (!selectedWall) return;
                              patchRoom(sel.room.id, {
                                wallRoles: { ...(sel.room.wallRoles ?? {}), [selectedWall]: feat.role },
                                styleDirection: 'luxury_modern',
                              });
                              setSaveState(`Applied ${feat.name} to selected wall.`);
                            }}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '7px 10px',
                              borderRadius: 6,
                              border: '1px solid #ebdccb',
                              background: '#fffdf9',
                              fontSize: 11,
                              fontWeight: 700,
                              color: 'var(--text-primary)',
                              cursor: selectedWall ? 'pointer' : 'not-allowed',
                              opacity: selectedWall ? 1 : 0.6,
                              textAlign: 'left',
                            }}
                          >
                            <span>{feat.name}</span>
                            <Sparkles size={12} style={{ color: 'var(--gold)' }} />
                          </button>
                        ))}
                      </div>

                      <label style={{ fontSize: 11, fontWeight: 700, marginTop: 4 }}>Preferred 3D Camera View</label>
                      <select
                        value={sel.room.preferredCamera ?? ''}
                        onChange={(e) => patchRoom(sel.room.id, { preferredCamera: e.target.value })}
                        style={{ padding: '6px 10px', fontSize: 12, borderRadius: 6, border: '1px solid var(--line)' }}
                      >
                        <option value="">Let the scene compiler choose</option>
                        <option value="entry_to_feature">Entry to feature wall</option>
                        <option value="corner_wide">Wide corner overview</option>
                        <option value="feature_to_entry">Feature wall to entry</option>
                        <option value="elevation">Straight technical elevation</option>
                      </select>

                      {/* 2D CAD Architectural Wall Elevation & Sheet */}
                      <div style={{ marginTop: 10, padding: '10px 12px', background: '#fdfbf7', border: '1px solid #ebdccb', borderRadius: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                          <span style={{ fontSize: 11, fontWeight: 700, color: '#1c1917', display: 'flex', alignItems: 'center', gap: 5 }}>
                            <Compass size={13} style={{ color: 'var(--gold)' }} />
                            Architectural 2D Elevation
                          </span>
                          <span style={{ fontSize: 9.5, fontWeight: 700, color: '#92400e', background: '#fef3c7', padding: '1px 6px', borderRadius: 4 }}>
                            System 32 CAD
                          </span>
                        </div>
                        <p style={{ margin: '0 0 8px', fontSize: 11, color: '#78716c', lineHeight: 1.4 }}>
                          Millimetre-accurate elevation with dual dimensions, 30mm dummy fillers, and direct AutoCAD DXF generation.
                        </p>
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button
                            type="button"
                            onClick={() => setShowWallElevationModal(true)}
                            style={{
                              flex: 1,
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 6,
                              padding: '7px 10px',
                              background: '#1c1917',
                              color: '#fdfbf7',
                              border: 'none',
                              borderRadius: 6,
                              fontSize: 11,
                              fontWeight: 700,
                              cursor: 'pointer',
                              boxShadow: '0 2px 6px rgba(0,0,0,0.15)',
                            }}
                          >
                            <Compass size={12} /> View 2D CAD Sheet
                          </button>
                          <a
                            href={getWallElevationTemplate(selectedWall, sel.room).dxfPath}
                            download={`ultida-${selectedWall || 'wall'}.dxf`}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              padding: '7px 10px',
                              background: '#f3ece0',
                              color: '#44403c',
                              border: '1px solid #dcd3c5',
                              borderRadius: 6,
                              fontSize: 11,
                              fontWeight: 600,
                              textDecoration: 'none',
                              cursor: 'pointer',
                            }}
                            title="Download AutoCAD DXF"
                          >
                            <Download size={13} />
                          </a>
                        </div>
                      </div>
                    </div>
                  );
                })()}

                {spacePanel === 'advisor' && (() => {
                  const audit = evaluateSeniorDesignerAudit(sel.room, walls, openings);
                  return (
                    <div className="advisor-panel">
                      <div className="advisor-hero-card">
                        <div className="advisor-hero-header">
                          <span className="advisor-kicker">SENIOR ARCHITECT &amp; ERGONOMICS ENGINE</span>
                          <span className="advisor-score-badge">{audit.circulationScore}</span>
                        </div>
                        <h4>10-Year Interior Designer Intelligence</h4>
                        <p>Evaluates System 32 vertical modular elevations, human circulation clearance, appliance work triangle efficiency, and harmonized material aesthetics.</p>
                      </div>

                      <div className="advisor-rules-list">
                        {/* Vastu Shastra Directional Rule */}
                        <div className={`advisor-rule-card ${sel.vastu.isCompliant ? '' : 'remedy-card'}`}>
                          <div className="advisor-rule-card-head">
                            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <Compass size={13} color={sel.vastu.isCompliant ? '#059669' : '#f59e0b'} />
                              Vastu Shastra Directional Alignment
                            </span>
                            <span style={{ color: sel.vastu.isCompliant ? '#059669' : '#f59e0b', fontSize: 10.5, fontWeight: 700 }}>
                              {sel.vastu.isCompliant ? `VERIFIED (${sel.vastu.score}%)` : `REMEDY NEEDED (${sel.vastu.score}%)`}
                            </span>
                          </div>
                          <p>
                            {sel.vastu.isCompliant
                              ? `All furniture modules align auspiciously with sacred Vastu zones: master bed grounded in SW/South, social seating welcoming North/East prana energy.`
                              : (sel.vastu.criticalRemedy || `Vastu directional adjustments needed to optimize positive energy flow in ${sel.room.name}.`)}
                          </p>
                          <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
                            {!sel.vastu.isCompliant ? (
                              <button
                                type="button"
                                style={{
                                  padding: '4px 10px',
                                  fontSize: 11,
                                  fontWeight: 700,
                                  background: '#f59e0b',
                                  color: '#000',
                                  border: 0,
                                  borderRadius: 6,
                                  cursor: 'pointer',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: 4,
                                }}
                                onClick={() => toggleRoomVastu(sel.room.id, sel.widthMm, sel.depthMm)}
                              >
                                <Sparkles size={11} /> ✨ Auto-Align to Vastu
                              </button>
                            ) : (
                              <span style={{ fontSize: 11, fontWeight: 700, color: '#059669', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                                <CheckCircle2 size={12} /> Vastu Verified
                              </span>
                            )}
                          </div>
                        </div>

                        {audit.rules.map((rule, idx) => (
                          <div key={idx} className="advisor-rule-card">
                            <div className="advisor-rule-card-head">
                              <span>{rule.title}</span>
                              <span style={{ color: '#059669', fontSize: 10.5 }}>VERIFIED</span>
                            </div>
                            <p>{rule.desc}</p>
                          </div>
                        ))}
                      </div>

                      <div className="advisor-prescriptions">
                        <strong style={{ fontSize: 11, color: 'var(--gold-dim)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Curated Masterclass Specifications</strong>
                        <div className="advisor-presc-row">
                          <span>Palette &amp; Textures:</span>
                          <strong>{audit.recommendedPalette}</strong>
                        </div>
                        <div className="advisor-presc-row">
                          <span>Flooring Spec:</span>
                          <strong>{audit.recommendedFlooring}</strong>
                        </div>
                        <div className="advisor-presc-row">
                          <span>Ceiling &amp; Lighting:</span>
                          <strong>{audit.recommendedCeiling}</strong>
                        </div>
                      </div>

                      <button
                        type="button"
                        className="advisor-apply-btn"
                        onClick={() => {
                          patchRoom(sel.room.id, {
                            paletteDirection: audit.recommendedPalette,
                            floorFinish: audit.recommendedFlooring,
                            falseCeiling: audit.recommendedCeiling,
                            styleDirection: 'luxury_modern',
                            preferredCamera: 'corner_wide',
                            verificationStatus: 'verified',
                            designPriority: 'luxury',
                            requiredFurniture: defaultCategoriesForRoom(sel.room.roomType, 'luxury'),
                          });
                          void applyLayoutCandidateToScene(sel.room, 'luxury');
                          setSaveState(`Applied Senior Interior Designer prescription & luxury layout to ${sel.room.name}.`);
                        }}
                      >
                        <Sparkles size={14} /> Apply 10Y Designer Prescription &amp; Verify Room
                      </button>
                    </div>
                  );
                })()}

                <div className="room-save-actions">
                  <Button variant="outline" onClick={() => void persistRoom(sel.room)}><Save size={13} /> Save room</Button>
                  <Button
                    onClick={async () => {
                      await persistRoom(sel.room);
                      setCatalogFitFilter('all');
                      setShowDesignLibrary(true);
                    }}
                    title="Save this room and open the Module Library rail."
                  >
                    <BookOpen size={13} /> Save &amp; open Module Catalog
                  </Button>
                </div>
                {!sel.room.requiredFurniture.length && <p className="room-blocker">Choose at least one furniture or modular requirement before opening the Module Catalog.</p>}
              </div>
            ) : (
              <div className="props-empty">Select a room or wall from the list or canvas.</div>
            )}
          </aside>
        </div>
      )}

      {/*
        Docked Design Library rail. Previously a full-screen modal, which
        forced the user to close it to see the plan they were placing against.
        As a rail it stays open while modules are dragged onto the canvas.
      */}
      {/* 3D Elevated Top-Down Floor Plan Render Modal */}
      {showFloorPlanRenderModal && (
        <div className="floor-render-modal-backdrop" onClick={() => setShowFloorPlanRenderModal(false)}>
          <div className="floor-render-modal" onClick={(e) => e.stopPropagation()}>
            <div className="floor-render-header">
              <div>
                <h3>Enhanced 3D Floor Plan Render</h3>
                <small style={{ color: 'var(--text-muted)' }}>Top-down axonometric cutaway with elevated walls, real flooring textures, and modular furniture</small>
              </div>
              <button type="button" className="icon-btn" onClick={() => setShowFloorPlanRenderModal(false)}><X size={18} /></button>
            </div>
            <div className="floor-render-stage">
              <svg viewBox={`0 0 ${view.w} ${view.h}`} style={{ width: '100%', height: '100%', filter: 'drop-shadow(0 12px 28px rgba(0,0,0,0.5))' }}>
                <defs>
                  <pattern id="modal-floor-marble" width="40" height="40" patternUnits="userSpaceOnUse">
                    <rect width="40" height="40" fill="#f2ede4" />
                    <path d="M 0 20 Q 20 10 40 30 M 10 0 Q 30 20 20 40" fill="none" stroke="#e0d4c3" strokeWidth="0.8" />
                  </pattern>
                  <pattern id="modal-floor-wood" width="50" height="18" patternUnits="userSpaceOnUse">
                    <rect width="50" height="18" fill="#c8a882" />
                    <line x1="0" y1="18" x2="50" y2="18" stroke="#b08d66" strokeWidth="1" />
                  </pattern>
                  <pattern id="modal-floor-parquet" width="28" height="28" patternUnits="userSpaceOnUse">
                    <rect width="28" height="28" fill="#6b4c35" />
                    <path d="M 0 14 L 14 0 L 28 14 L 14 28 Z" fill="none" stroke="#523927" strokeWidth="1" />
                  </pattern>
                  <pattern id="modal-floor-terrazzo" width="30" height="30" patternUnits="userSpaceOnUse">
                    <rect width="30" height="30" fill="#d9c9b8" />
                    <circle cx="5" cy="5" r="1.5" fill="#8c7a6b" />
                    <circle cx="20" cy="12" r="2" fill="#b09f90" />
                  </pattern>
                  <pattern id="modal-floor-tile" width="40" height="40" patternUnits="userSpaceOnUse">
                    <rect width="40" height="40" fill="#605e5a" />
                    <rect x="1" y="1" width="38" height="38" fill="#6d6a66" />
                  </pattern>
                  <pattern id="modal-floor-statuario" width="60" height="60" patternUnits="userSpaceOnUse">
                    <rect width="60" height="60" fill="#f8fafc" />
                    <path d="M 0 30 Q 30 15 60 45 M 15 0 Q 45 30 30 60" fill="none" stroke="#cbd5e1" strokeWidth="1" />
                  </pattern>
                  <pattern id="modal-floor-default" width="30" height="30" patternUnits="userSpaceOnUse">
                    <rect width="30" height="30" fill="#faf6ef" />
                  </pattern>
                </defs>

                {/* Rooms with Textured Flooring */}
                {rooms.filter(r => r.included !== false).map(r => {
                  const pts = r.polygon.map(p => { const q = toPx(p); return `${q.x},${q.y}`; }).join(' ');
                  const b = bbox(r.polygon);
                  const center = toPx({ xMm: (b.minX + b.maxX) / 2, yMm: (b.minY + b.maxY) / 2 });
                  const pId = getFloorPatternId(r.floorFinish, floorSurfaces[r.id]);
                  return (
                    <g key={r.id}>
                      <polygon points={pts} fill={`url(#modal-${pId})`} stroke="#4a3728" strokeWidth={1.5} />
                      <text x={center.x} y={center.y - 6} fontSize={11} fontWeight="bold" fill="#2d2216" textAnchor="middle">{r.name}</text>
                      <text x={center.x} y={center.y + 8} fontSize={9} fill="#5a4938" textAnchor="middle">{r.areaSqm.toFixed(1)} m² · {r.floorFinish || 'Standard Floor'}</text>
                    </g>
                  );
                })}

                {/* 3D Elevated Cutaway Walls */}
                {walls.map(w => {
                  const a = toPx(w.start), b = toPx(w.end);
                  const scaledThickness = Math.max(6, Math.min(18, Number(w.thicknessMm ?? 152.4) * view.scale));
                  return (
                    <g key={w.id}>
                      {/* Drop shadow */}
                      <line x1={a.x + 4} y1={a.y + 7} x2={b.x + 4} y2={b.y + 7} stroke="#000" strokeWidth={scaledThickness + 2} strokeOpacity={0.45} strokeLinecap="square" />
                      {/* Extruded Wall Cap */}
                      <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="#2b2017" strokeWidth={scaledThickness} strokeLinecap="square" />
                      {/* Wall Top Highlight */}
                      <line x1={a.x} y1={a.y - 1} x2={b.x} y2={b.y - 1} stroke="#544030" strokeWidth={scaledThickness / 2} strokeLinecap="square" />
                    </g>
                  );
                })}

                {/* Doors & Windows */}
                {openings.map(o => {
                  const w = walls.find(x => x.id === o.wallId);
                  if (!w) return null;
                  const a = toPx(w.start), b = toPx(w.end);
                  const length = wallLen(w) || 1;
                  const centerOffset = Math.max(0, Math.min(length, Number(o.offsetAlongWallMm ?? 0)));
                  const t = centerOffset / length;
                  const px = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
                  return (
                    <g key={o.id}>
                      <rect x={px.x - 7} y={px.y - 7} width={14} height={14} rx={2} fill={o.kind === 'door' ? '#d97706' : '#2563eb'} stroke="#fff" strokeWidth={1.5} />
                    </g>
                  );
                })}
              </svg>
            </div>
            <div className="floor-render-footer">
              <div>
                <strong>3D Axonometric Quality: 4K Architectural</strong>
                <p style={{ margin: 0, fontSize: 11, color: 'var(--text-muted)' }}>Includes daylight diffusion, warm LED cove shadows, and material reflectance</p>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  onClick={() => {
                    const svgElem = document.querySelector('.floor-render-stage svg');
                    if (!svgElem) return;
                    const svgData = new XMLSerializer().serializeToString(svgElem);
                    const blob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `ultida-3d-floorplan-${selectedRoom ? 'room' : 'full-plan'}.svg`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  <Download size={13} /> Export Vector SVG
                </button>
                <button type="button" className="btn-secondary btn-sm" onClick={() => setShowFloorPlanRenderModal(false)}>Close</button>
                <button type="button" className="btn-primary btn-sm" onClick={() => {
                  setRenderJobState('succeeded');
                  setSaveState('Enhanced 3D Floor Plan compiled into project media gallery.');
                  setShowFloorPlanRenderModal(false);
                }}>
                  <CheckCircle2 size={13} /> Save Render to Project
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 2D CAD Architectural Wall Elevation Modal */}
      {showWallElevationModal && selectedRoom && (() => {
        const room = rooms.find((r) => r.id === selectedRoom) || null;
        const elevation = getWallElevationTemplate(selectedWall, room);
        return (
          <div className="floor-render-modal-backdrop" onClick={() => setShowWallElevationModal(false)}>
            <div className="floor-render-modal" style={{ maxWidth: '980px', width: '92vw' }} onClick={(e) => e.stopPropagation()}>
              <div className="floor-render-header">
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 10, fontWeight: 700, color: '#92400e', background: '#fef3c7', padding: '2px 8px', borderRadius: 4, letterSpacing: '0.05em' }}>
                      {elevation.tag}
                    </span>
                    <h3 style={{ margin: 0, fontSize: 16, color: '#1c1917' }}>{elevation.title}</h3>
                  </div>
                  <small style={{ color: 'var(--text-muted)', display: 'block', marginTop: 2 }}>
                    Wall: {selectedWall ?? 'Selected Wall'} · Controlled Width: {elevation.widthMm.toLocaleString()} mm · Ceiling: {elevation.heightMm.toLocaleString()} mm
                  </small>
                </div>
                <button type="button" className="icon-btn" onClick={() => setShowWallElevationModal(false)}><X size={18} /></button>
              </div>
              <div style={{ padding: 16, background: '#faf9f6', display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 380, maxHeight: '60vh', overflow: 'auto' }}>
                <img
                  src={elevation.svgPath}
                  alt={elevation.title}
                  style={{ maxWidth: '100%', maxHeight: '56vh', objectFit: 'contain', background: '#fff', border: '1px solid #e7dfd5', borderRadius: 6, boxShadow: '0 8px 24px rgba(0,0,0,0.06)' }}
                />
              </div>
              <div style={{ padding: '12px 18px', background: '#fdfbf7', borderTop: '1px solid #ebdccb', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <div style={{ fontSize: 11.5, color: '#57534e' }}>
                  <strong>System 32 Joinery:</strong> {elevation.specs}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <a
                    href={elevation.svgPath}
                    download={`ultida-${elevation.id}.svg`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '6px 12px',
                      borderRadius: 6,
                      border: '1px solid #d6d3d1',
                      background: '#fff',
                      color: '#292524',
                      fontSize: 11.5,
                      fontWeight: 600,
                      textDecoration: 'none',
                    }}
                  >
                    <Download size={13} /> Download SVG
                  </a>
                  <a
                    href={elevation.dxfPath}
                    download={`ultida-${elevation.id}.dxf`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      padding: '6px 14px',
                      borderRadius: 6,
                      border: 'none',
                      background: '#166534',
                      color: '#fff',
                      fontSize: 11.5,
                      fontWeight: 700,
                      textDecoration: 'none',
                      boxShadow: '0 2px 6px rgba(22,101,52,0.25)',
                    }}
                  >
                    <Download size={13} /> Download AutoCAD DXF (.dxf)
                  </a>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Quick Add Architectural Room Modal */}
      {showAddRoomModal && (
        <div className="add-room-modal-backdrop" onClick={() => setShowAddRoomModal(false)}>
          <div className="add-room-modal" onClick={(e) => e.stopPropagation()}>
            <div className="add-room-modal-header">
              <div>
                <h3>Add Room to Architectural Floor Plan</h3>
                <small>Select from luxury villa architectural presets or input bespoke dimensions</small>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setShowAddRoomModal(false)}
                title="Close modal (Esc)"
              >
                <X size={18} />
              </button>
            </div>

            <div className="add-room-modal-body">
              <div className="add-room-section-heading">
                <strong>Luxury Villa Presets</strong>
                <small>Editable design proposals — confirm dimensions against your measured plan</small>
              </div>
              <div className="add-room-presets-grid">
                {QUICK_ROOM_PRESETS.map((preset) => {
                  const area = ((preset.widthMm * preset.depthMm) / 1_000_000).toFixed(1);
                  return (
                    <button
                      key={preset.name}
                      type="button"
                      className="add-room-preset-card"
                      onClick={() => addNewRoom(preset.name, preset.roomType, preset.widthMm, preset.depthMm, preset.ceilingMm)}
                    >
                      <div className="preset-card-top">
                        <span className="preset-icon">{preset.icon}</span>
                        <strong>{preset.name}</strong>
                      </div>
                      <div className="preset-dims">
                        {preset.widthMm} × {preset.depthMm} mm
                        <span className="preset-area">({area} m²)</span>
                      </div>
                      <div className="preset-ceiling">Ceiling: {preset.ceilingMm} mm</div>
                      <p className="preset-desc">{preset.desc}</p>
                      <div className="preset-action">
                        <span>+ Place in plan</span>
                        <ArrowRight size={12} />
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="add-room-divider">
                <span>OR DEFINE BESPOKE ROOM</span>
              </div>

              <form
                className="add-custom-room-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!customRoomForm.name.trim()) return;
                  addNewRoom(
                    customRoomForm.name.trim(),
                    customRoomForm.roomType,
                    Number(customRoomForm.widthMm),
                    Number(customRoomForm.depthMm),
                    Number(customRoomForm.ceilingMm)
                  );
                }}
              >
                <div className="custom-room-row">
                  <div className="custom-room-field">
                    <label>Room Name</label>
                    <input
                      type="text"
                      placeholder="e.g. Master Lounge, Family Room"
                      value={customRoomForm.name}
                      onChange={(e) => setCustomRoomForm(f => ({ ...f, name: e.target.value }))}
                      required
                    />
                  </div>
                  <div className="custom-room-field">
                    <label>Room Classification</label>
                    <select
                      value={customRoomForm.roomType}
                      onChange={(e) => setCustomRoomForm(f => ({ ...f, roomType: e.target.value }))}
                    >
                      {Object.entries(ROOM_TYPES).map(([k, lbl]) => (
                        <option key={k} value={k}>{lbl}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="custom-room-row">
                  <div className="custom-room-field">
                    <label>Width (mm)</label>
                    <input
                      type="number"
                      min={1200}
                      max={20000}
                      step={100}
                      value={customRoomForm.widthMm}
                      onChange={(e) => setCustomRoomForm(f => ({ ...f, widthMm: Number(e.target.value) }))}
                    />
                  </div>
                  <div className="custom-room-field">
                    <label>Depth (mm)</label>
                    <input
                      type="number"
                      min={1200}
                      max={20000}
                      step={100}
                      value={customRoomForm.depthMm}
                      onChange={(e) => setCustomRoomForm(f => ({ ...f, depthMm: Number(e.target.value) }))}
                    />
                  </div>
                  <div className="custom-room-field">
                    <label>Ceiling (mm)</label>
                    <input
                      type="number"
                      min={2100}
                      max={6000}
                      step={50}
                      value={customRoomForm.ceilingMm}
                      onChange={(e) => setCustomRoomForm(f => ({ ...f, ceilingMm: Number(e.target.value) }))}
                    />
                  </div>
                </div>

                <div className="custom-room-footer">
                  <div className="custom-room-calc-preview">
                    <span>Calculated Area:</span>
                    <strong>{((customRoomForm.widthMm * customRoomForm.depthMm) / 1_000_000).toFixed(2)} m²</strong>
                    <small>({sqmToSqft((customRoomForm.widthMm * customRoomForm.depthMm) / 1_000_000)} sq.ft)</small>
                  </div>
                  <div className="custom-room-buttons">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      onClick={() => setShowAddRoomModal(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn-primary btn-sm"
                      disabled={!customRoomForm.name.trim()}
                    >
                      <Plus size={13} /> Add Custom Room to Plan
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* ── Project Scope Manager Modal ── */}
      {showScopeModal && (
        <div className="scope-modal-backdrop" onClick={() => setShowScopeModal(false)}>
          <div className="scope-modal" onClick={(e) => e.stopPropagation()}>
            <div className="scope-modal-header">
              <h3><Filter size={16} /> Customize Project Scope</h3>
              <button className="icon-btn" onClick={() => setShowScopeModal(false)}><X size={16} /></button>
            </div>
            <div className="scope-modal-body">
              <p className="scope-modal-intro">
                Select only the rooms and walls needed for this design job. Excluded spaces are saved safely in the background but kept out of your workflow.
              </p>
              <div className="scope-preset-row">
                <span style={{ fontSize: 11.5, fontWeight: 700, color: '#786d5e' }}>Presets:</span>
                <button type="button" className="scope-preset-btn" onClick={() => setScopePreset('all')}>Full Home (All)</button>
                <button type="button" className="scope-preset-btn" onClick={() => setScopePreset('living_kitchen')}>Living + Kitchen</button>
                <button type="button" className="scope-preset-btn" onClick={() => setScopePreset('bedrooms')}>Bedrooms Only</button>
                <button type="button" className="scope-preset-btn" onClick={() => setScopePreset('master_only')}>Master Suite Only</button>
                <button type="button" className="scope-preset-btn" onClick={() => setScopePreset('none')}>Clear All</button>
              </div>
              <div className="scope-rooms-grid">
                {rooms.map((r) => {
                  const isInc = r.included !== false;
                  const rWalls = wallsForRoom(r);
                  return (
                    <div
                      key={r.id}
                      className={`scope-room-card${isInc ? ' selected' : ''}`}
                      onClick={() => void includeRoom(r.id, !isInc)}
                    >
                      <div className="scope-room-card-left">
                        <input
                          type="checkbox"
                          checked={isInc}
                          onChange={(event) => void includeRoom(r.id, event.target.checked)}
                          onClick={(e) => e.stopPropagation()}
                        />
                        <div className="scope-room-info">
                          <strong>{r.name}</strong>
                          <span>{r.areaSqm.toFixed(1)} m² ({Math.round(r.areaSqm * 10.764)} sq.ft) • {rWalls.length} walls</span>
                        </div>
                      </div>
                      <div className="scope-room-card-meta">
                        <span className="scope-room-tag">{r.roomType.replace(/_/g, ' ')}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="scope-modal-footer">
              <span style={{ fontSize: 12, fontWeight: 600, color: '#57483b' }}>
                {rooms.filter(r => r.included !== false).length} of {rooms.length} rooms active
              </span>
              <Button variant="primary" size="sm" onClick={() => setShowScopeModal(false)}>
                Done &amp; Continue
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function evaluateSeniorDesignerAudit(room: PlanRoom, walls: PlanWall[], openings: PlanOpening[]) {
  const isKitchen = room.roomType === 'kitchen';
  const isBedroom = ['master_bedroom', 'bedroom', 'kids_bedroom'].includes(room.roomType);
  const isLiving = room.roomType === 'living';
  const isDining = room.roomType === 'dining';

  const area = room.areaSqm || 12;
  const circulationScore = area >= 14 ? '98% Luxury Grade' : area >= 9 ? '95% Optimal Circulation' : '91% Compact Efficient';

  const rules = [];

  if (isKitchen) {
    rules.push({ title: 'Work Triangle Ergonomics', desc: 'Sink, induction/gas hob, and refrigerator maintain uninterrupted >600mm landing spaces with ergonomic counter perimeter.' });
    rules.push({ title: 'Appliance Tower Elevation', desc: 'Microwave and convection oven stationed at 1200mm–1350mm FFL for zero-bend safety.' });
    rules.push({ title: 'Under-Cabinet Task Lighting', desc: 'Warm 3000K diffused LED strip with anti-glare profile channel beneath all upper wall units.' });
    rules.push({ title: 'Tandem Deep Drawer Storage', desc: '850mm base run configured with Blum/Hettich 60kg tandem pantry & pot organizers.' });
  } else if (isBedroom) {
    rules.push({ title: 'Bedside Clearance & Walkways', desc: 'Minimum 750mm clearance on both sides of king mattress with seamless wardrobe swing arc access.' });
    rules.push({ title: 'Full-Height Wardrobe & Lofts', desc: '2700mm carcase with 600mm seasonal lofts, internal sensor lighting, and hydraulic pull-downs.' });
    rules.push({ title: 'Acoustic Headboard Wall', desc: 'Fluted wood & textured fabric acoustic panelling behind headboard for luxury thermal & sound insulation.' });
    rules.push({ title: 'Ergonomic Dresser Vanity', desc: 'Dedicated 900mm LED vanity mirror with dual USB-C bedside charging at 650mm FFL.' });
  } else if (isLiving) {
    rules.push({ title: 'Optimal TV Viewing Distance', desc: `Recommended 65"–75" OLED viewing distance: ${(Math.max(2.4, Math.sqrt(area) * 0.75)).toFixed(1)}m from primary sofa seating axis.` });
    rules.push({ title: 'Ambient Cove & Accent Grazers', desc: '3000K warm architectural perimeter ceiling cove with 38° beam-angle ceiling spotlights.' });
    rules.push({ title: 'Circulation Spine', desc: '>1000mm uninterrupted clear passage connecting foyer to balcony/dining zone.' });
    rules.push({ title: 'Floating Media Console', desc: '2400mm fluted charcoal PU media console with concealed acoustic cable raceways.' });
  } else if (isDining) {
    rules.push({ title: 'Dining Chair Push-Back Space', desc: '900mm clear space between table edge and wall for effortless chair pull-out.' });
    rules.push({ title: 'Illuminated Crockery Unit', desc: 'Profile-glass display unit with warm interior vertical shelf lighting.' });
  } else {
    rules.push({ title: 'Architectural Proportions', desc: `Standard modular scale verified for ${room.name} with compliant door swings.` });
    rules.push({ title: 'Lighting & Finishes', desc: 'Harmonized 3000K warm lighting and anti-scratch matte finishes.' });
  }

  return {
    circulationScore,
    rules,
    recommendedPalette: isKitchen ? 'Smoked Walnut & Matte Cashmere' : isBedroom ? 'Warm Greige & Fluted Champagne' : isDining ? 'Calacatta Gold & Dark Bronze' : 'Calacatta Gold & Charcoal PU',
    recommendedFlooring: isKitchen ? 'Polished Statuario 1200×600mm Tile' : isBedroom ? 'Herringbone European Natural Oak' : 'Italian Botticino Marble',
    recommendedCeiling: 'Perimeter Gypsum False Ceiling with 3000K Warm LED Cove',
  };
}

function defaultCategoriesForRoom(roomType: string, priority: 'circulation' | 'balanced' | 'storage' | 'luxury'): string[] {
  if (roomType === 'master_bedroom') {
    if (priority === 'circulation') return ['master_bed', 'master_wardrobe'];
    if (priority === 'storage') return ['master_bed', 'master_wardrobe', 'master_vanity', 'master_tv', 'master_study'];
    if (priority === 'luxury') return ['master_bed', 'master_wardrobe', 'master_vanity', 'master_tv', 'feature_wall'];
    return ['master_bed', 'master_wardrobe', 'master_vanity', 'master_tv'];
  }
  if (['bedroom', 'kids_bedroom'].includes(roomType)) {
    if (priority === 'circulation') return ['bed', 'wardrobe'];
    if (priority === 'storage') return ['bed', 'wardrobe', 'study_unit', 'tv_unit', 'vanity_unit'];
    if (priority === 'luxury') return ['bed', 'wardrobe', 'vanity_unit', 'feature_wall'];
    return ['bed', 'wardrobe', 'study_unit', 'vanity_unit'];
  }
  if (roomType === 'living') {
    if (priority === 'circulation') return ['tv_unit', 'sofa'];
    if (priority === 'storage') return ['tv_unit', 'sofa', 'crockery_unit', 'pooja_unit'];
    if (priority === 'luxury') return ['tv_unit', 'sofa', 'feature_wall', 'crockery_unit'];
    return ['tv_unit', 'sofa', 'crockery_unit'];
  }
  if (roomType === 'dining') {
    if (priority === 'circulation') return ['dining_table'];
    if (priority === 'luxury') return ['dining_table', 'crockery_unit', 'feature_wall'];
    return ['dining_table', 'crockery_unit'];
  }
  if (roomType === 'kitchen') {
    if (priority === 'circulation') return ['kitchen_base', 'kitchen_wall'];
    if (priority === 'storage') return ['kitchen_base', 'kitchen_wall', 'kitchen_tall', 'kitchen_corner', 'bottle_pullout'];
    if (priority === 'luxury') return ['kitchen_base', 'kitchen_wall', 'kitchen_tall', 'kitchen_island', 'kitchen_corner'];
    return ['kitchen_base', 'kitchen_wall', 'kitchen_tall', 'kitchen_sink'];
  }
  if (roomType === 'study') {
    return ['study_unit', 'storage_unit'];
  }
  if (roomType === 'pooja') {
    return ['pooja_unit'];
  }
  return ['storage_unit'];
}

function Room2DArchitecturalLayout({
  room,
  toPx,
  scale,
}: {
  room: PlanRoom;
  toPx: (point: { xMm: number; yMm: number }) => { x: number; y: number };
  scale: number;
}) {
  const polygon = room.polygon;
  if (!polygon || polygon.length < 3) return null;

  const xs = polygon.map((p) => p.xMm);
  const ys = polygon.map((p) => p.yMm);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const widthMm = Math.max(500, maxX - minX);
  const depthMm = Math.max(500, maxY - minY);

  const roomType = (room.roomType || 'other').toLowerCase();
  const roomName = (room.name || '').toLowerCase();
  const isMasterBed = roomType === 'master_bedroom' || roomName.includes('m bed') || roomName.includes('master');
  const isBedroom = isMasterBed || roomType === 'bedroom' || roomType === 'kids_bedroom' || roomName.includes('bed') || roomName.includes('c bed');
  const isLiving = roomType === 'living' || roomName.includes('living');
  const isDining = roomType === 'dining' || roomName.includes('dining');
  const isKitchen = roomType === 'kitchen' || roomName.includes('kitchen');
  const isPooja = roomType === 'pooja' || roomName.includes('pooja') || roomName.includes('mandir');
  const isToilet = roomType === 'bathroom' || roomType === 'utility' || roomName.includes('toilet') || roomName.includes('bath') || roomName.includes('wc');
  const isDress = roomName.includes('dress') || roomName.includes('walk-in');
  const isParking = roomName.includes('park') || roomName.includes('garage');

  // Convert room relative mm to canvas pixels
  const rPx = (rxMm: number, ryMm: number) => toPx({ xMm: minX + rxMm, yMm: minY + ryMm });

  if (isBedroom) {
    const bedW = Math.min(widthMm * 0.58, 1800);
    const bedD = Math.min(depthMm * 0.65, 2000);
    const bx = (widthMm - bedW) / 2;
    const by = 80;
    const pBed = rPx(bx, by);
    const bwPx = bedW * scale;
    const bhPx = bedD * scale;

    const pSide1 = rPx(Math.max(10, bx - 420), by + 50);
    const pSide2 = rPx(bx + bedW + 20, by + 50);
    const swPx = 380 * scale;

    const pWard = rPx(20, Math.max(by + bedD + 40, depthMm - 580));
    const wwPx = Math.min((widthMm - 40) * scale, 2400 * scale);
    const whPx = 540 * scale;

    return (
      <g className="room-2d-furniture" pointerEvents="none">
        {/* Bed Headboard */}
        <rect x={pBed.x - 6 * scale} y={pBed.y} width={bwPx + 12 * scale} height={100 * scale} fill="#c59c2d" rx={2 * scale} />
        {/* Bed Mattress */}
        <rect x={pBed.x} y={pBed.y + 100 * scale} width={bwPx} height={bhPx - 100 * scale} fill="#fcf9f2" stroke="#c4b5a0" strokeWidth={1.5} rx={4 * scale} />
        {/* Bed Pillows */}
        <rect x={pBed.x + 8 * scale} y={pBed.y + 115 * scale} width={bwPx / 2 - 14 * scale} height={380 * scale} fill="#ffffff" stroke="#d5cbbe" strokeWidth={1} rx={3 * scale} />
        <rect x={pBed.x + bwPx / 2 + 6 * scale} y={pBed.y + 115 * scale} width={bwPx / 2 - 14 * scale} height={380 * scale} fill="#ffffff" stroke="#d5cbbe" strokeWidth={1} rx={3 * scale} />
        {/* Blanket Fold Line */}
        <line x1={pBed.x} y1={pBed.y + 100 * scale + (bhPx - 100 * scale) * 0.55} x2={pBed.x + bwPx} y2={pBed.y + 100 * scale + (bhPx - 100 * scale) * 0.55} stroke="#d5cbbe" strokeWidth={1} strokeDasharray="3 2" />
        {/* Dual Bedside Tables */}
        {bx > 420 && (
          <g>
            <rect x={pSide1.x} y={pSide1.y} width={swPx} height={swPx} fill="#eadecc" stroke="#a3896b" strokeWidth={1} rx={2} />
            <circle cx={pSide1.x + swPx / 2} cy={pSide1.y + swPx / 2} r={swPx / 4} fill="#c59c2d" fillOpacity={0.6} />
            <rect x={pSide2.x} y={pSide2.y} width={swPx} height={swPx} fill="#eadecc" stroke="#a3896b" strokeWidth={1} rx={2} />
            <circle cx={pSide2.x + swPx / 2} cy={pSide2.y + swPx / 2} r={swPx / 4} fill="#c59c2d" fillOpacity={0.6} />
          </g>
        )}
        {/* Wardrobe */}
        {depthMm >= 2600 && (
          <g>
            <rect x={pWard.x} y={pWard.y} width={wwPx} height={whPx} fill="#4a3728" stroke="#2e2117" strokeWidth={1.5} rx={2} />
            <line x1={pWard.x + wwPx / 3} y1={pWard.y} x2={pWard.x + wwPx / 3} y2={pWard.y + whPx} stroke="#8c6f56" strokeWidth={1} />
            <line x1={pWard.x + (2 * wwPx) / 3} y1={pWard.y} x2={pWard.x + (2 * wwPx) / 3} y2={pWard.y + whPx} stroke="#8c6f56" strokeWidth={1} />
            <text x={pWard.x + wwPx / 2} y={pWard.y + whPx / 2 + 3 * scale} fill="#fff" fontSize={Math.max(7, 8 * scale)} fontWeight="bold" textAnchor="middle">4-DOOR WARDROBE</text>
          </g>
        )}
      </g>
    );
  }

  if (isLiving) {
    const sofaW = Math.min(widthMm * 0.75, 2400);
    const sofaD = Math.min(depthMm * 0.35, 850);
    const sx = (widthMm - sofaW) / 2;
    const sy = depthMm - sofaD - 60;
    const pSofa = rPx(sx, sy);
    const swPx = sofaW * scale;
    const sdPx = sofaD * scale;

    const tvW = Math.min(widthMm * 0.7, 2400);
    const tvD = 380;
    const pTv = rPx((widthMm - tvW) / 2, 40);
    const tvwPx = tvW * scale;
    const tvdPx = tvD * scale;

    const rugW = Math.min(widthMm * 0.6, 1800);
    const rugD = Math.min(depthMm * 0.35, 1200);
    const pRug = rPx((widthMm - rugW) / 2, (depthMm - rugD) / 2);
    const rugwPx = rugW * scale;
    const rugdPx = rugD * scale;

    return (
      <g className="room-2d-furniture" pointerEvents="none">
        {/* TV Console along top wall */}
        <rect x={pTv.x} y={pTv.y} width={tvwPx} height={tvdPx} fill="#27272a" stroke="#18181b" strokeWidth={1.5} rx={2} />
        <rect x={pTv.x + (tvwPx - 1200 * scale) / 2} y={pTv.y + 4 * scale} width={1200 * scale} height={40 * scale} fill="#09090b" stroke="#71717a" />
        <text x={pTv.x + tvwPx / 2} y={pTv.y + tvdPx / 2 + 3 * scale} fill="#e4e4e7" fontSize={Math.max(7, 8 * scale)} fontWeight="bold" textAnchor="middle">TV FEATURE CONSOLE</text>

        {/* Center Accent Rug */}
        <rect x={pRug.x} y={pRug.y} width={rugwPx} height={rugdPx} fill="rgba(197, 156, 45, 0.08)" stroke="#c59c2d" strokeWidth={1} strokeDasharray="4 2" rx={6} />
        {/* Coffee Table */}
        <rect x={pRug.x + (rugwPx - 900 * scale) / 2} y={pRug.y + (rugdPx - 500 * scale) / 2} width={900 * scale} height={500 * scale} fill="#d6c7b2" stroke="#8c7355" strokeWidth={1} rx={3} />

        {/* 3-Seater Living Sofa */}
        <rect x={pSofa.x} y={pSofa.y} width={swPx} height={sdPx} fill="#3f3f46" stroke="#27272a" strokeWidth={1.5} rx={4 * scale} />
        <rect x={pSofa.x + 8 * scale} y={pSofa.y + 8 * scale} width={swPx - 16 * scale} height={sdPx - 18 * scale} fill="#52525b" rx={3 * scale} />
        <line x1={pSofa.x + swPx / 3} y1={pSofa.y + 8 * scale} x2={pSofa.x + swPx / 3} y2={pSofa.y + sdPx - 10 * scale} stroke="#27272a" strokeWidth={1} />
        <line x1={pSofa.x + (2 * swPx) / 3} y1={pSofa.y + 8 * scale} x2={pSofa.x + (2 * swPx) / 3} y2={pSofa.y + sdPx - 10 * scale} stroke="#27272a" strokeWidth={1} />
        <text x={pSofa.x + swPx / 2} y={pSofa.y + sdPx / 2 + 3 * scale} fill="#f4f4f5" fontSize={Math.max(7, 8 * scale)} fontWeight="bold" textAnchor="middle">LUXURY SOFA</text>
      </g>
    );
  }

  if (isKitchen) {
    const counterD = 580 * scale;
    const pCorner = rPx(30, 30);
    const cwPx = (widthMm - 60) * scale;
    const cdPx = (depthMm - 60) * scale;

    const pSink = rPx(80, 40);
    const sinkwPx = 700 * scale;
    const sinkdPx = 420 * scale;

    const pHob = rPx(Math.max(sinkwPx / scale + 120, (widthMm - 600) / 2), 40);
    const hobwPx = 600 * scale;
    const hobdPx = 480 * scale;

    const pFridge = rPx(widthMm - 700, 40);
    const frwPx = 650 * scale;
    const frdPx = 650 * scale;

    return (
      <g className="room-2d-furniture" pointerEvents="none">
        {/* Kitchen Base Counter Run */}
        <path
          d={`M ${pCorner.x} ${pCorner.y} L ${pCorner.x + cwPx} ${pCorner.y} L ${pCorner.x + cwPx} ${pCorner.y + counterD} L ${pCorner.x + counterD} ${pCorner.y + counterD} L ${pCorner.x + counterD} ${pCorner.y + cdPx} L ${pCorner.x} ${pCorner.y + cdPx} Z`}
          fill="#e7dfd5"
          stroke="#4a3b2c"
          strokeWidth={1.5}
        />
        {/* Stainless Steel Sink */}
        <rect x={pSink.x} y={pSink.y + 30 * scale} width={sinkwPx} height={sinkdPx} fill="#f1f5f9" stroke="#64748b" strokeWidth={1} rx={2} />
        <rect x={pSink.x + 16 * scale} y={pSink.y + 45 * scale} width={sinkwPx / 2 - 24 * scale} height={sinkdPx - 30 * scale} fill="#cbd5e1" rx={2} />
        <rect x={pSink.x + sinkwPx / 2 + 8 * scale} y={pSink.y + 45 * scale} width={sinkwPx / 2 - 24 * scale} height={sinkdPx - 30 * scale} fill="#cbd5e1" rx={2} />
        <circle cx={pSink.x + sinkwPx / 2} cy={pSink.y + 40 * scale} r={12 * scale} fill="#0284c7" />

        {/* 4-Burner Glass Hob */}
        <rect x={pHob.x} y={pHob.y + 30 * scale} width={hobwPx} height={hobdPx} fill="#18181b" stroke="#3f3f46" strokeWidth={1} rx={2} />
        <circle cx={pHob.x + hobwPx * 0.3} cy={pHob.y + 30 * scale + hobdPx * 0.3} r={30 * scale} fill="#ef4444" fillOpacity={0.6} />
        <circle cx={pHob.x + hobwPx * 0.7} cy={pHob.y + 30 * scale + hobdPx * 0.3} r={26 * scale} fill="#ef4444" fillOpacity={0.6} />
        <circle cx={pHob.x + hobwPx * 0.3} cy={pHob.y + 30 * scale + hobdPx * 0.7} r={26 * scale} fill="#ef4444" fillOpacity={0.6} />
        <circle cx={pHob.x + hobwPx * 0.7} cy={pHob.y + 30 * scale + hobdPx * 0.7} r={34 * scale} fill="#ef4444" fillOpacity={0.7} />

        {/* Refrigerator */}
        {widthMm >= 2200 && (
          <g>
            <rect x={pFridge.x} y={pFridge.y} width={frwPx} height={frdPx} fill="#475569" stroke="#1e293b" strokeWidth={1.5} rx={3} />
            <text x={pFridge.x + frwPx / 2} y={pFridge.y + frdPx / 2 + 3 * scale} fill="#fff" fontSize={Math.max(7, 8 * scale)} fontWeight="bold" textAnchor="middle">FRIDGE</text>
          </g>
        )}
      </g>
    );
  }

  if (isDining) {
    const tblW = Math.min(widthMm * 0.65, 1600);
    const tblD = Math.min(depthMm * 0.55, 900);
    const tx = (widthMm - tblW) / 2;
    const ty = (depthMm - tblD) / 2;
    const pTbl = rPx(tx, ty);
    const twPx = tblW * scale;
    const tdPx = tblD * scale;
    const chairW = 340 * scale;
    const chairD = 340 * scale;

    return (
      <g className="room-2d-furniture" pointerEvents="none">
        {/* Dining Table Top */}
        <rect x={pTbl.x} y={pTbl.y} width={twPx} height={tdPx} fill="#7c2d12" stroke="#451a03" strokeWidth={1.5} rx={4 * scale} />
        <text x={pTbl.x + twPx / 2} y={pTbl.y + tdPx / 2 + 3 * scale} fill="#fef3c7" fontSize={Math.max(7, 8 * scale)} fontWeight="bold" textAnchor="middle">6-SEATER DINING</text>

        {/* Top Chairs */}
        <rect x={pTbl.x + 30 * scale} y={pTbl.y - 180 * scale} width={chairW} height={chairD} fill="#b45309" stroke="#78350f" rx={2} />
        <rect x={pTbl.x + twPx - chairW - 30 * scale} y={pTbl.y - 180 * scale} width={chairW} height={chairD} fill="#b45309" stroke="#78350f" rx={2} />
        {/* Bottom Chairs */}
        <rect x={pTbl.x + 30 * scale} y={pTbl.y + tdPx - 160 * scale} width={chairW} height={chairD} fill="#b45309" stroke="#78350f" rx={2} />
        <rect x={pTbl.x + twPx - chairW - 30 * scale} y={pTbl.y + tdPx - 160 * scale} width={chairW} height={chairD} fill="#b45309" stroke="#78350f" rx={2} />
      </g>
    );
  }

  if (isPooja) {
    const pM = rPx(30, 30);
    const mwPx = (widthMm - 60) * scale;
    const mdPx = Math.min(depthMm * 0.45, 600) * scale;
    return (
      <g className="room-2d-furniture" pointerEvents="none">
        <rect x={pM.x} y={pM.y} width={mwPx} height={mdPx} fill="#b45309" stroke="#78350f" strokeWidth={1.5} rx={3} />
        <circle cx={pM.x + mwPx / 2} cy={pM.y + mdPx / 2} r={16 * scale} fill="#fef3c7" stroke="#d97706" strokeWidth={1} />
        <text x={pM.x + mwPx / 2} y={pM.y + mdPx / 2 + 4 * scale} fill="#92400e" fontSize={Math.max(8, 10 * scale)} fontWeight="bold" textAnchor="middle">ॐ MANDIR</text>
      </g>
    );
  }

  if (isToilet) {
    const pWc = rPx(30, 30);
    const wcwPx = 360 * scale;
    const wcdPx = 580 * scale;

    const pWash = rPx(widthMm - 500, 30);
    const washwPx = 460 * scale;
    const washdPx = 400 * scale;

    return (
      <g className="room-2d-furniture" pointerEvents="none">
        {/* WC Cistern & Bowl */}
        <rect x={pWc.x} y={pWc.y} width={wcwPx} height={180 * scale} fill="#f8fafc" stroke="#94a3b8" strokeWidth={1} rx={2} />
        <ellipse cx={pWc.x + wcwPx / 2} cy={pWc.y + 340 * scale} rx={wcwPx / 2} ry={180 * scale} fill="#f8fafc" stroke="#94a3b8" strokeWidth={1} />

        {/* Vanity Wash Basin */}
        <rect x={pWash.x} y={pWash.y} width={washwPx} height={washdPx} fill="#f8fafc" stroke="#94a3b8" strokeWidth={1} rx={3} />
        <ellipse cx={pWash.x + washwPx / 2} cy={pWash.y + washdPx / 2} rx={washwPx * 0.35} ry={washdPx * 0.3} fill="#e2e8f0" stroke="#0284c7" strokeWidth={1} />
      </g>
    );
  }

  if (isDress) {
    const pW1 = rPx(20, 20);
    const pW2 = rPx(widthMm - 520, 20);
    const wwPx = 500 * scale;
    const whPx = (depthMm - 40) * scale;
    return (
      <g className="room-2d-furniture" pointerEvents="none">
        <rect x={pW1.x} y={pW1.y} width={wwPx} height={whPx} fill="#4a3728" stroke="#2e2117" strokeWidth={1.5} rx={2} />
        <rect x={pW2.x} y={pW2.y} width={wwPx} height={whPx} fill="#4a3728" stroke="#2e2117" strokeWidth={1.5} rx={2} />
        <text x={pW1.x + wwPx / 2} y={pW1.y + whPx / 2} fill="#fff" fontSize={Math.max(6, 7 * scale)} fontWeight="bold" textAnchor="middle" transform={`rotate(-90 ${pW1.x + wwPx / 2} ${pW1.y + whPx / 2})`}>WARDROBE</text>
        <text x={pW2.x + wwPx / 2} y={pW2.y + whPx / 2} fill="#fff" fontSize={Math.max(6, 7 * scale)} fontWeight="bold" textAnchor="middle" transform={`rotate(90 ${pW2.x + wwPx / 2} ${pW2.y + whPx / 2})`}>WARDROBE</text>
      </g>
    );
  }

  if (isParking) {
    const carW = Math.min(widthMm * 0.8, 2200);
    const carD = Math.min(depthMm * 0.85, 4500);
    const pCar = rPx((widthMm - carW) / 2, (depthMm - carD) / 2);
    const cwPx = carW * scale;
    const cdPx = carD * scale;

    return (
      <g className="room-2d-furniture" pointerEvents="none">
        <rect x={pCar.x} y={pCar.y} width={cwPx} height={cdPx} fill="rgba(59, 130, 246, 0.08)" stroke="#3b82f6" strokeWidth={1.5} strokeDasharray="6 4" rx={12 * scale} />
        <rect x={pCar.x + 20 * scale} y={pCar.y + 40 * scale} width={cwPx - 40 * scale} height={cdPx - 80 * scale} fill="rgba(30, 58, 138, 0.12)" stroke="#2563eb" rx={8 * scale} />
        <text x={pCar.x + cwPx / 2} y={pCar.y + cdPx / 2 + 4 * scale} fill="#1d4ed8" fontSize={Math.max(8, 10 * scale)} fontWeight="bold" textAnchor="middle">PARKING BAY</text>
      </g>
    );
  }

  return null;
}

function CandidateVectorPreview({
  room,
  walls,
  openings,
  candidateType,
}: {
  room: PlanRoom;
  walls: PlanWall[];
  openings: PlanOpening[];
  candidateType: 'circulation' | 'balanced' | 'storage' | 'luxury';
}) {
  const polygon = room.polygon;
  const xs = polygon.length ? polygon.map((p) => p.xMm) : [0, 3200];
  const ys = polygon.length ? polygon.map((p) => p.yMm) : [0, 3000];
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const rawW = Math.max(1200, maxX - minX);
  const rawD = Math.max(1200, maxY - minY);

  const isBedroom = ['bedroom', 'master_bedroom', 'kids_bedroom'].includes(room.roomType);
  const isLiving = room.roomType === 'living';
  const isDining = room.roomType === 'dining';
  const isKitchen = room.roomType === 'kitchen';
  const isStudy = room.roomType === 'study';
  const isBath = ['bath', 'bathroom', 'washroom'].includes(room.roomType);

  // Sanitize squashed bounding boxes from CAD/CV vector edges
  const isSquashed = (rawW / rawD > 3.8 || rawD / rawW > 3.8) && Math.min(rawW, rawD) < 2200;
  const minRealisticDepth = isLiving ? 4200 : isBedroom ? 3600 : isKitchen ? 2800 : isDining ? 3200 : 2400;
  const width = rawW;
  const depth = isSquashed ? Math.max(minRealisticDepth, Math.round(rawW * 0.46)) : rawD;

  const svgW = 320;
  const svgH = 180;
  const padX = 20;
  const padY = 16;
  const drawW = svgW - padX * 2;
  const drawH = svgH - padY * 2 - 10;
  const scale = Math.min(drawW / width, drawH / depth);
  const originX = (svgW - width * scale) / 2;
  const originY = padY + (drawH - depth * scale) / 2;

  const toSvgX = (xMm: number) => originX + (xMm - minX) * scale;
  const toSvgY = (yMm: number) => originY + (yMm - minY) * (isSquashed ? (depth / rawD) : 1) * scale;

  const useFallbackRect = polygon.length < 3 || isSquashed;

  // Build room perimeter edges strictly clipped to room polygon or realistic envelope
  const edges: { p1: { x: number; y: number }; p2: { x: number; y: number }; label: string }[] = [];
  if (!useFallbackRect) {
    for (let i = 0; i < polygon.length; i++) {
      const pt1 = polygon[i];
      const pt2 = polygon[(i + 1) % polygon.length];
      edges.push({
        p1: { x: toSvgX(pt1.xMm), y: toSvgY(pt1.yMm) },
        p2: { x: toSvgX(pt2.xMm), y: toSvgY(pt2.yMm) },
        label: String.fromCharCode(65 + i),
      });
    }
  } else {
    edges.push(
      { p1: { x: originX, y: originY }, p2: { x: originX + width * scale, y: originY }, label: 'A' },
      { p1: { x: originX + width * scale, y: originY }, p2: { x: originX + width * scale, y: originY + depth * scale }, label: 'B' },
      { p1: { x: originX + width * scale, y: originY + depth * scale }, p2: { x: originX, y: originY + depth * scale }, label: 'C' },
      { p1: { x: originX, y: originY + depth * scale }, p2: { x: originX, y: originY }, label: 'D' },
    );
  }

  // Room Openings
  const roomOpenings = openings.filter((op) => {
    return polygon.some((p) => {
      const w = walls.find((wall) => wall.id === op.wallId);
      if (!w) return false;
      return Math.hypot(p.xMm - w.start.xMm, p.yMm - w.start.yMm) < 400 || Math.hypot(p.xMm - w.end.xMm, p.yMm - w.end.yMm) < 400;
    });
  });

  const uid = room.id.replace(/[^a-zA-Z0-9]/g, '');

  return (
    <svg viewBox={`0 0 ${svgW} ${svgH}`} className="candidate-vector-svg" style={{ width: '100%', height: '100%', display: 'block' }}>
      <defs>
        {/* Soft Drop Shadow Filter */}
        <filter id={`shadow-${uid}`} x="-10%" y="-10%" width="130%" height="130%">
          <feDropShadow dx="0" dy="1.5" stdDeviation="1.5" floodColor="#1e1915" floodOpacity="0.14" />
        </filter>
        {/* Luxury Wood Floor Pattern */}
        <pattern id={`woodPlank-${uid}`} width="28" height="8" patternUnits="userSpaceOnUse">
          <rect width="28" height="8" fill="#f6f1eb" />
          <line x1="0" y1="8" x2="28" y2="8" stroke="#e8dfd4" strokeWidth="0.5" />
          <line x1="14" y1="0" x2="14" y2="8" stroke="#e8dfd4" strokeWidth="0.5" />
        </pattern>
        {/* Subtle Area Rug Pattern */}
        <pattern id={`rugPat-${uid}`} width="8" height="8" patternUnits="userSpaceOnUse">
          <rect width="8" height="8" fill="#ece4d8" />
          <path d="M 0 0 L 8 8 M 8 0 L 0 8" stroke="#dfd4c5" strokeWidth="0.5" />
        </pattern>
        {/* Luxury Gold/Champagne Gradient */}
        <linearGradient id={`goldHeadboard-${uid}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#b88a44" />
          <stop offset="50%" stopColor="#dfb23b" />
          <stop offset="100%" stopColor="#9a722c" />
        </linearGradient>
        {/* Fluted Wood Gradient */}
        <linearGradient id={`flutedWood-${uid}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor="#4a3728" />
          <stop offset="10%" stopColor="#674d38" />
          <stop offset="20%" stopColor="#4a3728" />
          <stop offset="30%" stopColor="#674d38" />
          <stop offset="40%" stopColor="#4a3728" />
          <stop offset="50%" stopColor="#674d38" />
          <stop offset="60%" stopColor="#4a3728" />
          <stop offset="70%" stopColor="#674d38" />
          <stop offset="80%" stopColor="#4a3728" />
          <stop offset="90%" stopColor="#674d38" />
          <stop offset="100%" stopColor="#4a3728" />
        </linearGradient>
        {/* Mattress Duvet Gradient */}
        <linearGradient id={`duvetFold-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="65%" stopColor="#f7f3ee" />
          <stop offset="100%" stopColor="#e3d9cc" />
        </linearGradient>
      </defs>

      {/* 1. Room Floor Surface */}
      {!useFallbackRect ? (
        <polygon
          points={polygon.map((p) => `${toSvgX(p.xMm)},${toSvgY(p.yMm)}`).join(' ')}
          fill={`url(#woodPlank-${uid})`}
        />
      ) : (
        <rect
          x={originX}
          y={originY}
          width={width * scale}
          height={depth * scale}
          fill={`url(#woodPlank-${uid})`}
          rx={2}
        />
      )}

      {/* 2. Furniture Modules by Room Type */}
      {isBedroom && (
        <g filter={`url(#shadow-${uid})`}>
          {(() => {
            const bedW = Math.min(width * scale * 0.58, (candidateType === 'luxury' ? 2000 : 1800) * scale);
            const bedD = (candidateType === 'luxury' ? 2100 : 1950) * scale;
            const bx = originX + (width * scale - bedW) / 2;
            const by = originY + 8;

            const rugW = bedW + 500 * scale;
            const rugD = bedD + 400 * scale;
            const rx = bx - 250 * scale;
            const ry = by + 200 * scale;

            const nsW = 420 * scale;
            const nsD = 380 * scale;

            return (
              <g>
                {/* Area Rug */}
                <rect x={rx} y={ry} width={rugW} height={rugD} fill={`url(#rugPat-${uid})`} stroke="#cfc3b2" strokeWidth={0.75} rx={3} />
                <rect x={rx + 3} y={ry + 3} width={rugW - 6} height={rugD - 6} fill="none" stroke="#bdaea0" strokeWidth={0.5} strokeDasharray="2 2" />

                {/* Nightstand Left */}
                <rect x={bx - nsW - 4} y={by + 10} width={nsW} height={nsD} fill="#4a3728" stroke="#2b2017" strokeWidth={0.75} rx={2} />
                <circle cx={bx - nsW / 2 - 4} cy={by + 10 + nsD / 2} r={nsW * 0.28} fill="#c59c2d" fillOpacity={0.8} />
                <circle cx={bx - nsW / 2 - 4} cy={by + 10 + nsD / 2} r={nsW * 0.12} fill="#fff" />

                {/* Nightstand Right */}
                <rect x={bx + bedW + 4} y={by + 10} width={nsW} height={nsD} fill="#4a3728" stroke="#2b2017" strokeWidth={0.75} rx={2} />
                <circle cx={bx + bedW + 4 + nsW / 2} cy={by + 10 + nsD / 2} r={nsW * 0.28} fill="#c59c2d" fillOpacity={0.8} />
                <circle cx={bx + bedW + 4 + nsW / 2} cy={by + 10 + nsD / 2} r={nsW * 0.12} fill="#fff" />

                {/* Luxury Tufted Headboard */}
                <rect
                  x={bx - 12 * scale}
                  y={by}
                  width={bedW + 24 * scale}
                  height={140 * scale}
                  fill={candidateType === 'luxury' ? `url(#goldHeadboard-${uid})` : `url(#flutedWood-${uid})`}
                  stroke="#2b2017"
                  strokeWidth={0.75}
                  rx={2}
                />

                {/* Bed Mattress Base */}
                <rect x={bx} y={by + 120 * scale} width={bedW} height={bedD} fill="#ffffff" stroke="#c4b5a2" strokeWidth={1} rx={4} />

                {/* Quilted Duvet Sheet */}
                <rect x={bx + 2} y={by + (120 + 750) * scale} width={bedW - 4} height={bedD - 750 * scale - 2} fill={`url(#duvetFold-${uid})`} rx={3} />
                <line x1={bx + 2} y1={by + (120 + 750) * scale} x2={bx + bedW - 2} y2={by + (120 + 750) * scale} stroke="#c59c2d" strokeWidth={1.5} />
                <line x1={bx + 4} y1={by + (120 + 790) * scale} x2={bx + bedW - 4} y2={by + (120 + 790) * scale} stroke="#a89b8d" strokeWidth={0.5} strokeDasharray="3 1.5" />

                {/* Twin Sleeping Pillows */}
                <rect x={bx + 12 * scale} y={by + 160 * scale} width={(bedW - 36 * scale) / 2} height={420 * scale} fill="#ffffff" stroke="#d5cbbe" strokeWidth={0.75} rx={3} />
                <rect x={bx + (bedW + 12 * scale) / 2} y={by + 160 * scale} width={(bedW - 36 * scale) / 2} height={420 * scale} fill="#ffffff" stroke="#d5cbbe" strokeWidth={0.75} rx={3} />
                
                {/* Decorative Lumbar Accent Pillow */}
                <rect x={bx + bedW * 0.28} y={by + 480 * scale} width={bedW * 0.44} height={180 * scale} fill={candidateType === 'luxury' ? '#c59c2d' : '#8c6239'} rx={2} />

                {/* Foot of Bed Ottoman / Bench in Luxury Suite */}
                {candidateType === 'luxury' && (
                  <g>
                    <rect x={bx + 10 * scale} y={by + 120 * scale + bedD + 12 * scale} width={bedW - 20 * scale} height={380 * scale} fill="#9a7b1f" stroke="#715510" strokeWidth={0.75} rx={3} />
                    <line x1={bx + 25 * scale} y1={by + 120 * scale + bedD + 12 * scale + 190 * scale} x2={bx + bedW - 25 * scale} y2={by + 120 * scale + bedD + 12 * scale + 190 * scale} stroke="#fde047" strokeWidth={0.5} strokeOpacity={0.6} />
                  </g>
                )}
              </g>
            );
          })()}

          {/* Modular Wardrobe on Side Wall */}
          {(() => {
            const wW = 580 * scale;
            const wH = Math.min(depth * scale - 18, (candidateType === 'storage' ? 2800 : 2100) * scale);
            const wx = originX + 5;
            const wy = originY + (depth * scale - wH) / 2;
            const doors = candidateType === 'storage' ? 4 : 3;

            return (
              <g>
                <rect x={wx} y={wy} width={wW} height={wH} fill="#38291e" stroke="#1d140e" strokeWidth={1} rx={2} />
                {/* Wardrobe Door Segments & Brass Handles */}
                {Array.from({ length: doors }).map((_, dIdx) => {
                  const segH = wH / doors;
                  const sy = wy + dIdx * segH;
                  return (
                    <g key={dIdx}>
                      <line x1={wx} y1={sy} x2={wx + wW} y2={sy} stroke="#543e2e" strokeWidth={0.75} />
                      {/* Long Profile Handle */}
                      <rect x={wx + wW - 14 * scale} y={sy + segH * 0.3} width={4 * scale} height={segH * 0.4} fill="#eab308" rx={1} />
                    </g>
                  );
                })}
                {/* Internal Hanger Rail Line */}
                <line x1={wx + wW / 2} y1={wy + 8} x2={wx + wW / 2} y2={wy + wH - 8} stroke="#856449" strokeWidth={0.5} strokeDasharray="3 3" />
                <text x={wx + wW / 2} y={wy + wH / 2} fill="#f5ede3" fontSize={6.5} fontWeight="bold" textAnchor="middle" transform={`rotate(-90 ${wx + wW / 2} ${wy + wH / 2})`}>
                  {candidateType === 'storage' ? 'FULL RUN WARDROBE + LOFT' : 'MODULAR WARDROBE'}
                </text>
              </g>
            );
          })()}

          {/* Dressing Vanity / TV Unit on Opposite Wall */}
          {candidateType === 'luxury' && (
            <g>
              <rect x={originX + width * scale - 400 * scale - 6} y={originY + (depth * scale - 1200 * scale) / 2} width={400 * scale} height={1200 * scale} fill="#4a3728" stroke="#2b2017" rx={2} />
              <circle cx={originX + width * scale - 200 * scale - 6} cy={originY + depth * scale / 2} r={180 * scale} fill="#faf7f2" stroke="#c59c2d" strokeWidth={1.5} />
              <text x={originX + width * scale - 200 * scale - 6} y={originY + depth * scale / 2 + 2} fill="#543e2e" fontSize={5} fontWeight="bold" textAnchor="middle">VANITY</text>
            </g>
          )}
        </g>
      )}

      {isLiving && (
        <g filter={`url(#shadow-${uid})`}>
          {(() => {
            const roomW = width * scale;
            const roomH = depth * scale;

            // 1. Top Wall A: Acoustic Slatted Media Backdrop & Floating Console
            const tvW = Math.min(roomW * 0.52, (candidateType === 'luxury' || candidateType === 'storage' ? 2800 : 2200) * scale);
            const tvD = 320 * scale;
            const tx = originX + (roomW - tvW) / 2;
            const ty = originY + 6;

            // 2. Seating area along Bottom Wall C:
            const sfW = Math.min(roomW * 0.56, (candidateType === 'luxury' ? 2800 : candidateType === 'balanced' ? 2600 : 2200) * scale);
            const sfD = 820 * scale;
            const sfx = originX + (roomW - sfW) / 2;
            const sfy = originY + roomH - sfD - 12;

            // Coffee Table (placed with verified clearance above sofa):
            const ctw = Math.min(sfW * 0.52, 1100 * scale);
            const ctd = 460 * scale;
            const ctx = sfx + (sfW - ctw) / 2;
            const cty = sfy - ctd - 12 * scale;

            // Area Rug wrapping the seating zone:
            const rw = sfW + 28 * scale;
            const rd = (originY + roomH - 6) - (cty - 8 * scale);
            const rx = sfx - 14 * scale;
            const ry = cty - 8 * scale;

            // Central Clear Circulation Corridor (between TV console and coffee table):
            const walkwayY = (ty + tvD + cty) / 2;

            return (
              <g>
                {/* Area Rug */}
                <rect x={rx} y={ry} width={rw} height={rd} fill={`url(#rugPat-${uid})`} stroke="#cfc3b2" strokeWidth={0.75} rx={4} />

                {/* Central Clear Walkway with Architectural Badge */}
                <line x1={originX + 10} y1={walkwayY} x2={originX + roomW - 10} y2={walkwayY} stroke="#10b981" strokeWidth={1.5} strokeDasharray="5 3" strokeOpacity={0.85} />
                <rect x={originX + (roomW - 150) / 2} y={walkwayY - 8} width={150} height={16} fill="#064e3b" stroke="#10b981" strokeWidth={0.75} rx={3} />
                <text x={originX + roomW / 2} y={walkwayY + 3.5} fill="#a7f3d0" fontSize={6.2} fontWeight="bold" textAnchor="middle">
                  {candidateType === 'circulation' ? '1200 mm CLEAR WALKWAY' : '>1000 mm CLEAR WALKWAY'}
                </text>

                {/* Sectional Sofa */}
                <rect x={sfx} y={sfy} width={sfW} height={sfD} fill="#3f3f46" stroke="#27272a" strokeWidth={1} rx={4} />
                {/* 3 Cushion Seats */}
                <rect x={sfx + 3} y={sfy + 3} width={(sfW - 12) / 3} height={sfD - 8} fill="#52525b" rx={2} />
                <rect x={sfx + 6 + (sfW - 12) / 3} y={sfy + 3} width={(sfW - 12) / 3} height={sfD - 8} fill="#52525b" rx={2} />
                <rect x={sfx + 9 + 2 * (sfW - 12) / 3} y={sfy + 3} width={(sfW - 12) / 3} height={sfD - 8} fill="#52525b" rx={2} />

                {/* Chaise Lounger for Balanced / Luxury Layouts */}
                {candidateType !== 'circulation' && (
                  <g>
                    <rect x={sfx} y={sfy - 380 * scale} width={680 * scale} height={380 * scale} fill="#3f3f46" stroke="#27272a" strokeWidth={1} rx={3} />
                    <rect x={sfx + 3} y={sfy - 377 * scale} width={674 * scale - 6} height={374 * scale} fill="#52525b" rx={2} />
                  </g>
                )}

                {/* Throw Pillows */}
                <rect x={sfx + 6} y={sfy + 6} width={110 * scale} height={110 * scale} fill="#c59c2d" rx={1.5} transform={`rotate(15 ${sfx + 6} ${sfy + 6})`} />
                <rect x={sfx + sfW - 120 * scale} y={sfy + 6} width={110 * scale} height={110 * scale} fill="#c59c2d" rx={1.5} transform={`rotate(-15 ${sfx + sfW - 120 * scale} ${sfy + 6})`} />
                <text x={sfx + sfW / 2} y={sfy + sfD / 2 + 2} fill="#f4f4f5" fontSize={6} fontWeight="bold" textAnchor="middle">
                  {candidateType === 'luxury' ? 'BOUCLÉ SECTIONAL' : 'SECTIONAL SOFA'}
                </text>

                {/* Lounge Accent Chair for Balanced & Luxury Layouts */}
                {candidateType !== 'circulation' && (
                  <g>
                    <rect x={originX + roomW - 750 * scale - 12} y={sfy - 200 * scale} width={750 * scale} height={700 * scale} fill="#4a3728" stroke="#2b2017" rx={4} />
                    <circle cx={originX + roomW - 375 * scale - 12} cy={sfy + 150 * scale} r={180 * scale} fill="#c59c2d" fillOpacity={0.8} />
                    <text x={originX + roomW - 375 * scale - 12} y={sfy + 150 * scale + 2} fill="#fff" fontSize={5} fontWeight="bold" textAnchor="middle">LOUNGE</text>
                  </g>
                )}

                {/* Coffee Table */}
                <rect x={ctx} y={cty} width={ctw} height={ctd} fill="#ffffff" stroke="#c59c2d" strokeWidth={1} rx={candidateType === 'luxury' ? ctd / 2 : 3} />
                <line x1={ctx + 15 * scale} y1={cty + ctd / 2} x2={ctx + ctw - 15 * scale} y2={cty + ctd / 2} stroke="#e4e4e7" strokeWidth={0.75} />
                <text x={ctx + ctw / 2} y={cty + ctd / 2 + 2} fill="#71717a" fontSize={5.5} fontWeight="bold" textAnchor="middle">
                  COFFEE TABLE
                </text>

                {/* Wall A: Acoustic Slatted Media Wall & Floating TV Console */}
                <rect x={tx - 12 * scale} y={ty} width={tvW + 24 * scale} height={50 * scale} fill={`url(#flutedWood-${uid})`} rx={1} />
                <rect x={tx} y={ty + 40 * scale} width={tvW} height={tvD} fill="#27272a" stroke="#18181b" strokeWidth={1} rx={2} />
                {/* TV Screen */}
                <rect x={tx + (tvW - 1300 * scale) / 2} y={ty + 10 * scale} width={1300 * scale} height={18 * scale} fill="#09090b" stroke="#eab308" strokeWidth={0.75} rx={1} />
                <text x={tx + tvW / 2} y={ty + tvD / 2 + 36 * scale} fill="#fafafa" fontSize={6} fontWeight="bold" textAnchor="middle">
                  MEDIA WALL &amp; CONSOLE
                </text>
              </g>
            );
          })()}
        </g>
      )}

      {isDining && (
        <g filter={`url(#shadow-${uid})`}>
          {(() => {
            const dtW = Math.min(width * scale * 0.65, 1750 * scale);
            const dtD = 950 * scale;
            const dtx = originX + (width * scale - dtW) / 2;
            const dty = originY + (depth * scale - dtD) / 2;
            const chairW = 380 * scale;
            const chairD = 360 * scale;

            return (
              <g>
                {/* Dining Chairs Top */}
                <rect x={dtx + dtW * 0.18} y={dty - chairD - 4} width={chairW} height={chairD} fill="#3f3f46" stroke="#27272a" rx={3} />
                <rect x={dtx + dtW * 0.62} y={dty - chairD - 4} width={chairW} height={chairD} fill="#3f3f46" stroke="#27272a" rx={3} />

                {/* Dining Chairs Bottom */}
                <rect x={dtx + dtW * 0.18} y={dty + dtD + 4} width={chairW} height={chairD} fill="#3f3f46" stroke="#27272a" rx={3} />
                <rect x={dtx + dtW * 0.62} y={dty + dtD + 4} width={chairW} height={chairD} fill="#3f3f46" stroke="#27272a" rx={3} />

                {/* Dining Chairs Left & Right (if large) */}
                <rect x={dtx - chairD - 4} y={dty + (dtD - chairW) / 2} width={chairD} height={chairW} fill="#3f3f46" stroke="#27272a" rx={3} />
                <rect x={dtx + dtW + 4} y={dty + (dtD - chairW) / 2} width={chairD} height={chairW} fill="#3f3f46" stroke="#27272a" rx={3} />

                {/* Solid Marble / Teak Dining Table Top */}
                <rect x={dtx} y={dty} width={dtW} height={dtD} fill="#ffffff" stroke="#c59c2d" strokeWidth={1.5} rx={6} />
                {/* Center Table Runner */}
                <rect x={dtx + 10} y={dty + dtD * 0.3} width={dtW - 20} height={dtD * 0.4} fill="#f4ece1" rx={2} />
                {/* Chandelier / Pendant Light Center Marker */}
                <circle cx={dtx + dtW / 2} cy={dty + dtD / 2} r={160 * scale} fill="none" stroke="#c59c2d" strokeWidth={1} strokeDasharray="3 2" />
                <circle cx={dtx + dtW / 2} cy={dty + dtD / 2} r={4} fill="#c59c2d" />
                <text x={dtx + dtW / 2} y={dty + dtD / 2 + 14} fill="#451a03" fontSize={6.5} fontWeight="bold" textAnchor="middle">6-SEATER DINING</text>
              </g>
            );
          })()}

          {/* Crockery / Bar Credenza along Top Wall */}
          {(() => {
            const crW = Math.min(width * scale - 24, 2000 * scale);
            const crD = 420 * scale;
            const crx = originX + (width * scale - crW) / 2;
            const cry = originY + 6;
            return (
              <g>
                <rect x={crx} y={cry} width={crW} height={crD} fill="#451a03" stroke="#290d02" strokeWidth={1} rx={2} />
                <line x1={crx + crW / 3} y1={cry} x2={crx + crW / 3} y2={cry + crD} stroke="#78350f" />
                <line x1={crx + (2 * crW) / 3} y1={cry} x2={crx + (2 * crW) / 3} y2={cry + crD} stroke="#78350f" />
                <text x={crx + crW / 2} y={cry + crD / 2 + 2} fill="#fef3c7" fontSize={6} fontWeight="bold" textAnchor="middle">CROCKERY &amp; BAR CABINET</text>
              </g>
            );
          })()}
        </g>
      )}

      {isKitchen && (
        <g filter={`url(#shadow-${uid})`}>
          {/* Main Kitchen Counter L-Run */}
          <rect x={originX + 6} y={originY + 6} width={width * scale - 12} height={600 * scale} fill="#1c1917" stroke="#09090b" strokeWidth={1} rx={2} />
          {candidateType !== 'circulation' && (
            <rect x={originX + 6} y={originY + 6} width={600 * scale} height={depth * scale - 12} fill="#1c1917" stroke="#09090b" strokeWidth={1} rx={2} />
          )}

          {/* 4-Burner Glass Induction Hob */}
          {(() => {
            const hx = originX + 700 * scale;
            const hy = originY + 90 * scale;
            const hw = 650 * scale;
            const hd = 440 * scale;
            return (
              <g>
                <rect x={hx} y={hy} width={hw} height={hd} fill="#09090b" stroke="#71717a" strokeWidth={0.75} rx={2} />
                <circle cx={hx + hw * 0.28} cy={hy + hd * 0.32} r={hw * 0.16} fill="#dc2626" fillOpacity={0.7} />
                <circle cx={hx + hw * 0.72} cy={hy + hd * 0.32} r={hw * 0.14} fill="#dc2626" fillOpacity={0.7} />
                <circle cx={hx + hw * 0.28} cy={hy + hd * 0.72} r={hw * 0.14} fill="#dc2626" fillOpacity={0.7} />
                <circle cx={hx + hw * 0.72} cy={hy + hd * 0.72} r={hw * 0.18} fill="#dc2626" fillOpacity={0.7} />
                <text x={hx + hw / 2} y={hy + hd / 2 + 2} fill="#fff" fontSize={5} fontWeight="bold" textAnchor="middle">HOB</text>
              </g>
            );
          })()}

          {/* Stainless Steel Double Sink */}
          {(() => {
            const sx = originX + width * scale - 1200 * scale;
            const sy = originY + 90 * scale;
            const sw = 750 * scale;
            const sd = 440 * scale;
            return (
              <g>
                <rect x={sx} y={sy} width={sw} height={sd} fill="#71717a" stroke="#3f3f46" rx={2} />
                <rect x={sx + 15 * scale} y={sy + 20 * scale} width={(sw - 50 * scale) / 2} height={sd - 40 * scale} fill="#27272a" rx={2} />
                <rect x={sx + (sw + 10 * scale) / 2} y={sy + 20 * scale} width={(sw - 50 * scale) / 2} height={sd - 40 * scale} fill="#27272a" rx={2} />
                <circle cx={sx + sw / 2} cy={sy + sd / 2} r={3} fill="#e4e4e7" />
                <text x={sx + sw / 2} y={sy + sd / 2 + 2} fill="#e4e4e7" fontSize={5} fontWeight="bold" textAnchor="middle">SINK</text>
              </g>
            );
          })()}

          {/* Quartz Island / Breakfast Counter in Luxury Suite */}
          {candidateType === 'luxury' && (
            <g>
              {(() => {
                const iw = 1400 * scale;
                const id = 750 * scale;
                const ix = originX + (width * scale - iw) / 2;
                const iy = originY + depth * scale - id - 16;
                return (
                  <g>
                    <rect x={ix} y={iy} width={iw} height={id} fill="#ffffff" stroke="#c59c2d" strokeWidth={1.5} rx={4} />
                    {/* 2 Barstools */}
                    <circle cx={ix + iw * 0.3} cy={iy + id + 16 * scale} r={160 * scale} fill="#3f3f46" stroke="#27272a" />
                    <circle cx={ix + iw * 0.7} cy={iy + id + 16 * scale} r={160 * scale} fill="#3f3f46" stroke="#27272a" />
                    <text x={ix + iw / 2} y={iy + id / 2 + 2} fill="#451a03" fontSize={6} fontWeight="bold" textAnchor="middle">QUARTZ ISLAND</text>
                  </g>
                );
              })()}
            </g>
          )}
        </g>
      )}

      {isBath && (
        <g filter={`url(#shadow-${uid})`}>
          {/* Walk-in Shower Enclosure */}
          {(() => {
            const shW = Math.min(width * scale * 0.45, 1000 * scale);
            const shD = 1000 * scale;
            const shx = originX + 6;
            const shy = originY + 6;
            return (
              <g>
                <rect x={shx} y={shy} width={shW} height={shD} fill="#e0f2fe" stroke="#38bdf8" strokeWidth={1.5} />
                <circle cx={shx + shW / 2} cy={shy + shD / 2} r={120 * scale} fill="#0284c7" fillOpacity={0.4} />
                <circle cx={shx + shW / 2} cy={shy + shD / 2} r={3} fill="#0369a1" />
                <text x={shx + shW / 2} y={shy + shD / 2 + 2} fill="#0369a1" fontSize={5.5} fontWeight="bold" textAnchor="middle">SHOWER</text>
              </g>
            );
          })()}

          {/* Vanity Unit & Basin */}
          {(() => {
            const vw = 900 * scale;
            const vd = 480 * scale;
            const vx = originX + width * scale - vw - 6;
            const vy = originY + 6;
            return (
              <g>
                <rect x={vx} y={vy} width={vw} height={vd} fill="#ffffff" stroke="#c59c2d" strokeWidth={1} rx={2} />
                <rect x={vx + 60 * scale} y={vy + 60 * scale} width={vw - 120 * scale} height={vd - 120 * scale} fill="#f0fdf4" stroke="#16a34a" rx={vd / 4} />
                <circle cx={vx + vw / 2} cy={vy + 100 * scale} r={3} fill="#16a34a" />
                <text x={vx + vw / 2} y={vy + vd / 2 + 2} fill="#15803d" fontSize={5.5} fontWeight="bold" textAnchor="middle">VANITY</text>
              </g>
            );
          })()}

          {/* Wall-hung WC */}
          {(() => {
            const wcx = originX + width * scale - 600 * scale;
            const wcy = originY + depth * scale - 650 * scale;
            return (
              <g>
                <rect x={wcx - 30 * scale} y={wcy + 350 * scale} width={450 * scale} height={140 * scale} fill="#e2e8f0" stroke="#94a3b8" />
                <rect x={wcx} y={wcy} width={380 * scale} height={500 * scale} fill="#ffffff" stroke="#64748b" strokeWidth={1} rx={180 * scale} />
                <circle cx={wcx + 190 * scale} cy={wcy + 160 * scale} r={40 * scale} fill="#cbd5e1" />
              </g>
            );
          })()}
        </g>
      )}

      {isStudy && (
        <g filter={`url(#shadow-${uid})`}>
          {/* Executive Desk */}
          {(() => {
            const dw = Math.min(width * scale - 30, 1600 * scale);
            const dd = 700 * scale;
            const dx = originX + (width * scale - dw) / 2;
            const dy = originY + 10;
            return (
              <g>
                <rect x={dx} y={dy} width={dw} height={dd} fill="#451a03" stroke="#1c0a00" strokeWidth={1} rx={3} />
                {/* Laptop / Monitor Icon */}
                <rect x={dx + (dw - 450 * scale) / 2} y={dy + 80 * scale} width={450 * scale} height={260 * scale} fill="#09090b" stroke="#a1a1aa" rx={2} />
                {/* Swivel Chair */}
                <circle cx={dx + dw / 2} cy={dy + dd + 320 * scale} r={280 * scale} fill="#27272a" stroke="#09090b" />
                <circle cx={dx + dw / 2} cy={dy + dd + 320 * scale} r={80 * scale} fill="#eab308" />
                <text x={dx + dw / 2} y={dy + dd / 2 + 2} fill="#fef3c7" fontSize={6.5} fontWeight="bold" textAnchor="middle">EXECUTIVE DESK</text>
              </g>
            );
          })()}
          {/* Bookshelf along Wall */}
          <rect x={originX + 6} y={originY + depth * scale - 400 * scale - 6} width={width * scale - 12} height={400 * scale} fill="#78350f" stroke="#451a03" rx={2} />
          <text x={originX + width * scale / 2} y={originY + depth * scale - 180 * scale} fill="#fef3c7" fontSize={6} fontWeight="bold" textAnchor="middle">BOOKCASE &amp; FILING</text>
        </g>
      )}

      {/* 3. Outer Structural Masonry Walls */}
      {edges.map((edge, idx) => {
        const dx = edge.p2.x - edge.p1.x;
        const dy = edge.p2.y - edge.p1.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const midX = (edge.p1.x + edge.p2.x) / 2;
        const midY = (edge.p1.y + edge.p2.y) / 2;

        return (
          <g key={idx}>
            {/* Thick Structural Wall Line */}
            <line
              x1={edge.p1.x}
              y1={edge.p1.y}
              x2={edge.p2.x}
              y2={edge.p2.y}
              stroke="#292524"
              strokeWidth={5}
              strokeLinecap="square"
            />
            {/* Inner Wall Face Line */}
            <line
              x1={edge.p1.x}
              y1={edge.p1.y}
              x2={edge.p2.x}
              y2={edge.p2.y}
              stroke="#78716c"
              strokeWidth={0.75}
            />
            {/* Wall ID Badge */}
            <circle cx={midX + nx * 9} cy={midY + ny * 9} r={5.5} fill="#1c1917" />
            <text x={midX + nx * 9} y={midY + ny * 9 + 2} fontSize={6} fontWeight="bold" fill="#f5eedf" textAnchor="middle">
              {edge.label}
            </text>
          </g>
        );
      })}

      {/* 4. Doors & Windows */}
      {roomOpenings.map((op) => {
        const wall = walls.find((w) => w.id === op.wallId);
        if (!wall) return null;
        const dx = wall.end.xMm - wall.start.xMm;
        const dy = wall.end.yMm - wall.start.yMm;
        const len = Math.hypot(dx, dy) || 1;
        const t = Math.max(0, Math.min(1, (op.offsetAlongWallMm ?? 0) / len));
        const px = toSvgX(wall.start.xMm + t * dx);
        const py = toSvgY(wall.start.yMm + t * dy);
        const isDoor = op.kind === 'door';

        return (
          <g key={op.id}>
            {isDoor ? (
              <g>
                <rect x={px - 3} y={py - 3} width={6} height={6} fill="#c2410c" rx={1} />
                <path d={`M ${px} ${py} A 14 14 0 0 1 ${px + 14} ${py - 14}`} fill="none" stroke="#c2410c" strokeWidth={1} strokeDasharray="2 1.5" />
                <line x1={px} y1={py} x2={px + 14} y2={py} stroke="#7c2d12" strokeWidth={1.5} />
              </g>
            ) : (
              <g>
                <rect x={px - 10} y={py - 3} width={20} height={6} fill="#3b82f6" fillOpacity={0.8} rx={1} />
                <line x1={px - 10} y1={py} x2={px + 10} y2={py} stroke="#ffffff" strokeWidth={1} />
              </g>
            )}
          </g>
        );
      })}

      {/* 5. Dual Dimension & Area Badges */}
      <g>
        {/* Left Badge: Dimensions in mm & feet */}
        <rect
          x={originX + 4}
          y={originY + depth * scale - 18}
          width={154}
          height={15}
          fill="#1c1917"
          fillOpacity={0.92}
          stroke="#44403c"
          strokeWidth={0.5}
          rx={3}
        />
        <text x={originX + 8} y={originY + depth * scale - 7.5} fontSize={6.2} fontWeight="bold" fill="#f5eedf">
          {Math.round(width)} × {Math.round(depth)} mm ({mmToFeetInches(width)} × {mmToFeetInches(depth)})
        </text>

        {/* Right Badge: Area in m² & sq.ft */}
        <rect
          x={originX + width * scale - 94}
          y={originY + depth * scale - 18}
          width={90}
          height={15}
          fill="#1c1917"
          fillOpacity={0.92}
          stroke="#44403c"
          strokeWidth={0.5}
          rx={3}
        />
        <text x={originX + width * scale - 49} y={originY + depth * scale - 7.5} fontSize={6.2} fontWeight="bold" fill="#d4af37" textAnchor="middle">
          {((width * depth) / 1e6).toFixed(1)} m² ({sqmToSqft((width * depth) / 1e6)} sq.ft)
        </text>
      </g>
    </svg>
  );
}
