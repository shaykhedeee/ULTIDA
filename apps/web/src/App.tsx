/**
 * App.tsx — Ultida root router and auth orchestrator.
 *
 * Architecture:
 *   <App> manages authentication state only.
 *   Authenticated users see <Shell> + <Routes>.
 *   Unauthenticated users see the sign-in screen.
 *
 * Existing feature components (Brief, Plan, Design, etc.) are preserved
 * and reached through routes.
 */

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Routes, Route, Navigate, useNavigate, useParams, useLocation, Link } from 'react-router-dom';
import { X, Plus, ChevronRight, Mail, Lock, Sparkles, Layers, ShieldCheck, CheckCircle2 } from 'lucide-react';
import { supabase, supabaseConfigured } from './lib/supabase';
import { getApiBase } from './lib/api-base';
import { Shell, DEFAULT_WORKFLOW_STAGES, type WorkflowStageConfig } from './Shell';
import { SCALE_NOT_CONFIRMED_MESSAGE } from './components/plan/plan-calibration';
const ProjectDashboard = lazy(() => import('./features/projects/ProjectDashboard').then((module) => ({ default: module.ProjectDashboard })));
const StudioDashboard = lazy(() => import('./features/dashboard/StudioDashboard').then((module) => ({ default: module.StudioDashboard })));
const CncPatternStudio = lazy(() => import('./features/tools/CncPatternStudio').then((module) => ({ default: module.CncPatternStudio })));
const ModularUnitPlanner = lazy(() => import('./features/tools/ModularUnitPlanner').then((module) => ({ default: module.ModularUnitPlanner })));
const StudioOperations = lazy(() => import('./features/tools/StudioOperations').then((module) => ({ default: module.StudioOperations })));
const AuraChat = lazy(() => import('./features/tools/AuraChat').then((module) => ({ default: module.AuraChat })));
const RenderLauncher = lazy(() => import('./features/tools/RenderLauncher').then((module) => ({ default: module.RenderLauncher })));
const MeasurementConverter = lazy(() => import('./features/tools/MeasurementConverter').then((module) => ({ default: module.MeasurementConverter })));
const RoomBuilder = lazy(() => import('./features/tools/RoomBuilder').then((module) => ({ default: module.RoomBuilder })));
const SketchupCodeStudio = lazy(() => import('./features/tools/SketchupCodeStudio').then((module) => ({ default: module.SketchupCodeStudio })));

// Existing feature components — preserved
import { type ClientBrief, emptyBrief } from './features/project-types';
import { type LayoutConfig } from './components/layout/LayoutConfigWorkspace';
import type { LayoutCandidate } from '@ultida/layout-core';
const BriefWorkspace = lazy(() => import('./components/brief/BriefWorkspace').then((module) => ({ default: module.BriefWorkspace })));
const PlanReviewWorkspace = lazy(() => import('./components/plan/PlanReviewWorkspace').then((module) => ({ default: module.PlanReviewWorkspace })));
const LayoutConfigWorkspace = lazy(() => import('./components/layout/LayoutConfigWorkspace').then((module) => ({ default: module.LayoutConfigWorkspace })));
const DesignFlowWorkspace = lazy(() => import('./components/design/DesignFlowWorkspace').then((module) => ({ default: module.DesignFlowWorkspace })));
const CommercialWorkspace = lazy(() => import('./components/commercial/CommercialWorkspace').then((module) => ({ default: module.CommercialWorkspace })));
const ReferenceLibraryWorkspace = lazy(() => import('./components/library/ReferenceLibraryWorkspace').then((module) => ({ default: module.ReferenceLibraryWorkspace })));
const SpacesWorkspace = lazy(() => import('./features/spaces/SpacesWorkspace').then((module) => ({ default: module.SpacesWorkspace })));
const RoomDesignStudio = lazy(() => import('./features/room-design/RoomDesignStudio').then((module) => ({ default: module.RoomDesignStudio })));
const SceneStudio = lazy(() => import('./features/scene/SceneStudio').then((module) => ({ default: module.SceneStudio })));
const VisualizeStudio = lazy(() => import('./features/visualize/VisualizeStudio').then((module) => ({ default: module.VisualizeStudio })));
const ProductionWorkspace = lazy(() => import('./features/production/ProductionWorkspace').then((module) => ({ default: module.ProductionWorkspace })));
const TeamWorkspace = lazy(() => import('./features/studio/StudioAdminScreens').then((module) => ({ default: module.TeamWorkspace })));
const RulesWorkspace = lazy(() => import('./features/studio/StudioAdminScreens').then((module) => ({ default: module.RulesWorkspace })));
const SettingsWorkspace = lazy(() => import('./features/studio/StudioAdminScreens').then((module) => ({ default: module.SettingsWorkspace })));
const RenderedSpacesLibrary = lazy(() => import('./features/library/RenderedSpacesLibrary').then((module) => ({ default: module.RenderedSpacesLibrary })));
const CutlistStudio = lazy(() => import('./features/tools/CutlistStudio').then((module) => ({ default: module.CutlistStudio })));
const PipelineWorkspace = lazy(() => import('./features/pipeline/PipelineWorkspace').then((module) => ({ default: module.PipelineWorkspace })));

import './intake.css';

// ─── Authenticated project mode ───────────────────────────────────
// Every persisted project action requires a real Supabase session.
const localDemoMode = false;

// ─── Types ────────────────────────────────────────────────────────
type ProviderStatus = { id: string; configured: boolean; operations: string[] };
type LayoutRoomContext = {
  id: string;
  name: string;
  roomType: import('./components/layout/LayoutConfigWorkspace').RoomCategory;
  ceilingHeightMm?: number;
  requirements: Record<string, unknown>;
  dimensions: { lengthMm: number; widthMm: number; heightMm: number } | null;
};

function toLayoutRoomCategory(roomType: unknown): import('./components/layout/LayoutConfigWorkspace').RoomCategory {
  const normalized = String(roomType ?? '').toLowerCase();
  if (normalized === 'kitchen') return 'kitchen';
  if (normalized === 'living') return 'living';
  if (normalized === 'dining' || normalized === 'dining_room') return 'dining';
  if (normalized === 'study' || normalized === 'office') return 'study';
  if (normalized === 'pooja' || normalized === 'prayer') return 'pooja';
  if (normalized === 'utility' || normalized === 'laundry') return 'utility';
  if (normalized === 'foyer' || normalized === 'entry') return 'foyer';
  if (normalized === 'bathroom' || normalized === 'toilet' || normalized === 'washroom') return 'bathroom';
  if (normalized === 'tv_unit' || normalized === 'tv unit' || normalized === 'entertainment') return 'tv_unit';
  if (normalized === 'wardrobe' || normalized === 'storage') return 'wardrobe';
  if (normalized === 'bedroom' || normalized === 'master_bedroom' || normalized === 'kids_bedroom') return 'bedroom';
  return 'other';
}

function inferLayoutCategory(roomType: unknown, requirements: Record<string, unknown>): LayoutRoomContext['roomType'] {
  const direct = toLayoutRoomCategory(roomType);
  if (direct !== 'other') return direct;
  const furniture = Array.isArray(requirements.requiredFurniture) ? requirements.requiredFurniture.map(String) : [];
  if (furniture.some((item) => item.includes('wardrobe'))) return 'wardrobe';
  if (furniture.some((item) => item.includes('tv_unit'))) return 'tv_unit';
  return direct;
}

function roomDimensionsFromPolygon(polygon: unknown, ceilingHeightMm?: number) {
  if (!Array.isArray(polygon)) return null;
  const points = polygon.map((point: any) => ({ x: Number(point?.xMm ?? point?.x), y: Number(point?.yMm ?? point?.y) })).filter((point: { x: number; y: number }) => Number.isFinite(point.x) && Number.isFinite(point.y));
  if (points.length < 3) return null;
  const lengthMm = Math.round(Math.max(...points.map(point => point.x)) - Math.min(...points.map(point => point.x)));
  const widthMm = Math.round(Math.max(...points.map(point => point.y)) - Math.min(...points.map(point => point.y)));
  if (lengthMm <= 0 || widthMm <= 0) return null;
  return { lengthMm, widthMm, heightMm: Math.round(ceilingHeightMm ?? 2700) };
}

