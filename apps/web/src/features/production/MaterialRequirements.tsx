import { useEffect, useState } from 'react';
import type { buildMaterialRequirements } from '@ultida/drawing-core';
import { getApiBase } from '../../lib/api-base';
import { supabase } from '../../lib/supabase';

type Requirements = ReturnType<typeof buildMaterialRequirements>;

export function MaterialRequirements({ projectId, sceneVersionId }: { projectId: string; sceneVersionId: string }) {
  const [requirements, setRequirements] = useState<Requirements | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setRequirements(null);
    void (async () => {
      try {
        const session = await supabase?.auth.getSession();
        const token = session?.data.session?.access_token;
        if (!token) throw new Error('Sign in to calculate material requirements.');
        const response = await fetch(`${getApiBase()}/projects/${projectId}/scenes/${sceneVersionId}/production/material-requirements`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        const payload = await response.json();
        if (!response.ok || payload.requirements?.sceneVersionId !== sceneVersionId) {
          throw new Error(payload.message ?? 'Material requirements for this revision are unavailable.');
        }
        if (!controller.signal.aborted) setRequirements(payload.requirements);
      } catch (error) {
        if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Material requirements could not be loaded.');
      }
    })();
    return () => controller.abort();
  }, [projectId, sceneVersionId, attempt]);

  return <section className="release-section" aria-label="Material requirements">
    <h4>Material requirements</h4>
    {error && <p role="alert">{error} <button type="button" onClick={() => setAttempt(current => current + 1)}>Retry</button></p>}
    {!requirements && !error && <p role="status">Calculating materials from the approved design…</p>}
    {requirements && <>
      <p>Revision {requirements.sceneVersionId.slice(0, 8)} · Nesting quantities before purchasing allowance</p>
      {requirements.unresolvedFacePanelIds.length > 0 && <p role="status">
        {requirements.unresolvedFacePanelIds.length} panels still need face assignments. Complete them before ordering laminate.
      </p>}
      {requirements.excludedModules.length > 0 && <details>
        <summary>{requirements.excludedModules.length} units excluded from this manufacturing scope</summary>
        <ul>{requirements.excludedModules.map(unit => <li key={unit.moduleId}>{unit.moduleName ?? unit.family} · {unit.reason}</li>)}</ul>
      </details>}
      {requirements.warnings.length > 0 && <ul>{requirements.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      {requirements.sheets.length > 0 ? <div style={{ overflowX: 'auto' }}>
        <table className="production-table">
          <thead><tr><th scope="col">Stock</th><th scope="col">Size (mm)</th><th scope="col">Demand (m²)</th><th scope="col">Nested sheets</th><th scope="col">Sources</th></tr></thead>
          <tbody>{requirements.sheets.map(row => <tr key={row.sheetIds[0]}>
            <th scope="row">{row.code}<br /><small>{row.kind === 'loose-laminate' ? 'Loose laminate'
              : row.kind === 'prelaminated' ? `Prelaminated · ${row.faceA ?? 'bare'} / ${row.faceB ?? 'bare'}` : 'Substrate'}</small></th>
            <td>{row.widthMm} × {row.lengthMm} × {row.thicknessMm}</td>
            <td>{row.usedAreaSqm}</td>
            <td>{row.nestedSheets}</td>
            <td><details><summary>{row.moduleIds.length} cabinets · {row.panelIds.length} panels</summary>
              <p>Cabinet IDs {row.moduleIds.join(', ')}</p><p>Panel IDs {row.panelIds.join(', ')}</p>
            </details></td>
          </tr>)}</tbody>
        </table>
      </div> : <p>No sheet material was calculated for this revision.</p>}
      <p>The production workbook includes these quantities, hardware, edge banding and panel details.</p>
    </>}
  </section>;
}