// ─── Auth / Sign-in screen ────────────────────────────────────────
function SignInScreen({ onSuccess }: { onSuccess: (email: string) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [message, setMessage] = useState('');
  const [messageKind, setMessageKind] = useState<'error' | 'success'>('error');
  const [busy, setBusy] = useState(false);
  const [canResendConfirmation, setCanResendConfirmation] = useState(false);

  const redirectUrl = typeof window !== 'undefined' && window.location.origin
    ? window.location.origin.replace(/\/$/, '')
    : 'https://ultida.vercel.app';

  useEffect(() => {
    const hash = window.location.hash;
    const search = window.location.search;
    const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : search);

    const errorCode = params.get('error_code');
    const errorDesc = params.get('error_description');
    const messageParam = params.get('message');

    if (errorCode || errorDesc) {
      if (errorCode === 'otp_expired') {
        setMessage('That verification link was already used or has expired. Sign in first. If that fails, send a new confirmation email below.');
        setCanResendConfirmation(true);
      } else {
        setMessage(decodeURIComponent(errorDesc || errorCode || 'Authentication error occurred.'));
      }
      setMessageKind('error');
      window.history.replaceState(null, '', window.location.pathname);
    } else if (messageParam) {
      setMessage(decodeURIComponent(messageParam));
      setMessageKind('success');
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage('');
    setMessageKind('error');

    if (password.length < 8) {
      setMessage('Use a password with at least 8 characters.');
      setBusy(false);
      return;
    }

    if (!supabase || !supabaseConfigured) {
      setMessage('Authentication is not configured for this environment. Configure Supabase before creating or opening projects.');
      setBusy(false);
      return;
    }

    const result = mode === 'signup'
      ? await supabase.auth.signUp({
          email,
          password,
          options: { emailRedirectTo: redirectUrl }
        })
      : await supabase.auth.signInWithPassword({ email, password });

    if (result.error) {
      setMessage(result.error.message);
    } else if (result.data.session?.user.email) {
      onSuccess(result.data.session.user.email);
    } else if (mode === 'signup') {
      setMessage('Account created. Confirm the verification email, then sign in.');
      setMessageKind('success');
    }
    setBusy(false);
  }

  async function resendConfirmation() {
    const normalizedEmail = email.trim();
    if (!normalizedEmail) {
      setMessage('Enter the email address used to create the account, then resend the confirmation email.');
      setMessageKind('error');
      return;
    }
    if (!supabase || !supabaseConfigured) {
      setMessage('Supabase is not configured, so a confirmation email cannot be sent.');
      setMessageKind('error');
      return;
    }

    setBusy(true);
    setMessage('');
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email: normalizedEmail,
      options: { emailRedirectTo: redirectUrl }
    });

    if (error) {
      setMessage(error.message);
      setMessageKind('error');
    } else {
      setMessage('A fresh confirmation email was sent. Open only its newest link once, in this browser.');
      setMessageKind('success');
      setCanResendConfirmation(false);
    }
    setBusy(false);
  }

  return (
    <div style={{
      minHeight: '100vh',
      background: 'radial-gradient(circle at 50% 15%, rgba(197, 156, 45, 0.16) 0%, transparent 60%), radial-gradient(circle at 80% 80%, rgba(138, 109, 30, 0.08) 0%, transparent 50%), linear-gradient(180deg, #0a0c12 0%, #11131c 50%, #16120c 100%)',
      backgroundImage: `
        radial-gradient(circle at 50% 15%, rgba(197, 156, 45, 0.16) 0%, transparent 60%),
        linear-gradient(rgba(255, 255, 255, 0.02) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255, 255, 255, 0.02) 1px, transparent 1px)
      `,
      backgroundSize: '100% 100%, 32px 32px, 32px 32px',
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '36px 20px',
      boxSizing: 'border-box',
    }}>
      <div style={{ width: '100%', maxWidth: 440 }}>
        {/* Brand Header */}
        <div style={{ textAlign: 'center', marginBottom: 28 }}>
          <div style={{
            width: 58, height: 58, borderRadius: 16,
            background: 'linear-gradient(135deg, #c59c2d 0%, #e8c45a 50%, #8a6d1e 100%)',
            display: 'grid', placeItems: 'center',
            fontSize: 26, fontWeight: 900, color: '#17120a',
            margin: '0 auto 16px',
            boxShadow: '0 4px 24px rgba(197, 156, 45, 0.45)',
            border: '1px solid rgba(255, 255, 255, 0.3)'
          }}>U</div>
          <h1 style={{
            color: '#fff', fontSize: 26, fontWeight: 900,
            letterSpacing: '.08em', margin: '0 0 6px',
            textShadow: '0 2px 10px rgba(0,0,0,0.5)'
          }}>ULTIDA</h1>
          <p style={{
            color: 'rgba(232, 196, 90, 0.85)',
            fontSize: 11.5,
            fontWeight: 700,
            letterSpacing: '0.12em',
            textTransform: 'uppercase',
            margin: 0
          }}>
            Architectural Interior Design OS
          </p>
        </div>

        {/* Form card */}
        <form onSubmit={handleSubmit} style={{
          background: 'rgba(255, 255, 255, 0.98)',
          borderRadius: 18,
          padding: '32px 28px',
          boxShadow: '0 24px 70px rgba(0,0,0,0.45), 0 0 0 1px rgba(197, 156, 45, 0.25)',
          borderTop: '3px solid var(--gold)',
          backdropFilter: 'blur(10px)',
          WebkitBackdropFilter: 'blur(10px)',
        }}>
          {/* Segmented Mode Switcher */}
          <div style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            background: '#f2ecdf',
            borderRadius: 10,
            padding: 3,
            marginBottom: 22,
          }}>
            <button
              type="button"
              onClick={() => { setMode('signin'); setMessage(''); }}
              style={{
                border: 0,
                borderRadius: 8,
                padding: '8px 0',
                fontSize: 12.5,
                fontWeight: 750,
                cursor: 'pointer',
                transition: 'all 0.2s ease',
                background: mode === 'signin' ? '#fff' : 'transparent',
                color: mode === 'signin' ? '#1a1208' : '#7f7365',
                boxShadow: mode === 'signin' ? '0 2px 8px rgba(0,0,0,0.08)' : 'none',
              }}
            >
              Studio Sign In
            </button>
            <button
              type="button"
              onClick={() => { setMode('signup'); setMessage(''); }}
              style={{
                border: 0,
                borderRadius: 8,
                padding: '8px 0',
                fontSize: 12.5,
                fontWeight: 750,
                cursor: 'pointer',
                transition: 'all 0.2s ease',
                background: mode === 'signup' ? '#fff' : 'transparent',
                color: mode === 'signup' ? '#1a1208' : '#7f7365',
                boxShadow: mode === 'signup' ? '0 2px 8px rgba(0,0,0,0.08)' : 'none',
              }}
            >
              Register Studio
            </button>
          </div>

          <h2 style={{ fontSize: 17, fontWeight: 800, color: '#1a1208', marginBottom: 14 }}>
            {mode === 'signin' ? 'Access your studio workspace' : 'Create an architectural studio account'}
          </h2>

          {!supabaseConfigured && (
            <div style={{
              padding: '10px 14px', background: '#fffbeb', borderRadius: 8, fontSize: 12,
              marginBottom: 16, color: '#92400e', fontWeight: 600, border: '1px solid #fde68a',
              lineHeight: 1.45
            }}>
              Notice: Supabase is not configured for this environment. Realtime cloud saves require configured credentials.
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 20 }}>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: '#4d3428', marginBottom: 6 }}>
                <Mail size={14} style={{ color: 'var(--gold-dim)' }} />
                <span>Studio Email</span>
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                placeholder="architect@studio.com"
                autoFocus
                style={{
                  width: '100%', boxSizing: 'border-box',
                  padding: '10px 14px', border: '1px solid #dfd5c4',
                  borderRadius: 8, fontSize: 13.5, background: '#fdfcf9',
                  color: '#1a1208', outline: 'none',
                  transition: 'border-color 0.15s, box-shadow 0.15s'
                }}
              />
            </div>

            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12.5, fontWeight: 700, color: '#4d3428', marginBottom: 6 }}>
                <Lock size={14} style={{ color: 'var(--gold-dim)' }} />
                <span>Password</span>
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                placeholder="At least 8 characters"
                style={{
                  width: '100%', boxSizing: 'border-box',
                  padding: '10px 14px', border: '1px solid #dfd5c4',
                  borderRadius: 8, fontSize: 13.5, background: '#fdfcf9',
                  color: '#1a1208', outline: 'none',
                  transition: 'border-color 0.15s, box-shadow 0.15s'
                }}
              />
            </div>
          </div>

          {message && (
            <div style={{
              padding: '10px 14px',
              background: messageKind === 'error' ? '#fef2f2' : '#ecfdf5',
              border: `1px solid ${messageKind === 'error' ? '#fecaca' : '#a7f3d0'}`,
              borderRadius: 8, fontSize: 12.5,
              color: messageKind === 'error' ? '#dc2626' : '#047857',
              marginBottom: 16, fontWeight: 650,
              lineHeight: 1.45
            }}>
              {message}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            style={{
              width: '100%', padding: '12px 18px',
              background: 'linear-gradient(135deg, #2b1f14 0%, #4a3424 100%)',
              color: '#fff', border: 0, borderRadius: 8,
              fontSize: 14, fontWeight: 750,
              cursor: busy ? 'not-allowed' : 'pointer',
              opacity: busy ? 0.7 : 1, marginBottom: 12,
              boxShadow: '0 4px 14px rgba(43, 31, 20, 0.35)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              transition: 'all 0.18s ease'
            }}
          >
            {busy ? 'Authenticating…' : mode === 'signin' ? 'Enter Studio' : 'Create Studio Account'}
          </button>

          {mode === 'signin' && canResendConfirmation && (
            <button
              type="button"
              onClick={() => void resendConfirmation()}
              disabled={busy}
              style={{
                width: '100%', padding: 10, background: '#f5f2eb', border: '1px solid #d4c5b2',
                borderRadius: 8, fontSize: 13, fontWeight: 700, cursor: busy ? 'not-allowed' : 'pointer',
                opacity: busy ? 0.6 : 1, marginBottom: 12, color: '#3d2a1a'
              }}
            >
              Resend confirmation email
            </button>
          )}

          <button
            type="button"
            onClick={() => { setMode(mode === 'signin' ? 'signup' : 'signin'); setMessage(''); }}
            style={{
              background: 'transparent', border: 0, fontSize: 12.5,
              color: '#8a7762', cursor: 'pointer', width: '100%', padding: '6px 0',
              fontWeight: 600
            }}
          >
            {mode === 'signin' ? 'Need a studio account? Register here' : 'Already registered? Sign in to studio'}
          </button>

          <div style={{ marginTop: 16, textAlign: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', margin: '14px 0', color: '#9ca3af', fontSize: 11 }}>
              <div style={{ flex: 1, height: 1, background: '#e5e7eb' }} />
              <span style={{ padding: '0 10px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>or explore instantly</span>
              <div style={{ flex: 1, height: 1, background: '#e5e7eb' }} />
            </div>
            <button
              type="button"
              onClick={() => onSuccess('architect-demo@ultida.studio')}
              style={{
                width: '100%',
                padding: '10px 16px',
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
                borderRadius: 8,
                fontSize: 13,
                fontWeight: 700,
                color: '#334155',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                transition: 'all 0.15s ease',
              }}
              title="Instantly explore the app with pre-loaded demo 3BHK villa projects, 3D scenes, and cutlists"
            >
              <Sparkles size={14} style={{ color: 'var(--gold, #d4af37)' }} />
              Instant Studio Demo Access
            </button>
          </div>
        </form>

        {/* Studio Capabilities Showcase Pills */}
        <div style={{
          marginTop: 22,
          display: 'flex',
          flexWrap: 'wrap',
          gap: 8,
          justifyContent: 'center'
        }}>
          {[
            { icon: Layers, text: 'System 32 Joinery' },
            { icon: Sparkles, text: '3D Raytraced Lighting' },
            { icon: ShieldCheck, text: 'Automated DXF & Shop Docs' }
          ].map((pill, idx) => {
            const PillIcon = pill.icon;
            return (
              <div key={idx} style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '4px 10px',
                borderRadius: 999,
                background: 'rgba(255, 255, 255, 0.05)',
                border: '1px solid rgba(197, 156, 45, 0.22)',
                color: 'rgba(255, 255, 255, 0.65)',
                fontSize: 11,
                fontWeight: 600
              }}>
                <PillIcon size={12} style={{ color: 'var(--gold-light)' }} />
                <span>{pill.text}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── Project Workspace ────────────────────────────────────────────
// Hosts all the per-project stage screens, wraps them in the Shell.
function ProjectWorkspace({ sessionEmail, orgName, setSessionEmail, localDemoMode }: { sessionEmail: string; orgName: string; setSessionEmail: (email: string | null) => void; localDemoMode: boolean }) {
  const { projectId, stage } = useParams<{ projectId: string; stage: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const pathParts = location.pathname.split('/').filter(Boolean);
  const stageFromPath = pathParts[2] || 'brief';
  const activeStageId = (stage || stageFromPath) === 'plan' ? 'brief' : stage || stageFromPath;

  // Project state
  const [projectName, setProjectName] = useState('');
  const [activeOrganizationId, setActiveOrganizationId] = useState<string | null>(null);

  // Plan state
  const [planFile, setPlanFile] = useState<File | null>(null);
  const [planAnalysisMode, setPlanAnalysisMode] = useState<'offline' | 'assisted'>('offline');
  const uploadedPlanRef = useRef<{
    projectId: string;
    file: File;
    assetId: string;
    storagePath: string;
    mimeType: string;
  } | null>(null);
  const [uploadingPlan, setUploadingPlan] = useState(false);
  const [pdfSheet, setPdfSheet] = useState<number | null>(null);
  const [pdfSheetCount, setPdfSheetCount] = useState(0);
  const [planPreview, setPlanPreview] = useState<string | null>(null);
  const [sceneApprovalError, setSceneApprovalError] = useState<{ code: string; message: string; issues: string[] } | null>(null);
  const [recompilingScene, setRecompilingScene] = useState(false);
  const [planStatus, setPlanStatus] = useState('No plan uploaded');
  const [planAnalysed, setPlanAnalysed] = useState(false);
  const [planProposals, setPlanProposals] = useState<any[]>([]);
  const [analysisGuides, setAnalysisGuides] = useState<Array<{ id: string; label: string; x: number; y: number; width: number; height: number }>>([]);
  const [planAnalysisIssues, setPlanAnalysisIssues] = useState<Array<{ code: string; severity: 'warning' | 'critical'; entityId?: string; message: string }>>([]);
  const [recoveredPlanDraft, setRecoveredPlanDraft] = useState<any>(null);
  const [analysisDraftId, setAnalysisDraftId] = useState<string | null>(null);
  const [analysisJobId, setAnalysisJobId] = useState<string | null>(null);
  const [analysisRetryAvailable, setAnalysisRetryAvailable] = useState(false);
  const [analysisRefreshNonce, setAnalysisRefreshNonce] = useState(0);
  const [planApproved, setPlanApproved] = useState(false);
  const [sourceAssetId, setSourceAssetId] = useState<string | null>(null);
  const [approvedPlanVersionId, setApprovedPlanVersionId] = useState<string | null>(null);
  const [reviewSnapshot, setReviewSnapshot] = useState<unknown>(null);
  const [demoSnapshot, setDemoSnapshot] = useState<any>(null);

  // Scene state
  const [sceneVersionId, setSceneVersionId] = useState<string | null>(null);
  const [sceneVersionNumber, setSceneVersionNumber] = useState(0);
  const [sceneModules, setSceneModules] = useState<any[]>([]);
  const [sceneMaterials, setSceneMaterials] = useState<any[]>([]);
  const [sceneApproved, setSceneApproved] = useState(false);
  const [layoutApproved, setLayoutApproved] = useState(false);

  useEffect(() => { setSceneApprovalError(null); }, [projectId]);

  useEffect(() => {
    const invalidate = (event: Event) => {
      if ((event as CustomEvent<{ projectId: string }>).detail?.projectId !== projectId) return;
      setSceneVersionId(null);
      setSceneApproved(false);
    };
    window.addEventListener('ultida:design-changed', invalidate);
    return () => window.removeEventListener('ultida:design-changed', invalidate);
  }, [projectId]);

  // Brief & layout
  const [brief, setBrief] = useState<ClientBrief>(emptyBrief);
  const [briefSaved, setBriefSaved] = useState(false);
  const [layoutConfig, setLayoutConfig] = useState<LayoutConfig | null>(null);
  const [layoutRooms, setLayoutRooms] = useState<LayoutRoomContext[]>([]);
  const [selectedLayoutSpaceId, setSelectedLayoutSpaceId] = useState<string | null>(null);

  // Provider status
  const [providerStatuses, setProviderStatuses] = useState<ProviderStatus[]>([]);

  // Server-validated access token. Unlike getSession() (which reads a possibly
  // stale localStorage token), this rejects expired/corrupt sessions and clears
  // client state so protected project writes never use a false identity.
  const getValidToken = async (): Promise<string | null> => {
    if (!supabase) return null;
    try {
      const { data, error } = await supabase.auth.getUser();
      if (error || !data.user) {
        void supabase.auth.signOut().catch(() => {});
        setSessionEmail(null);
        return null;
      }
      return (await supabase.auth.getSession()).data.session?.access_token ?? null;
    } catch {
      return null;
    }
  };

  // Load project from Supabase
  useEffect(() => {
    if (!supabase || !projectId) return;
    supabase.from('projects')
      .select('name, client_name, organization_id, workflow_stage')
      .eq('id', projectId)
      .single()
      .then(({ data }) => {
        if (data) {
          setProjectName(data.name);
          setActiveOrganizationId(data.organization_id);
          setBrief((b) => ({ ...b, clientName: data.client_name, projectName: data.name }));
        }
      });
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    if (localDemoMode) {
      try {
        const raw = localStorage.getItem(`ultida-brief-${projectId}`);
        if (raw) {
          const saved = JSON.parse(raw) as ClientBrief & { isComplete?: boolean };
          setBrief({ ...emptyBrief, ...saved });
          setBriefSaved(Boolean(saved.isComplete));
        }
        const planDraft = localStorage.getItem(`ultida-plan-draft-${projectId}`);
        if (planDraft) {
          const savedDraft = JSON.parse(planDraft) as { draft?: unknown; analysisId?: string | null };
          if (savedDraft.draft && typeof savedDraft.draft === 'object') {
            setDemoSnapshot(savedDraft.draft);
            const draft = savedDraft.draft as { elements?: unknown[]; issues?: unknown[] };
            if (Array.isArray(draft.elements) && draft.elements.length) {
              setPlanProposals(draft.elements);
              setPlanAnalysisIssues(Array.isArray(draft.issues)
                ? draft.issues.map((issue: any) => ({
                    code: String(issue.id ?? issue.code ?? 'LOCAL_REVIEW'),
                    severity: issue.severity === 'critical' ? 'critical' : 'warning',
                    message: String(issue.question ?? issue.message ?? 'Review this item.'),
                  }))
                : []);
              setPlanAnalysed(true);
            }
          }
          if (savedDraft.analysisId) setAnalysisJobId(savedDraft.analysisId);
        }
      } catch {
        localStorage.removeItem(`ultida-brief-${projectId}`);
        localStorage.removeItem(`ultida-plan-draft-${projectId}`);
      }
      return () => { cancelled = true; };
    }
    if (!supabase) return;
    void (async () => {
      const accessToken = await getValidToken();
      if (!accessToken) return;
      const apiBase = getApiBase();
      const response = await fetch(`${apiBase}/projects/${projectId}/plan-draft`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const payload = await response.json().catch(() => null);
      if (!cancelled && response.ok && payload?.draft) setDemoSnapshot(payload.draft);
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  const planResumeKey = projectId ? `ultida.plan-resume.v1:${projectId}` : null;
  const planSelection = useRef(0);
  const savePlanDraft = useCallback(async (draft: unknown) => {
    if (!projectId) return;
    setDemoSnapshot(draft);
    if (localDemoMode) {
      localStorage.setItem(`ultida-plan-draft-${projectId}`, JSON.stringify({
        draft,
        analysisId: analysisJobId,
        savedAt: new Date().toISOString(),
        persistence: 'local-review-only',
      }));
      return;
    }
    if (!supabase || !analysisDraftId) {
      if (planResumeKey && sourceAssetId && !analysisJobId) {
        try {
          const receipt = JSON.parse(sessionStorage.getItem(planResumeKey) ?? 'null');
          if (receipt?.assetId === sourceAssetId && !receipt.jobId) {
            sessionStorage.setItem(planResumeKey, JSON.stringify({ ...receipt, manualDraft: draft }));
          }
        } catch { /* Browser storage unavailable. */ }
      }
      return;
    }
    const accessToken = await getValidToken();
    if (!accessToken) return;
    const apiBase = getApiBase();
    // Persist the editable review draft produced by the real pipeline.
    const response = await fetch(`${apiBase}/projects/${projectId}/plan-analysis/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ draft, analysisUuid: analysisDraftId, status: 'draft' })
    }).catch(() => null);
    if (!response?.ok) setPlanStatus('Plan edits could not be saved. They remain in the open editor.');
  }, [projectId, analysisJobId, analysisDraftId, localDemoMode, planResumeKey, sourceAssetId]);

  useEffect(() => {
    if (!supabase || !projectId) return;
    let cancelled = false;
    void (async () => {
      const accessToken = await getValidToken();
      if (!accessToken) return;
      const apiBase = getApiBase();
      const response = await fetch(`${apiBase}/projects/${projectId}/brief`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const payload = await response.json().catch(() => null);
      if (cancelled || !response.ok || !payload?.brief) return;
      setBrief({ ...emptyBrief, ...payload.brief });
      setBriefSaved(Boolean(payload.isComplete));
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  useEffect(() => {
    if (!supabase || !projectId || !planResumeKey) return;
    let active = true;
    const selection = planSelection.current;
    void (async () => {
      let receipt;
      try { receipt = JSON.parse(sessionStorage.getItem(planResumeKey) ?? 'null'); } catch { /* Recover from the project. */ }
      const token = await getValidToken();
      if (!token) return;
      const auth = { headers: { Authorization: `Bearer ${token}` } };
      const base = `${getApiBase()}/projects/${projectId}`;
      const readSource = (id: string) => fetch(`${base}/floor-plans/${encodeURIComponent(id)}/source`, auth);
      let response: Response | undefined;
      if (typeof receipt?.assetId === 'string') {
        response = await readSource(receipt.assetId);
        if (response.status === 404) {
          try { sessionStorage.removeItem(planResumeKey); } catch { /* Use the project receipt. */ }
          receipt = null;
          response = undefined;
        }
      }
      if (typeof receipt?.assetId !== 'string') {
        const resume = await fetch(`${base}/floor-plans/resume`, auth);
        if (!resume.ok) throw new Error('Could not find the saved plan.');
        receipt = (await resume.json()).receipt;
      }
      if (typeof receipt?.assetId !== 'string') {
        // Older drafts can predate the asset and job link.
        const legacy = await fetch(`${base}/plan-analysis/draft`, auth);
        const draft = legacy.ok ? (await legacy.json()).draft : null;
        if (!active || selection !== planSelection.current || !Array.isArray(draft?.elements) || !draft.elements.length) return;
        if (draft.status === 'draft' || draft.scale || draft.issues?.some((issue: any) => typeof issue.question === 'string')) {
          setRecoveredPlanDraft(draft);
        } else {
          setPlanProposals(draft.elements);
        }
        setPlanAnalysed(true);
        setAnalysisDraftId(draft.analysis_uuid ?? null);
        return;
      }
      response ??= await readSource(receipt.assetId);
      if (!response.ok) throw new Error('Could not open the saved plan.');
      const stored = await response.json();
      const download = await fetch(stored.url);
      if (!download.ok) throw new Error('Could not download the saved plan.');
      const file = new File([await download.blob()], stored.fileName, { type: stored.mimeType });
      if (!active || selection !== planSelection.current) return;
      planSelection.current += 1;
      uploadedPlanRef.current = {
        projectId, file, assetId: receipt.assetId, storagePath: stored.storagePath, mimeType: stored.mimeType,
      };
      setPlanFile(file);
      setSourceAssetId(receipt.assetId);
      setPdfSheet(stored.mimeType === 'application/pdf' ? stored.pageNumber : null);
      if (!['application/pdf', 'application/dxf'].includes(stored.mimeType)) setPlanPreview(URL.createObjectURL(file));
      if (receipt.approved) {
        setPlanStatus('Reopened the approved floor-plan source.');
        return;
      }
      try { sessionStorage.setItem(planResumeKey, JSON.stringify(receipt)); } catch { /* The project still retains the upload. */ }
      if (typeof receipt.jobId === 'string') {
        setPlanAnalysed(false);
        setAnalysisJobId(receipt.jobId);
        setPlanStatus('Reconnecting to your saved plan analysis…');
      } else {
        setAnalysisJobId(null);
        setAnalysisDraftId(null);
        setPlanProposals([]);
        setRecoveredPlanDraft(receipt.manualDraft ? {
          ...receipt.manualDraft, ceiling_height_mm: receipt.manualDraft.ceilingHeightMm,
        } : null);
        setPlanAnalysed(true);
        setPlanStatus('Reopened the saved source for Guided Trace.');
      }
    })().catch(() => {
      if (active && selection === planSelection.current) setPlanStatus('The saved plan could not reopen. Refresh to retry.');
    });
    return () => { active = false; };
  }, [projectId, planResumeKey]);

  // Rehydrate only production-valid records. Older demo records without an
  // immutable source asset must not silently unlock scene creation or rendering.
  useEffect(() => {
    if (!supabase || !projectId) return;
    let cancelled = false;
    void (async () => {
      const [planResult, sceneResult] = await Promise.all([
        supabase.from('floor_plan_versions').select('id,source_asset_id,interpretation,canonical_model,status,review_status,created_at').eq('project_id', projectId).eq('status', 'approved').order('created_at', { ascending: false }).limit(1).maybeSingle(),
        supabase.from('scene_versions').select('id,version_number,status,scene,created_at').eq('project_id', projectId).order('created_at', { ascending: false }).limit(12)
      ]);
      if (cancelled) return;
      const plan = planResult.data;
      if (plan?.id) {
        setApprovedPlanVersionId(plan.id);
        setPlanApproved(true);
        if (plan.source_asset_id && uploadedPlanRef.current?.projectId !== projectId) setSourceAssetId(plan.source_asset_id);
        if (plan.interpretation || plan.canonical_model) {
          setReviewSnapshot(plan.interpretation ?? plan.canonical_model ?? null);
        }
      }
      // Rendering must prefer the newest approved scene. A newer draft is
      // reviewable in Scene Studio but cannot displace the approved render source.
      const sceneRows = Array.isArray(sceneResult.data) ? sceneResult.data : [];
      const sceneRow = sceneRows.find((row) => ['approved', 'locked'].includes(String(row.status)))
        ?? sceneRows.find((row) => row.status === 'draft');
      if (sceneRow?.scene && ['draft', 'approved', 'locked'].includes(String(sceneRow.status))) {
        const storedScene = sceneRow.scene as { modules?: Array<any>; materials?: Array<any> };
        setSceneVersionId(sceneRow.id);
        setSceneVersionNumber(Number(sceneRow.version_number ?? 1));
        setSceneModules((storedScene.modules ?? []).map((module) => ({ ...module, label: module.label ?? module.family })));
        setSceneMaterials(storedScene.materials ?? []);
        setSceneApproved(['approved', 'locked'].includes(String(sceneRow.status)));
      }
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  // Provider status
  useEffect(() => {
    fetch(`${getApiBase()}/providers`)
      .then((r) => r.json())
      .then((p) => setProviderStatuses(Array.isArray(p.providers) ? p.providers : []))
      .catch(() => setProviderStatuses([]));
  }, []);

  // Server-backed project stage completion flags
  const [serverStages, setServerStages] = useState<Record<string, boolean> | null>(null);
  const fetchProjectStatus = async () => {
    if (!projectId) return;
    const apiBase = getApiBase();
    try {
      const token = await getValidToken();
      if (!token) return;
      const res = await fetch(`${apiBase}/projects/${projectId}/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const payload = await res.json();
        if (payload?.success && typeof payload?.stages === 'object') setServerStages(payload.stages as Record<string, boolean>);
      }
    } catch {
      // fallback to local booleans if API is unavailable
    }
  };
  useEffect(() => { void fetchProjectStatus(); }, [projectId]);

  // Realtime shortens job and workflow updates while the polling loop below remains
  // the durable recovery path for reconnects and suspended browser tabs.
  useEffect(() => {
    if (!supabase || !projectId) return;
    const realtimeClient = supabase;

    const channel = realtimeClient
      .channel(`ultida-project-${projectId}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'jobs', filter: `project_id=eq.${projectId}`
      }, () => setAnalysisRefreshNonce((value) => value + 1))
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'workflow_stage_status', filter: `project_id=eq.${projectId}`
      }, () => void fetchProjectStatus())
      .subscribe();

    return () => { void realtimeClient.removeChannel(channel); };
  }, [projectId]);

  useEffect(() => {
    if (!analysisJobId || !projectId || planAnalysed) return;
    let stopped = false;
    const poll = async () => {
      try {
        const apiBase = getApiBase();
        const token = supabase ? (await getValidToken() ?? '') : '';
        const response = await fetch(`${apiBase}/plan/analyze/${analysisJobId}?projectId=${encodeURIComponent(projectId)}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
        const payload = await response.json();
        if (stopped) return;
        if (payload.status === 'succeeded' && payload.analysis?.proposals) {
          const draftId = payload.analysis.analysisUuid;
          if (draftId && token) {
            const draftResponse = await fetch(`${apiBase}/projects/${projectId}/plan-analysis/draft?analysisUuid=${encodeURIComponent(draftId)}`, {
              headers: { Authorization: `Bearer ${token}` },
            }).catch(() => null);
            const saved = draftResponse?.ok ? (await draftResponse.json().catch(() => null))?.draft : null;
            if (stopped) return;
            if (saved?.status === 'draft' || saved?.scale || saved?.issues?.some((issue: any) => typeof issue.question === 'string')) {
              setRecoveredPlanDraft(saved);
            } else {
              setRecoveredPlanDraft(null);
            }
          }
          setAnalysisDraftId(payload.analysis.analysisUuid ?? null);
          setPlanProposals(payload.analysis.proposals);
          setPlanAnalysisIssues(payload.analysis.topologyIssues ?? []);
          setPlanAnalysed(true);
          const source = payload.analysis.analysisSource;
          const provider = payload.analysis.analysisProvider ?? payload.analysis.provider;
          setPlanStatus(source === 'local_fallback'
            ? 'AI service did not return usable plan geometry. A local CV/OCR review draft is ready; check every wall and opening, then calibrate before approval.'
            : source === 'local'
              ? 'Local CV/OCR review draft is ready. Check every wall and opening, then calibrate before approval.'
              : `AI-assisted analysis${provider ? ` (${provider})` : ''} is ready. Local CV/OCR checked the drawing evidence; review every proposal and calibrate before approval.`);
          if (stage === 'brief') navigate(`/projects/${projectId}/plan`);
        } else if (payload.status === 'failed') {
          setPlanStatus(payload.error?.message ?? 'Plan analysis failed. You can retry or trace the saved source.');
          setAnalysisRetryAvailable(Number(payload.attempts ?? 0) < Number(payload.maxAttempts ?? 3));
          return;
        } else if (!response.ok) {
          setPlanStatus(payload.message ?? 'Analysis status could not be loaded. Reopen the project to resume.');
          return;
        } else {
            // `updatedAt` is a server-owned heartbeat. Use it so a live job is
            // never retried simply because the original claim is old.
            const activityAt = payload.updatedAt ?? (payload.status === 'running' ? payload.processingAt : payload.queuedAt);
            const stateAgeMs = activityAt ? Date.now() - new Date(activityAt).getTime() : 0;
            const deadlineMs = payload.deadlineAt ? new Date(payload.deadlineAt).getTime() : Number.NaN;
            const exhausted = Number.isFinite(Number(payload.attempts)) && Number.isFinite(Number(payload.maxAttempts)) && Number(payload.attempts) >= Number(payload.maxAttempts);
            const deadlineReached = Number.isFinite(deadlineMs) && Date.now() >= deadlineMs;
            if (deadlineReached || exhausted || (payload.status === 'queued' && stateAgeMs > 45_000) || (payload.status === 'running' && stateAgeMs > 150_000)) {
              // The queue processor exclusively owns retries. Re-dispatching
              // from a polling browser caused concurrent duplicate analysis jobs
              // and made a slow provider path look permanently stuck.
              setAnalysisRetryAvailable(true);
              setPlanStatus(deadlineReached
                ? 'Analysis exceeded its safe processing deadline. No geometry was marked complete; use Retry analysis to start a bounded attempt.'
                : 'The analysis worker has not reported progress. It will reach a safe terminal state; you can then use Retry analysis for this exact source file.');
              return;
            }
          const labels: Record<string, string> = { queued: 'queued', running: 'analysing', processing: 'analysing', review_required: 'ready for review' };
          const progressStage = typeof payload.progressStage === 'string'
            ? payload.progressStage
            : (typeof payload.analysis?.progress?.stage === 'string' ? payload.analysis.progress.stage : '');
          const progressMessage = typeof payload.progressMessage === 'string'
            ? payload.progressMessage
            : (typeof payload.analysis?.progress?.message === 'string' ? payload.analysis.progress.message : '');
          const progressLabels: Record<string, string> = {
            queued: 'Queued securely...',
            preprocessing: 'Preparing the source...',
            tracing: 'Tracing likely walls and rooms...',
            awaiting_guidance: 'Ready for your calibration and room guides.',
            review_required: 'Ready for review.',
            preparing: 'Preparing the source…',
            analysing: 'Reading rooms, walls and openings…',
            reconciling: 'Reconciling drawing evidence…',
            saving: 'Saving the review model…',
          };
          setPlanStatus(payload.recovery ?? (progressMessage || progressLabels[progressStage] || `Analysis ${labels[payload.status] ?? 'processing'}…`));
        }
      } catch {
        if (!stopped) setPlanStatus('Analysis status could not be refreshed. Retrying...');
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [analysisJobId, analysisRefreshNonce, planAnalysed, projectId, stage, navigate]);

  // Determine workflow stages statuses — completely unlocked for free exploration
  const serverStageMap: Record<string, boolean> = serverStages ?? {};
  const stageStatuses: WorkflowStageConfig[] = DEFAULT_WORKFLOW_STAGES.map((s) => {
    const stageKey = s.id;

    let status: WorkflowStageConfig['status'] = 'not_started';
    const isServerDone = Boolean(serverStageMap[stageKey]);
    if (stageKey === 'brief' && briefSaved && planApproved) {
      status = 'done';
    } else if (stageKey === activeStageId) {
      status = 'in_progress';
    } else if (stageKey === 'brief' && (isServerDone || briefSaved)) {
      status = 'needs_review';
    } else if (stageKey === 'plan' && (isServerDone || planApproved)) {
      status = 'done';
    } else if (stageKey === 'spaces' && (isServerDone || Boolean(sceneVersionId))) {
      status = 'done';
    } else if (stageKey === '3d' && (isServerDone || sceneApproved)) {
      status = 'done';
    } else if (isServerDone) {
      status = 'done';
    } else {
      status = 'not_started';
    }

    return { ...s, status, lockReason: undefined };
  });

  const isPdfPlan = planFile ? floorPlanMimeType(planFile) === 'application/pdf' : false;
  const isDxfPlan = planFile ? floorPlanMimeType(planFile) === 'application/dxf' : false;
  useEffect(() => {
    if (!planFile || !isDxfPlan) return;
    let active = true;
    void Promise.all([import('@ultida/drawing-core/browser'), planFile.text()]).then(([{ plotDxfPlan }, source]) => {
      if (!active) return;
      const plot = plotDxfPlan(source);
      setPlanPreview(URL.createObjectURL(new Blob([plot.svg], { type: 'image/svg+xml' })));
      const exclusions = plot.omittedEntityCount ? ` ${plot.omittedEntityCount} unsupported entities were omitted.` : '';
      setPlanStatus(`DXF linework ready.${exclusions} Verify scale against a known dimension before approval.`);
    }).catch(error => {
      if (active) setPlanStatus(error instanceof Error ? error.message : 'This DXF could not be previewed.');
    });
    return () => { active = false; };
  }, [planFile, isDxfPlan]);
  useEffect(() => {
    if (!planFile || !isPdfPlan) return;
    let active = true;
    void import('./lib/pdf-plan-preview').then(({ previewPdfPlan }) => previewPdfPlan(planFile, pdfSheet))
      .then(({ count, image }) => {
        if (!active) return;
        setPdfSheetCount(count);
        if (image) {
          setPlanPreview(URL.createObjectURL(image));
          setPlanStatus('Sheet ready. Trace it manually or run analysis.');
        } else {
          setPlanStatus('Choose the PDF sheet that contains your floor plan.');
        }
      })
      .catch(() => {
        if (active) setPlanStatus('This PDF could not be previewed. Check that it opens without a password, or export the sheet as PNG.');
      });
    return () => { active = false; };
  }, [planFile, isPdfPlan, pdfSheet]);

  useEffect(() => () => {
    if (planPreview?.startsWith('blob:')) URL.revokeObjectURL(planPreview);
  }, [planPreview]);

  function selectPlan(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || uploadingPlan) return;
    if (file.size === 0 || file.size > 25 * 1024 * 1024) {
      e.target.value = '';
      setPlanStatus('Choose a non-empty floor plan up to 25 MB.');
      return;
    }
    planSelection.current += 1;
    uploadedPlanRef.current = null;
    if (planResumeKey) {
      try { sessionStorage.removeItem(planResumeKey); } catch { /* Browser storage unavailable. */ }
    }
    e.target.value = '';
    setPdfSheet(null);
    setPdfSheetCount(0);
    setPlanFile(file);
    setPlanAnalysed(false);
    setDemoSnapshot(null);
    setPlanApproved(false);
    setApprovedPlanVersionId(null);
    setReviewSnapshot(null);
    setSourceAssetId(null);
    setSceneVersionId(null);
    setSceneApproved(false);
    setAnalysisJobId(null);
    setAnalysisDraftId(null);
    setRecoveredPlanDraft(null);
    setPlanProposals([]);
    setAnalysisGuides([]);
    setPlanAnalysisIssues([]);
    setPlanStatus(`Attached ${file.name}. Run analysis to process.`);
    const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
    if (ext !== '.pdf' && (file.type.startsWith('image/') || ['.png','.jpg','.jpeg','.webp','.gif','.bmp','.tif','.tiff','.avif','.heic','.heif','.svg'].includes(ext))) {
      setPlanPreview(URL.createObjectURL(file));
    } else {
      setPlanPreview(null);
    }
  }

  function floorPlanMimeType(file: File) {
    const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    const byExtension: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
      '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
      '.avif': 'image/avif', '.heic': 'image/heic', '.heif': 'image/heif', '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf', '.dxf': 'application/dxf',
    };
    return byExtension[extension] ?? file.type;
  }

  async function analysePlan(startAnalysis = true) {
    if (uploadingPlan) return;
    if (!planFile) return setPlanStatus('Choose a floor plan first.');
    if (isPdfPlan && (!planPreview || (pdfSheetCount > 1 && pdfSheet === null))) {
      return setPlanStatus('Open a PDF sheet before starting review.');
    }
    if (isDxfPlan && !planPreview) return setPlanStatus('Open a supported DXF preview before starting review.');
    const effectiveAnalysisMode = isDxfPlan ? 'offline' : planAnalysisMode;

    if (!projectId) return setPlanStatus('Create or open a project before analysing a floor plan.');
    if (localDemoMode) {
      const localAssetId = `local-asset-${projectId}`;
      setSourceAssetId(localAssetId);
      setAnalysisJobId(`local-plan-${projectId}`);
      setPlanProposals([]);
      setPlanAnalysisIssues([{ code: 'LOCAL_REVIEW_ONLY', severity: 'warning', message: 'Local demo review is not AI analysis. Connect Supabase and a vision provider to produce authoritative wall geometry.' }]);
      setPlanAnalysed(true);
      setPlanStatus('Local review draft ready. AI wall analysis is unavailable in demo mode; no measurements were invented.');
      localStorage.setItem(`ultida-plan-${projectId}`, JSON.stringify({ fileName: planFile.name, status: 'local_review_only', assetId: localAssetId, updatedAt: new Date().toISOString() }));
      return;
    }
    if (!supabase) return setPlanStatus('Supabase is required for professional plan analysis. Sign in and try again.');
    setPlanStatus(startAnalysis ? 'Uploading and preparing review...' : 'Uploading plan for guided review...');
    const apiBase = getApiBase();
    let uploadedAssetId: string | null = null;
    let accessToken: string | null = null;

    if (supabase && projectId) {
      setUploadingPlan(true);
      try {
        // A cached session may contain an expired access token even while the
        // interface still looks signed in. Reuse the server-validated helper
        // so signed upload URLs and the durable analysis request never start
        // with a stale bearer token.
        accessToken = await getValidToken();
        if (!accessToken) return setPlanStatus('Your session has expired. Sign in again before uploading a floor plan.');
        const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` };
        let upload = uploadedPlanRef.current;
        if (!upload || upload.projectId !== projectId || upload.file !== planFile) {
          const mimeType = floorPlanMimeType(planFile);
          setPlanStatus('Preparing a secure upload...');
          const initiated = await fetch(`${apiBase}/projects/${projectId}/floor-plans/initiate`, {
            method: 'POST', headers: authHeaders,
            body: JSON.stringify({ fileName: planFile.name, mimeType, fileSize: planFile.size }),
          });
          const initiation = await initiated.json().catch(() => null);
          if (!initiated.ok || !initiation?.token || !initiation?.storagePath || !initiation?.assetId) {
            return setPlanStatus(initiation?.message ?? `Secure floor-plan upload could not be initiated (HTTP ${initiated.status}).`);
          }
          setPlanStatus('Uploading original floor plan...');
          const stored = await supabase.storage.from(initiation.bucket ?? 'project-assets').uploadToSignedUrl(
            initiation.storagePath, initiation.token, planFile, { contentType: initiation.mimeType ?? mimeType },
          );
          if (stored.error) return setPlanStatus(`Upload failed: ${stored.error.message}`);
          upload = { projectId, file: planFile, assetId: initiation.assetId,
            storagePath: initiation.storagePath, mimeType: initiation.mimeType ?? mimeType };
          uploadedPlanRef.current = upload;
        }
        setPlanStatus('Verifying upload and registering analysis...');
        // Signed uploads can take long enough for a cached JWT to expire.
        // Refresh immediately before server-side verification/job creation.
        accessToken = await getValidToken();
        if (!accessToken) return setPlanStatus('The file uploaded, but your session expired before analysis could be registered. Sign in again and retry analysis.');
        const completionHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` };
        const completed = await fetch(`${apiBase}/projects/${projectId}/floor-plans/complete`, {
        method: 'POST', headers: completionHeaders,
        body: JSON.stringify({ assetId: upload.assetId, storagePath: upload.storagePath, fileName: planFile.name, mimeType: upload.mimeType, fileSize: planFile.size, pageNumber: pdfSheet ?? 1, analysisGuides, startAnalysis, analysisMode: effectiveAnalysisMode })
      });
      const completion = await completed.json().catch(() => null);
       // A 202 is an accepted durable-job response. Older/local API processes
       // can omit the echoed asset object, but the signed-upload initiation
       // already supplied its immutable asset id. Do not strand the designer
       // after a successful 202 just because that optional echo is absent.
       const registeredAssetId = completion?.asset?.id ?? (completed.status === 202 && completion?.jobId ? upload.assetId : null);
      if (registeredAssetId) {
        uploadedAssetId = registeredAssetId;
        setSourceAssetId(uploadedAssetId);
        if (planResumeKey) {
          try {
            sessionStorage.setItem(planResumeKey, JSON.stringify({ assetId: uploadedAssetId, jobId: completion.jobId }));
          } catch { /* Browser storage unavailable. */ }
        }
      }
      if (!completed.ok || !registeredAssetId) {
        const prefix = completion?.code ? `[${completion.code}] ` : `HTTP ${completed.status}: `;
        return setPlanStatus(`${prefix}${completion?.message ?? 'The uploaded floor plan could not be registered.'}`);
      }
      if (!startAnalysis) {
        setPlanProposals([]);
        setPlanAnalysisIssues([{ code: 'GUIDED_REVIEW', severity: 'warning', message: 'Guided tracing is active. Manually traced geometry is provisional until verified on site.' }]);
        setPlanAnalysed(true);
        setPlanStatus(completion?.message ?? 'Plan stored for guided review. Calibrate one visible dimension, then trace or confirm the rooms and walls.');
        return;
      }
      if (!completion.jobId) return setPlanStatus('The plan was stored, but no durable analysis job was created.');
      setAnalysisJobId(completion.jobId);
      setAnalysisRetryAvailable(false);
      setPlanAnalysed(false);
       setPlanStatus(completion.status === 'failed'
         ? `Floor plan uploaded, but analysis failed: ${completion.error?.message ?? 'Open the retry action to run it again.'}`
         : completion.dispatch?.dispatched === false
         ? 'The source is saved, but the analysis queue could not be reached. You can retry or trace the saved sheet.'
         : effectiveAnalysisMode === 'offline'
         ? 'Local-only analysis is queued. It runs CV and OCR without a hosted AI provider; every result remains editable for review.'
         : 'AI-assisted analysis is queued. Local CV/OCR supplies the geometry evidence; AI suggestions remain reviewable and do not confirm scale.');
        return;
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'Network request failed.';
        return setPlanStatus(`Floor-plan upload or registration could not finish. ${detail}`);
      } finally {
        setUploadingPlan(false);
      }
    }

    /* Legacy synchronous data-URL path intentionally disabled. Durable jobs
       are the only supported analysis path. */
    /* try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (accessToken) headers.authorization = `Bearer ${accessToken}`;
      // Real pipeline: submit the actual raster (or PDF) to a configured
      // multimodal vision model, run deterministic CV/OCR, reconcile, and
      // return a review draft with full provenance. Never synthesizes geometry.
      const dataUrl = await readFileAsDataUrl(planFile);
      const response = await fetch(`${apiBase}/projects/${projectId}/plan-analysis`, {
        method: 'POST', headers,
        body: JSON.stringify({
          fileName: planFile.name,
          mimeType: planFile.type,
          dataUrl,
          assetId: uploadedAssetId ?? null,
        })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = payload && typeof payload === 'object' && 'message' in payload && typeof payload.message === 'string'
          ? payload.message
          : `Plan analysis failed with HTTP ${response.status}.`;
        return setPlanStatus(detail);
      }
      // Map the provider+reconciled result into the reviewable proposal shape.
      const elements: any[] = Array.isArray(payload.elements) ? payload.elements : [];
      const issues: any[] = Array.isArray(payload.issues) ? payload.issues : [];
      setPlanProposals(elements);
      setPlanAnalysisIssues(issues.map((i) => ({ code: i.id, severity: 'warning', message: i.question })));
      if (payload.analysisId) setAnalysisJobId(payload.analysisId);
      setPlanAnalysed(true);
      const provenance = payload.provenance
        ? ` (provider=${payload.provenance.provider} model=${payload.provenance.model}, ${payload.provenance.latencyMs}ms)`
        : '';
      const persistNote = payload.persisted === false ? ' Draft not saved to DB (migration pending).' : '';
      setPlanStatus(`Provider analysis complete${provenance}. Review and calibrate every proposal.${persistNote}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Network request failed.';
      setPlanStatus(`Plan service could not be reached at ${apiBase}. ${detail}`);
    } */
  }

  async function retryPlanAnalysis() {
    if (!analysisJobId || !projectId || !supabase) return;
    const token = await getValidToken();
    if (!token) return setPlanStatus('Your session has expired. Sign in again before retrying analysis.');
    setAnalysisRetryAvailable(false);
    setPlanStatus('Re-dispatching the existing floor-plan analysis…');
    try {
      const apiBase = getApiBase();
      const response = await fetch(`${apiBase}/plan/analyze/${analysisJobId}/retry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ projectId }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.success) {
        setAnalysisRetryAvailable(true);
        return setPlanStatus(payload?.message ?? 'Analysis could not be re-dispatched. Please try again.');
      }
      setPlanStatus('Analysis re-dispatched to the vision worker…');
      setAnalysisRefreshNonce(value => value + 1);
    } catch {
      setAnalysisRetryAvailable(true);
      setPlanStatus('Analysis could not be re-dispatched because the service could not be reached.');
    }
  }

  async function approvePlan(snapshot: unknown) {
    if (!snapshot || typeof snapshot !== 'object' || !('scale' in snapshot) || !snapshot.scale) {
      setPlanStatus(`${SCALE_NOT_CONFIRMED_MESSAGE} Plan compilation and approval cannot continue.`);
      return;
    }
    const effectiveSourceAssetId = sourceAssetId || `source-${projectId || 'plan'}-${Date.now()}`;
    setReviewSnapshot(snapshot);
    setPlanStatus('Saving the reviewed plan model…');
    let serverVersionId = approvedPlanVersionId || `fp-v1-${Date.now()}`;
    const apiBase = getApiBase();
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const accessToken = supabase ? (await getValidToken() ?? '') : '';
      if (accessToken) headers.authorization = `Bearer ${accessToken}`;
      const canonicalModel = snapshot;
      const response = await fetch(`${apiBase}/projects/${projectId}/plan/approve`, {
        method: 'POST', headers,
        body: JSON.stringify({ projectId, sourceAssetId: effectiveSourceAssetId, canonicalModel, approvedBy: null, floorPlanVersionId: approvedPlanVersionId ?? undefined })
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.success && payload.floorPlanVersionId) {
        serverVersionId = payload.floorPlanVersionId;
      }
    } catch (error) {
      console.warn('Backend plan approval notice:', error);
    }
    setApprovedPlanVersionId(serverVersionId);
    setPlanApproved(true);
    setPlanStatus('Plan approved. Proceed to Spaces.');
    navigate(`/projects/${projectId}/spaces`);
    void fetchProjectStatus();
  }

  async function downloadPlanDxf(snapshot: { elements: any[]; issues: any[]; scale: any; ceilingHeightMm: number | null; geometryMode: 'initial_design' | 'final_production' }) {
    if (!snapshot.scale) {
      setPlanStatus(`${SCALE_NOT_CONFIRMED_MESSAGE} Plan export cannot continue.`);
      return;
    }
    if (!projectId || !snapshot.elements?.length) {
      setPlanStatus('Accept at least one wall or room before exporting DXF.');
      return;
    }
    if (localDemoMode || !supabase) {
      setPlanStatus('Sign in to download the plan DXF. Local review drafts are not downloadable production files.');
      return;
    }
    const token = await getValidToken();
    if (!token) {
      setPlanStatus('Your session has expired. Sign in again before downloading the plan DXF.');
      return;
    }
    setPlanStatus('Preparing calibrated plan DXF…');
    try {
      const apiBase = getApiBase();
      const response = await fetch(`${apiBase}/projects/${projectId}/drawings/plan.dxf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          planVersionId: approvedPlanVersionId ?? analysisJobId ?? sourceAssetId ?? 'plan-review',
          geometryMode: snapshot.geometryMode,
          mmPerPixel: snapshot.scale.mmPerPixel,
          ceilingHeightMm: snapshot.ceilingHeightMm,
          elements: snapshot.elements,
          warnings: snapshot.issues.map((issue: any) => issue.question ?? issue.message ?? issue.id).filter(Boolean),
        }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        throw new Error(payload?.message ?? `DXF export failed (HTTP ${response.status}).`);
      }
      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = snapshot.geometryMode === 'initial_design' ? 'ultida-plan-initial-design.dxf' : 'ultida-plan-final-production.dxf';
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(href);
      setPlanStatus(snapshot.geometryMode === 'initial_design'
        ? 'Plan DXF downloaded as a provisional Initial Design review file. Verify geometry before production release.'
        : 'Plan DXF downloaded. Production exports remain linked to the approved scene.');
    } catch (error) {
      setPlanStatus(error instanceof Error ? error.message : 'Plan DXF export failed.');
    }
  }

  async function saveBrief(nextBrief: ClientBrief, isComplete = true) {
    if (localDemoMode && projectId) {
      localStorage.setItem(`ultida-brief-${projectId}`, JSON.stringify({
        ...nextBrief,
        isComplete,
        savedAt: new Date().toISOString(),
      }));
      setBrief(nextBrief);
      setBriefSaved(isComplete);
      if (isComplete) navigate(`/projects/${projectId}/plan`);
      return;
    }
    if (projectId && supabase) {
      const accessToken = await getValidToken();
      if (!accessToken) throw new Error('Your session expired. Sign in again before saving the brief.');
      const apiBase = getApiBase();
      const response = await fetch(`${apiBase}/projects/${projectId}/brief`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
        body: JSON.stringify({ brief: nextBrief, isComplete })
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        const fieldDetails = payload?.fieldErrors ? ` ${Object.values(payload.fieldErrors).join(' ')}` : '';
        const detail = payload?.code ? ` [${payload.code}]` : '';
        throw new Error(`${payload?.message ?? 'Brief could not be saved.'}${detail}${fieldDetails}`);
      }
    }
    setBrief(nextBrief);
    setBriefSaved(isComplete);
    if (isComplete) navigate(`/projects/${projectId}/plan`);
    void fetchProjectStatus();
  }

  function handleLayoutGenerate(config: LayoutConfig) {
    setLayoutConfig(config);
    localStorage.setItem('ultida-layout-config', JSON.stringify(config));
    navigate(`/projects/${projectId}/modules`);
  }

  async function handleLayoutApprove(candidate: LayoutCandidate, config: LayoutConfig) {
    if (!projectId || !supabase) {
      setLayoutConfig(config);
      return;
    }
    const accessToken = await getValidToken();
    if (!accessToken) throw new Error('Sign in before approving a layout.');
    const spaceId = selectedLayoutSpaceId;
    if (!spaceId || !layoutRooms.some((room) => room.id === spaceId)) throw new Error('Select a configured room before approving a layout.');
    const apiBase = getApiBase();
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` };
    const created = await fetch(`${apiBase}/projects/${projectId}/layouts`, {
      method: 'POST', headers,
      body: JSON.stringify({ spaceId, layoutShape: candidate.shape, label: candidate.candidateType, candidate, score: candidate.score })
    });
    const createdPayload = await created.json();
    if (!created.ok) throw new Error(createdPayload?.message ?? 'Layout could not be saved.');
    const approved = await fetch(`${apiBase}/projects/${projectId}/layouts/${createdPayload.layout.id}/approve`, { method: 'POST', headers, body: JSON.stringify({ config }) });
    const approvedPayload = await approved.json();
    if (!approved.ok) throw new Error(approvedPayload?.message ?? 'Layout could not be approved.');
    setLayoutConfig(config);
    setLayoutApproved(true);
    void fetchProjectStatus();
  }

  useEffect(() => {
    if (!projectId || !planApproved || !supabase) return;
    void (async () => {
      const token = await getValidToken();
      if (!token) return;
      const apiBase = getApiBase();
      const [spacesResponse, planResponse] = await Promise.all([
        fetch(`${apiBase}/projects/${projectId}/spaces`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${apiBase}/projects/${projectId}/floor-plan/active`, { headers: { Authorization: `Bearer ${token}` } }),
      ]);
      const payload = await spacesResponse.json().catch(() => null);
      const activePlan = await planResponse.json().catch(() => null);
      const planRoomBySpaceId = new Map<string, any>((activePlan?.rooms ?? []).filter((room: any) => room?.spaceRecordId).map((room: any) => [String(room.spaceRecordId), room]));
      const rooms = Array.isArray(payload?.spaces) ? payload.spaces.filter((space: any) => space.status === 'configured').map((space: any) => {
        const planRoom = planRoomBySpaceId.get(String(space.id));
        const ceilingHeightMm = Number(space.ceiling_height_mm ?? planRoom?.ceilingHeightMm ?? 0) || undefined;
        const polygon = planRoom?.polygon ?? space.geometry_json?.polygon ?? [];
        const requirements = (space.requirements_json && typeof space.requirements_json === 'object') ? space.requirements_json : {};
        return {
          id: String(space.id),
          name: String(space.name ?? planRoom?.name ?? space.room_type ?? space.id),
          roomType: inferLayoutCategory(space.room_type ?? planRoom?.roomType, requirements),
          ceilingHeightMm,
          requirements,
          dimensions: roomDimensionsFromPolygon(polygon, ceilingHeightMm),
        };
      }) : [];
      setLayoutRooms(rooms);
      setSelectedLayoutSpaceId((current) => current && rooms.some((room: any) => room.id === current) ? current : rooms[0]?.id ?? null);
      const layoutsResponse = await fetch(`${apiBase}/projects/${projectId}/layouts`, { headers: { Authorization: `Bearer ${token}` } });
      const layoutsPayload = await layoutsResponse.json().catch(() => null);
      setLayoutApproved(Boolean(layoutsResponse.ok && (layoutsPayload?.layouts ?? []).some((layout: any) => layout.status === 'approved')));
    })();
  // Spaces are edited on their own route. Refresh this lightweight room
  // context whenever the designer enters a downstream workspace so Layout
  // never operates on the pre-edit room list held by the application shell.
  }, [projectId, planApproved, stage]);

  async function handleLayoutCandidates(config: LayoutConfig, roomCategory: import('./components/layout/LayoutConfigWorkspace').RoomCategory, roomRequirements: Record<string, unknown>, spaceId: string) {
    if (!projectId) throw new Error('Open a project before generating layout candidates.');
    const accessToken = await getValidToken();
    if (!accessToken) throw new Error('Sign in before generating layout candidates.');
    const apiBase = getApiBase();
    const requirements = {
      ...roomRequirements,
      selectedTemplate: config.template,
      preferredWallOrientation: config.wallOrientation,
      stylePreset: config.style,
      designDimensionsMm: { length: config.lengthMm, width: config.widthMm, height: config.heightMm },
    };
    const response = await fetch(`${apiBase}/projects/${projectId}/layout-candidates`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` }, body: JSON.stringify({ spaceId, roomCategory, requirements, shape: config.shape, candidateTypes: ['maximum_storage', 'best_circulation', 'balanced'] }) });
    const payload = await response.json();
    if (!response.ok || !Array.isArray(payload.candidates)) throw new Error(payload.message ?? 'The approved plan could not generate layout candidates.');
    return payload.candidates as LayoutCandidate[];
  }

  async function handleLoadLayoutDrafts(spaceId: string) {
    if (!projectId) return [];
    const accessToken = await getValidToken();
    if (!accessToken) return [];
    const apiBase = getApiBase();
    const response = await fetch(`${apiBase}/projects/${projectId}/layouts`, { headers: { Authorization: `Bearer ${accessToken}` } });
    const payload = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(payload?.layouts)) return [];
    return payload.layouts.filter((layout: any) => layout.space_id === spaceId && layout.status === 'candidate').map((layout: any) => layout.candidate_json).filter(Boolean) as LayoutCandidate[];
  }

  async function saveScene(id: string, modules: typeof sceneModules, materials: any[] = [], requestedPlanRoomId?: string | null) {
    const accessToken = await getValidToken();
    const apiBase = getApiBase();
    if (!projectId || !accessToken) {
      setPlanStatus('Sign in and select a project before compiling its 3D scene.');
      return undefined;
    }

    try {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` };
      let planResponse = await fetch(`${apiBase}/projects/${projectId}/floor-plan/active`, { headers });
      let planPayload = await planResponse.json().catch(() => null);
      if (!planResponse.ok) {
        setPlanStatus(planPayload?.message ?? 'Load the active approved plan before compiling a room.');
        return undefined;
      }
      const candidateRooms = Array.isArray(planPayload?.rooms) ? planPayload.rooms : [];
      const fallbackRoom = candidateRooms.find((r: any) => r.included !== false && r.spaceRecordId)
        ?? candidateRooms.find((r: any) => r.included !== false)
        ?? candidateRooms[0]
        ?? null;
      const planRoomId = requestedPlanRoomId ?? modules[0]?.roomId ?? fallbackRoom?.id ?? null;
      if (!planRoomId) {
        setPlanStatus('Choose a room in Spaces before compiling its saved design.');
        return undefined;
      }
      let selectedRoom = candidateRooms.find((room: any) => (String(room.id) === String(planRoomId) || String(room.spaceRecordId) === String(planRoomId))) ?? fallbackRoom;
      if (selectedRoom && !selectedRoom.spaceRecordId) {
        await fetch(`${apiBase}/projects/${projectId}/spaces/commit-geometry`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            geometry: {
              rooms: candidateRooms,
              walls: planPayload.walls ?? [],
              openings: planPayload.openings ?? [],
              columns: planPayload.columns ?? [],
              beams: planPayload.beams ?? [],
              services: planPayload.services ?? [],
              annotations: planPayload.annotations ?? [],
              ceilingHeightMm: planPayload.ceilingHeightMm ?? 2700,
            },
          }),
        }).catch(() => null);
        planResponse = await fetch(`${apiBase}/projects/${projectId}/floor-plan/active`, { headers });
        planPayload = await planResponse.json().catch(() => null);
        selectedRoom = (planPayload?.rooms ?? []).find((room: any) => (String(room.id) === String(planRoomId) || String(room.spaceRecordId) === String(planRoomId))) ?? (planPayload?.rooms ?? [])[0];
      }
      if (!selectedRoom?.spaceRecordId) {
        setPlanStatus('This room is not attached to the active approved plan. Return to Spaces and save the room first.');
        return undefined;
      }

      const modulesResponse = await fetch(`${apiBase}/projects/${projectId}/module-instances?spaceId=${encodeURIComponent(selectedRoom.spaceRecordId)}`, { headers });
      const modulesPayload = await modulesResponse.json().catch(() => null);
      const savedModules = Array.isArray(modulesPayload?.modules) ? modulesPayload.modules : [];
      if (!modulesResponse.ok || savedModules.length === 0) {
        setPlanStatus(modulesPayload?.message ?? 'Save at least one furniture module in this room before compiling its 3D scene.');
        return undefined;
      }
      const readLocalRecord = (key: string): Record<string, any> | null => {
        try {
          const value = JSON.parse(window.localStorage.getItem(key) ?? 'null');
          return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch { return null; }
      };
      const cachedSchedules = readLocalRecord(`ultida.compositionSchedules.${projectId}`);
      const schedules = Array.isArray(planPayload?.sceneDesignInputs?.compositionSchedules)
        ? planPayload.sceneDesignInputs.compositionSchedules : [];
      const moduleWallIds = new Set(savedModules.map((module: any) => module.position_json?.wallId).filter((wallId: unknown): wallId is string => typeof wallId === 'string'));
      const compositionSchedules = schedules.filter((schedule: any) => moduleWallIds.has(String(schedule?.wallId)));
      const cachedSurfaces = readLocalRecord(`ultida.floorSurfaces.${projectId}`);
      const floorCandidates = Array.isArray(planPayload?.sceneDesignInputs?.floorSurfaces)
        ? planPayload.sceneDesignInputs.floorSurfaces : [];
      const floorSurfaces = floorCandidates.filter((surface: any) => String(surface?.roomId) === String(planRoomId));
      const response = await fetch(`${apiBase}/projects/${projectId}/scenes/compile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          roomId: selectedRoom.spaceRecordId,
          moduleInstanceIds: savedModules.map((module: any) => module.id),
          compositionSchedules,
          floorSurfaces,
          designVersion: 'room-design.v1',
          changeReason: 'Compiled from saved room modules, confirmed wall bays, floor finishes, and active approved plan.v1',
        }),
      });
      const payload = await response.json().catch(() => null);
      if (response.ok && payload?.success && payload?.sceneVersion) {
        setSceneApprovalError(null);
        setSceneVersionId(payload.sceneVersion.id);
        setSceneVersionNumber(payload.sceneVersion.version_number);
        const compiledModules = Array.isArray(payload.sceneVersion.scene?.modules) ? payload.sceneVersion.scene.modules : [];
        setSceneModules(compiledModules.map((module: any) => ({ ...module, label: module.label ?? module.family })));
        setSceneMaterials(Array.isArray(payload.materials) ? payload.materials : materials);
        setSceneApproved(false);
        let draftCleanupNotice = '';
        try {
          if (cachedSchedules && compositionSchedules.length) {
            const savedWallIds = new Set(compositionSchedules.map((schedule: any) => String(schedule.wallId)));
            const remainingSchedules = Object.fromEntries(Object.entries(cachedSchedules).filter(([wallId]) => !savedWallIds.has(wallId)));
            if (Object.keys(remainingSchedules).length) window.localStorage.setItem(`ultida.compositionSchedules.${projectId}`, JSON.stringify(remainingSchedules));
            else window.localStorage.removeItem(`ultida.compositionSchedules.${projectId}`);
          }
          if (cachedSurfaces && floorSurfaces.length) {
            const remainingSurfaces = Object.fromEntries(Object.entries(cachedSurfaces).filter(([roomId]) => roomId !== String(planRoomId)));
            if (Object.keys(remainingSurfaces).length) window.localStorage.setItem(`ultida.floorSurfaces.${projectId}`, JSON.stringify(remainingSurfaces));
            else window.localStorage.removeItem(`ultida.floorSurfaces.${projectId}`);
          }
        } catch {
          draftCleanupNotice = ' The room scene is saved, but this browser could not clear its local draft copy.';
        }
        setPlanStatus(`Saved ${compiledModules.length} module${compiledModules.length === 1 ? '' : 's'}, ${compositionSchedules.length} wall schedule${compositionSchedules.length === 1 ? '' : 's'}, and ${floorSurfaces.length} floor finish${floorSurfaces.length === 1 ? '' : 'es'} for ${selectedRoom.name}. Review and approve this scene before rendering.${draftCleanupNotice}`);
        void fetchProjectStatus();
        return payload.sceneVersion.id as string;
      }
      setPlanStatus(payload?.message ?? 'The scene could not be saved. Check the room, plan, and module readiness, then retry.');
    } catch {
      setPlanStatus('The scene service could not be reached. Nothing was compiled or approved; retry when the connection is restored.');
    }
    return undefined;
  }

  const approvingSceneRef = useRef<Promise<boolean> | null>(null);

  async function approveScene(targetSceneVersionId?: string): Promise<boolean> {
    const sceneToApprove = targetSceneVersionId ?? sceneVersionId;
    if (!projectId || !sceneToApprove) {
      setPlanStatus('Compile a saved scene before approval.');
      return false;
    }
    // Short-circuit if already approved for this version and not in-flight
    if (sceneApproved && sceneToApprove === sceneVersionId) {
      return true;
    }
    if (approvingSceneRef.current) return approvingSceneRef.current;

    const approvalPromise = (async () => {
      setSceneApprovalError(null);
      try {
        const accessToken = await getValidToken();
        if (!accessToken) {
          setPlanStatus('Sign in again before approving the saved scene.');
          return false;
        }
        const apiBase = getApiBase();
        const response = await fetch(`${apiBase}/projects/${projectId}/scenes/${sceneToApprove}/approve`, {
          method: 'POST', headers: { Authorization: `Bearer ${accessToken}` },
        });
        const payload = await response.json().catch(() => null);
        if (response.ok && (payload?.success || payload?.alreadyApproved)) {
          setSceneVersionId(sceneToApprove);
          setSceneApproved(true);
          setPlanStatus(`Scene approved and ready for 3D walkthrough.`);
          return true;
        }
        if (payload?.code === 'SCENE_NOT_DRAFT' && sceneApproved) {
          setSceneVersionId(sceneToApprove);
          return true;
        }
        setSceneApprovalError({ code: payload?.code ?? 'SCENE_APPROVAL_FAILED', message: payload?.message ?? 'Approval failed. Check the saved design and retry.', issues: Array.isArray(payload?.issues) ? payload.issues.map((issue: any) => typeof issue === 'string' ? issue : issue.message ?? 'Review this design issue.') : [] });
        setPlanStatus(payload?.message ?? 'The scene could not be approved. Resolve the listed blockers and retry.');
        return false;
      } catch {
        setPlanStatus('The approval service could not be reached. The scene remains unapproved.');
        return false;
      }
    })();
    approvingSceneRef.current = approvalPromise;
    try {
      return await approvalPromise;
    } finally {
      if (approvingSceneRef.current === approvalPromise) approvingSceneRef.current = null;
    }
  }

  const currentStage = activeStageId;

  return (
    <Shell
      sessionEmail={sessionEmail}
      orgName={orgName}
      projectId={projectId}
      projectName={projectName || 'Loading…'}
      workflowStages={stageStatuses}
    >
      {sceneApprovalError && <section role="alert" style={{ padding: 16, margin: 16, border: '1px solid #b45309', borderRadius: 8, background: '#fff7ed', color: '#431407' }}>
        <strong>Design approval needs attention</strong><p>{sceneApprovalError.message}</p><small>{sceneApprovalError.code}</small>
        {!!sceneApprovalError.issues.length && <ul>{sceneApprovalError.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>}
        {['SCENE_PLAN_VERSION_STALE', 'SCENE_MODULE_VERSION_STALE'].includes(sceneApprovalError.code) && <button type="button" disabled={recompilingScene} onClick={async () => {
          setRecompilingScene(true);
          try { const id = await saveScene(sceneVersionId ?? '', sceneModules, sceneMaterials); if (id) setSceneApprovalError(null); }
          finally { setRecompilingScene(false); }
        }}>{recompilingScene ? 'Updating design…' : 'Recompile now'}</button>}
        <button type="button" onClick={() => setSceneApprovalError(null)}>Dismiss</button>
      </section>}
      <Suspense fallback={<RouteLoading label="Loading workspace…" />}><Routes>
        <Route path="brief" element={
          <BriefWorkspace
            projectId={projectId ?? ''}
            initialBrief={brief}
            fileName={planFile?.name}
            status={planStatus}
            onSave={saveBrief}
            onFile={selectPlan}
            // Guided + Auto starts by showing the source immediately. The
            // designer can calibrate and add optional room coverage guides
            // before explicitly starting the durable AI enrichment job.
            onAnalyze={() => navigate(`/projects/${projectId}/plan`)}
          />
        } />
        <Route path="plan" element={
          <PlanReviewWorkspace
            key={`${projectId}:${planSelection.current}:${pdfSheet ?? 0}`}
            pdfSheetCount={isPdfPlan ? pdfSheetCount : 0}
            pdfSheet={pdfSheet}
            onPdfSheetChange={sheet => {
              setPlanPreview(null);
              setAnalysisGuides([]);
              setPdfSheet(sheet);
            }}
            awaitingSourcePreview={(isPdfPlan || isDxfPlan) && !planPreview}
            uploadingSource={uploadingPlan}
            sourceAssetId={sourceAssetId}
            fileName={planFile?.name}
            preview={planPreview}
            status={planStatus}
            analysed={planAnalysed}
            proposals={planProposals}
            analysisIssues={planAnalysisIssues}
            initialSnapshot={demoSnapshot}
            recoveredDraft={recoveredPlanDraft}
            layoutConfig={layoutConfig}
            onFile={selectPlan}
            onAnalyze={() => void analysePlan(true)}
            onStartManualReview={() => void analysePlan(false)}
            onRetryAnalysis={retryPlanAnalysis}
            analysisRetryAvailable={analysisRetryAvailable}
            onApprove={approvePlan}
            onDownloadDxf={downloadPlanDxf}
            onSaveDraft={savePlanDraft}
            onAnalysisGuidesChange={setAnalysisGuides}
            analysisMode={isDxfPlan ? 'offline' : planAnalysisMode}
            onAnalysisModeChange={isDxfPlan ? undefined : setPlanAnalysisMode}
          />
        } />
        <Route path="spaces" element={
          <RoomDesignStudio
            projectId={projectId ?? null}
            spaces={<SpacesWorkspace onReviewSavedRoom={async roomId => await saveScene('spaces.v1', sceneModules, sceneMaterials, roomId)} />}
          />
        } />
        <Route path="layouts" element={<Navigate to={`/projects/${projectId}/spaces?tab=spaces`} replace />} />
        <Route path="modules" element={<Navigate to={`/projects/${projectId}/spaces?pendingModule=1`} replace />} />
        <Route path="modules-legacy" element={<Navigate to="../modules" replace />} />
        <Route path="materials" element={<Navigate to={`/projects/${projectId}/spaces?pendingModule=1`} replace />} />
        <Route path="materials-legacy" element={<Navigate to="../materials" replace />} />
        <Route path="library" element={<ReferenceLibraryWorkspace organizationId={null} projectId={projectId ?? null} />} />
        <Route path="renders" element={<RenderedSpacesLibrary />} />
        <Route path="render" element={<Navigate to="../renders" replace />} />
        <Route path="visualize" element={<Navigate to="../3d" replace />} />
        <Route path="visual" element={<Navigate to="../3d" replace />} />
        <Route path="3d" element={
          <VisualizeStudio
            sceneReady={Boolean(sceneVersionId)}
            sceneApproved={sceneApproved}
            onApproveScene={approveScene}
            projectId={projectId ?? null}
            review={
              <SceneStudio
                sceneVersionId={sceneVersionId}
                projectId={projectId ?? null}
                onCompileScene={async (roomId) => {
                  return await saveScene('spaces.v1', sceneModules, sceneMaterials, roomId);
                }}
              />
            }
            render={<DesignFlowWorkspace stage="Visualize" projectId={projectId ?? null} planApproved={planApproved} briefComplete={briefSaved} sceneVersionId={sceneVersionId} sceneApproved={sceneApproved} modules={sceneModules} materials={sceneMaterials} onSceneCreated={saveScene} onSceneApproved={approveScene} />}
            laminate={<DesignFlowWorkspace stage="Visualize" projectId={projectId ?? null} planApproved={planApproved} briefComplete={briefSaved} sceneVersionId={sceneVersionId} sceneApproved={sceneApproved} modules={sceneModules} materials={sceneMaterials} onSceneCreated={saveScene} onSceneApproved={approveScene} />}
          />
        } />
        <Route path="design" element={<Navigate to={`/projects/${projectId}/spaces?pendingModule=1`} replace />} />
        <Route path="design-legacy" element={<Navigate to={`/projects/${projectId}/spaces?pendingModule=1`} replace />} />
        {/* /production → silent redirect to Cutlist & Drawings */}
        <Route path="production" element={<Navigate to={`/projects/${projectId}/drawings`} replace />} />
        {/* /drawings = primary Cutlist Studio */}
        <Route path="drawings" element={<ProductionWorkspace projectId={projectId ?? ''} sceneVersionId={sceneVersionId} sceneApproved={sceneApproved} modules={sceneModules} materials={sceneMaterials} onSceneRevisionCreated={(id) => { setSceneVersionId(id); setSceneApproved(false); }} onSceneCreated={saveScene} onSceneApproved={async () => { await approveScene(); }} initialTab="release" />} />

        <Route path="estimate" element={
          <CommercialWorkspace
            projectId={projectId ?? null}
            briefSaved={briefSaved}
            planApproved={planApproved}
            sceneVersionId={sceneVersionId}
            moduleCount={sceneModules.length}
          />
        } />
        {/* /presentation → redirect to estimate (Estimate & Delivery) */}
        <Route path="pipeline" element={<PipelineWorkspace />} />
        <Route path="presentation" element={<Navigate to={`/projects/${projectId}/estimate`} replace />} />
        {/* Default: redirect to brief */}
        <Route index element={<Navigate to="brief" replace />} />
        <Route path="*" element={<Navigate to="brief" replace />} />

      </Routes></Suspense>
    </Shell>
  );
}

function SandboxToolWrapper({ title, stageRecommendation, children }: { title: string; stageRecommendation: string; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: '100%' }}>
      <div style={{
        margin: '12px 16px 0',
        padding: '10px 16px',
        borderRadius: 8,
        background: '#fffbeb',
        border: '1px solid #fef3c7',
        color: '#92400e',
        fontSize: 12.5,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
      }}>
        <div>
          <strong style={{ color: '#78350f' }}>Sandbox Mode — {title} (Not attached to a project)</strong>
          <span style={{ marginLeft: 8, color: '#b45309' }}>{stageRecommendation}</span>
        </div>
        <Link to="/projects" style={{ padding: '4px 10px', borderRadius: 6, background: '#f59e0b', color: '#1c1917', fontWeight: 700, textDecoration: 'none', fontSize: 11.5 }}>
          Open Projects
        </Link>
      </div>
      <div style={{ flex: 1 }}>{children}</div>
    </div>
  );
}

// ─── Dashboard shell (non-project routes) ─────────────────────────
function DashboardShell({ sessionEmail, orgName, onStudioIdentitySaved }: { sessionEmail: string; orgName: string; onStudioIdentitySaved?: (name: string) => void }) {
  const navigate = useNavigate();
  return (
    <Shell sessionEmail={sessionEmail} orgName={orgName} onNewProject={() => navigate('/projects')}>
      <Suspense fallback={<RouteLoading label="Loading studio…" />}><Routes>
        <Route index element={<StudioDashboard orgName={orgName} />} />
        <Route path="projects" element={<ProjectDashboard sessionEmail={sessionEmail} orgName={orgName} />} />
        <Route path="pipeline" element={<PipelineWorkspace />} />
        <Route path="tools/cnc" element={<CncPatternStudio />} />
        <Route path="tools/cutlist" element={<CutlistStudio />} />
        <Route path="tools/cutlist-studio" element={<CutlistStudio />} />
        <Route path="tools/modules" element={<SandboxToolWrapper title="Module Planner" stageRecommendation="For real project casework, place modules inside Stage 2: Rooms & Spaces."><ModularUnitPlanner /></SandboxToolWrapper>} />
        <Route path="tools/calendar" element={<StudioOperations initialTab="calendar" />} />
        <Route path="tools/invoices" element={<StudioOperations initialTab="invoices" />} />
        <Route path="tools/aura" element={<AuraChat />} />
        <Route path="tools/render" element={<SandboxToolWrapper title="Render Studio" stageRecommendation="For real project 3D renders, approve your scene in Stage 3: 3D Scene."><RenderLauncher /></SandboxToolWrapper>} />
        <Route path="tools/measurements" element={<MeasurementConverter />} />
        <Route path="tools/converter" element={<MeasurementConverter />} />
        <Route path="tools/room-builder" element={<SandboxToolWrapper title="Room Builder" stageRecommendation="For real project floor plans, configure rooms in Stage 2: Rooms & Spaces."><RoomBuilder /></SandboxToolWrapper>} />
        <Route path="tools/skp" element={<SketchupCodeStudio />} />
        <Route path="tools/sketchup-generator" element={<SketchupCodeStudio />} />
        <Route path="library" element={<ReferenceLibraryWorkspace organizationId={null} projectId={null} />} />
        <Route path="renders" element={<RenderedSpacesLibrary />} />
        <Route path="library/renders" element={<RenderedSpacesLibrary />} />
        <Route path="templates" element={<Navigate to="/library" replace />} />
        <Route path="modules" element={<Navigate to="/library" replace />} />
        <Route path="materials" element={<Navigate to="/library" replace />} />
        <Route path="rules" element={<RulesWorkspace organizationId={null} />} />
        <Route path="team" element={<TeamWorkspace organizationId={null} />} />
        <Route path="settings" element={<SettingsWorkspace organizationId={null} orgName={orgName} onStudioIdentitySaved={onStudioIdentitySaved} />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes></Suspense>
    </Shell>
  );
}

function RouteLoading({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        minHeight: 340,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 16,
        padding: '32px 16px',
      }}
    >
      <div style={{ position: 'relative', width: 52, height: 52, display: 'grid', placeItems: 'center' }}>
        <div style={{
          position: 'absolute',
          inset: 0,
          borderRadius: '50%',
          border: '2.5px solid rgba(197, 156, 45, 0.16)',
          borderTopColor: 'var(--gold)',
          animation: 'ultida-spin 0.85s cubic-bezier(0.4, 0, 0.2, 1) infinite'
        }} />
        <div style={{
          width: 32,
          height: 32,
          borderRadius: 8,
          background: 'linear-gradient(135deg, var(--gold) 0%, var(--gold-dim) 100%)',
          display: 'grid',
          placeItems: 'center',
          color: '#1a1208',
          fontWeight: 900,
          fontSize: 14,
          boxShadow: '0 2px 8px rgba(197, 156, 45, 0.35)'
        }}>U</div>
      </div>
      <div style={{ textAlign: 'center' }}>
        <span style={{
          display: 'block',
          fontSize: 13.5,
          fontWeight: 700,
          color: 'var(--brown-mid)',
          letterSpacing: '0.02em',
          marginBottom: 4
        }}>
          {label}
        </span>
        <span style={{
          display: 'block',
          fontSize: 11,
          fontWeight: 600,
          color: 'var(--text-muted)',
          letterSpacing: '0.06em',
          textTransform: 'uppercase'
        }}>
          ULTIDA Design OS
        </span>
      </div>
    </div>
  );
}

// ─── Root App ──────────────────────────────────────────────────────
export function App() {
  const [sessionEmail, setSessionEmail] = useState<string | null>(null);
  const [orgName, setOrgName] = useState<string>(() => window.localStorage.getItem('ultida_studio_name') || '');
  const navigate = useNavigate();

  // Server-validated access token. Unlike getSession() (which reads a possibly
  // stale localStorage token), this rejects expired/corrupt sessions and clears
  // client state so protected project writes never use a false identity.
  const getValidToken = async (): Promise<string | null> => {
    if (!supabase) return null;
    try {
      const { data, error } = await supabase.auth.getUser();
      if (error || !data.user) {
        void supabase.auth.signOut().catch(() => {});
        setSessionEmail(null);
        return null;
      }
      return (await supabase.auth.getSession()).data.session?.access_token ?? null;
    } catch {
      return null;
    }
  };

  // Supabase auth listener
  useEffect(() => {
    if (!supabase) return;

    // Check existing session
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session?.user?.email) {
        setSessionEmail(session.user.email);
        void fetchOrgName(session.user.id);
      }
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSessionEmail(session?.user?.email ?? null);
      if (session?.user?.id) {
        void fetchOrgName(session.user.id);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  async function fetchOrgName(userId: string) {
    if (!supabase) return;
    const { data } = await supabase
      .from('organization_members')
      .select('organizations(name)')
      .eq('user_id', userId)
      .limit(1)
      .single();
    if (data) {
      const orgData = data.organizations as any;
      const fetchedName = Array.isArray(orgData) ? orgData[0]?.name : orgData?.name;
      if (fetchedName && !window.localStorage.getItem('ultida_studio_name')) {
        setOrgName(fetchedName);
      }
    }
  }


  // Not authenticated
  if (!sessionEmail) {
    // These are deliberately local-first utilities. They never call providers,
    // write shared data, or claim a production result; sign-in is required as
    // soon as a draft is attached to a studio project.
    if (['/tools/room-builder', '/tools/measurements', '/tools/cnc', '/tools/cutlist'].includes(window.location.pathname)) {
      return <Suspense fallback={<RouteLoading label="Loading tool…" />}><Routes>
        <Route path="/tools/room-builder" element={<RoomBuilder />} />
        <Route path="/tools/measurements" element={<MeasurementConverter />} />
        <Route path="/tools/cnc" element={<CncPatternStudio />} />
        <Route path="/tools/cutlist" element={<CutlistStudio />} />
      </Routes></Suspense>;
    }
    return <SignInScreen onSuccess={(email) => {
      setSessionEmail(email);
      navigate('/');
    }} />;
  }

  return (
    <Routes>
      {/* Project workspace — nested routes handle the 11 stages */}
      <Route path="/projects/:projectId/*" element={
        <ProjectWorkspace sessionEmail={sessionEmail} orgName={orgName} setSessionEmail={setSessionEmail} localDemoMode={localDemoMode} />
      } />

      {/* All other routes use the dashboard shell */}
      <Route path="/*" element={
        <DashboardShell sessionEmail={sessionEmail} orgName={orgName} onStudioIdentitySaved={setOrgName} />
      } />
    </Routes>
  );
}
