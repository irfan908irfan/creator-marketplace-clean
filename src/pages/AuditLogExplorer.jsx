import React, { useState, useMemo } from 'react';
import {
  ALLOWED_ACTOR_ROLES,
  ALLOWED_TARGET_MODELS,
  ALLOWED_RETENTION_CATEGORIES,
  DEFAULT_RETENTION_DAYS,
  buildAuditLogPayload,
  sanitizeDetails
} from '../utils/auditLogUtils';

const SAMPLE_LOGS = [
  {
    _id: 'aud_101',
    tenantId: 'default-tenant',
    actorRole: 'SuperAdmin',
    actorId: '65f1a2b3c4d5e6f7a8b9c0d1',
    action: 'SETTLE_CREATOR_PAYOUT',
    targetModel: 'Creator',
    targetId: '65f1a2b3c4d5e6f7a8b9c0d2',
    createdAt: '2026-11-29T11:20:00.000Z',
    metadata: {
      reason: 'Monthly JazzCash payout batch',
      retention: { category: 'financial', archiveAfterDays: 730 },
      extra: {
        tags: ['payout', 'jazzcash', 'settled'],
        details: { amountPaisa: 250000 }
      }
    }
  },
  {
    _id: 'aud_102',
    tenantId: 'default-tenant',
    actorRole: 'Admin',
    actorId: '65f1a2b3c4d5e6f7a8b9c0d3',
    action: 'UPDATE_ORDER_STATUS',
    targetModel: 'Order',
    targetId: '65f1a2b3c4d5e6f7a8b9c0d4',
    createdAt: '2026-11-29T10:05:00.000Z',
    metadata: {
      reason: 'Dispatched via TCS',
      changes: {
        fields: [
          {
            field: 'orderStatus',
            oldValue: 'Confirmed',
            newValue: 'Dispatched'
          }
        ]
      },
      retention: { category: 'standard', archiveAfterDays: 365 },
      extra: { tags: ['order', 'dispatch'], details: {} }
    }
  }
];

const PRESETS = {
  payout: {
    actorRole: 'Admin',
    actorId: '65f1a2b3c4d5e6f7a8b9c0d1',
    action: 'verify creator payout',
    targetModel: 'Creator',
    targetId: '65f1a2b3c4d5e6f7a8b9c0d2',
    reason: 'Verified account title & JazzCash wallet',
    retentionCategory: 'financial',
    archiveAfterDays: 730,
    tagsInput: 'payout, verification, security',
    rawDetailsJson: JSON.stringify(
      {
        wallet: '03001234567',
        password: 'super-secret-password',
        apiKey: 'sk_live_99999',
        nested: { token: 'jwt-secret-value', verified: true }
      },
      null,
      2
    )
  },
  systemSync: {
    actorRole: 'System',
    actorId: 'SYSTEM',
    action: 'rotate webhook signing keys',
    targetModel: 'System',
    targetId: '',
    reason: 'Automated scheduled security rotation',
    retentionCategory: 'security',
    archiveAfterDays: 730,
    tagsInput: 'security, rotation, system',
    rawDetailsJson: JSON.stringify(
      {
        rotatedBy: 'scheduler',
        secret: 'whsec_live_12345',
        status: 'ok'
      },
      null,
      2
    )
  }
};

export default function AuditLogExplorer({ onSubmitAuditPayload }) {
  const [form, setForm] = useState({
    tenantId: 'default-tenant',
    ...PRESETS.payout
  });

  const [logs, setLogs] = useState(SAMPLE_LOGS);
  const [filterText, setFilterText] = useState('');
  const [jsonError, setJsonError] = useState('');
  const [statusBanner, setStatusBanner] = useState(null);

  const parsedDetails = useMemo(() => {
    try {
      const obj = JSON.parse(form.rawDetailsJson || '{}');
      return { ok: true, value: sanitizeDetails(obj), error: '' };
    } catch (err) {
      return {
        ok: false,
        value: {},
        error: `Invalid JSON in details: ${err.message}`
      };
    }
  }, [form.rawDetailsJson]);

  const built = useMemo(() => {
    return buildAuditLogPayload({
      tenantId: form.tenantId,
      actorRole: form.actorRole,
      actorId: form.actorId,
      action: form.action,
      targetModel: form.targetModel,
      targetId: form.targetId,
      reason: form.reason,
      tags: form.tagsInput.split(','),
      details: parsedDetails.ok ? parsedDetails.value : {},
      retention: {
        category: form.retentionCategory,
        archiveAfterDays: Number(form.archiveAfterDays || 365)
      }
    });
  }, [form, parsedDetails]);

  const filteredLogs = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter(
      (l) =>
        l.action.toLowerCase().includes(q) ||
        l.actorRole.toLowerCase().includes(q) ||
        l.targetModel.toLowerCase().includes(q) ||
        (l.metadata?.reason || '').toLowerCase().includes(q) ||
        (l.metadata?.extra?.tags || []).some((tag) =>
          tag.toLowerCase().includes(q)
        )
    );
  }, [logs, filterText]);

  const applyPreset = (key) => {
    const preset = PRESETS[key];
    if (!preset) return;
    setJsonError('');
    setStatusBanner(null);
    setForm((prev) => ({
      ...prev,
      ...preset
    }));
  };

  const handleActorRoleChange = (nextRole) => {
    setForm((prev) => ({
      ...prev,
      actorRole: nextRole,
      actorId:
        nextRole === 'System'
          ? 'SYSTEM'
          : prev.actorId === 'SYSTEM'
            ? ''
            : prev.actorId
    }));
  };

  const handleTargetModelChange = (nextModel) => {
    setForm((prev) => ({
      ...prev,
      targetModel: nextModel,
      targetId: nextModel === 'System' ? '' : prev.targetId
    }));
  };

  const handleRetentionCategoryChange = (nextCategory) => {
    setForm((prev) => ({
      ...prev,
      retentionCategory: nextCategory,
      archiveAfterDays: DEFAULT_RETENTION_DAYS[nextCategory] || 365
    }));
  };

  const handleCopyPayload = async () => {
    const serialized = JSON.stringify(built.data, null, 2);
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(serialized);
        setStatusBanner({
          type: 'success',
          text: 'Sanitized payload copied to clipboard.'
        });
      }
    } catch {
      setStatusBanner({
        type: 'error',
        text: 'Clipboard access is unavailable on this browser.'
      });
    }
  };

  const handleRecordPreviewLog = (e) => {
    e.preventDefault();
    if (!parsedDetails.ok) {
      setJsonError(parsedDetails.error);
      return;
    }
    setJsonError('');

    if (!built.valid) {
      setStatusBanner({ type: 'error', text: built.errors.join(' ') });
      return;
    }

    if (onSubmitAuditPayload) {
      onSubmitAuditPayload(built.data);
    }

    const newEntry = {
      ...built.data,
      _id: `aud_${Date.now()}`,
      createdAt: new Date().toISOString()
    };

    setLogs((prev) => [newEntry, ...prev]);
    setStatusBanner({
      type: 'success',
      text: `Audit event "${built.data.action}" normalized & sensitive keys redacted.`
    });
  };

  return (
    <div style={styles.wrap}>
      <div style={styles.topBar}>
        <div>
          <h2 style={{ margin: 0 }}>Audit Log Sanitizer, Redaction & Trail</h2>
          <small style={{ color: '#64748b' }}>
            Immutable Audit Schema • Secret Redaction • Retention Policies
          </small>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            style={styles.presetBtn}
            onClick={() => applyPreset('payout')}
          >
            Preset: Payout + Secrets
          </button>
          <button
            type="button"
            style={styles.presetBtn}
            onClick={() => applyPreset('systemSync')}
          >
            Preset: System Rotation
          </button>
        </div>
      </div>

      {statusBanner && (
        <div
          style={{
            ...styles.alert,
            background: statusBanner.type === 'error' ? '#fee2e2' : '#dcfce7',
            color: statusBanner.type === 'error' ? '#991b1b' : '#166534'
          }}
        >
          {statusBanner.text}
        </div>
      )}

      <div style={styles.grid}>
        <form onSubmit={handleRecordPreviewLog} style={styles.card}>
          <h3 style={styles.title}>Audit Event Payload Builder</h3>

          <div style={styles.formGrid}>
            <div>
              <label style={styles.label}>Actor Role</label>
              <select
                style={styles.input}
                value={form.actorRole}
                onChange={(e) => handleActorRoleChange(e.target.value)}
              >
                {ALLOWED_ACTOR_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={styles.label}>Actor ID</label>
              <input
                style={styles.input}
                disabled={form.actorRole === 'System'}
                placeholder={
                  form.actorRole === 'System' ? 'SYSTEM' : 'Actor ObjectId'
                }
                value={form.actorId}
                onChange={(e) => setForm({ ...form, actorId: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>Action (Normalized UPPER_SNAKE)</label>
              <input
                style={styles.input}
                value={form.action}
                onChange={(e) => setForm({ ...form, action: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>Target Model</label>
              <select
                style={styles.input}
                value={form.targetModel}
                onChange={(e) => handleTargetModelChange(e.target.value)}
              >
                {ALLOWED_TARGET_MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label style={styles.label}>Target ID</label>
              <input
                style={styles.input}
                disabled={form.targetModel === 'System'}
                placeholder={
                  form.targetModel === 'System'
                    ? 'Not required for System'
                    : 'Target ObjectId'
                }
                value={form.targetId}
                onChange={(e) => setForm({ ...form, targetId: e.target.value })}
              />
            </div>
            <div>
              <label style={styles.label}>Retention Category</label>
              <select
                style={styles.input}
                value={form.retentionCategory}
                onChange={(e) => handleRetentionCategoryChange(e.target.value)}
              >
                {ALLOWED_RETENTION_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ marginTop: '10px' }}>
            <label style={styles.label}>Reason</label>
            <input
              style={styles.input}
              value={form.reason}
              onChange={(e) => setForm({ ...form, reason: e.target.value })}
            />
          </div>

          <div style={{ marginTop: '10px' }}>
            <label style={styles.label}>Tags (Comma-separated)</label>
            <input
              style={styles.input}
              value={form.tagsInput}
              onChange={(e) => setForm({ ...form, tagsInput: e.target.value })}
            />
          </div>

          <div style={{ marginTop: '10px' }}>
            <label style={styles.label}>
              Details JSON (Secrets auto-redacted)
            </label>
            <textarea
              rows={6}
              style={{
                ...styles.input,
                fontFamily: 'monospace',
                fontSize: '12px'
              }}
              value={form.rawDetailsJson}
              onChange={(e) =>
                setForm({ ...form, rawDetailsJson: e.target.value })
              }
            />
            {(jsonError || !parsedDetails.ok) && (
              <div
                style={{
                  color: '#b91c1c',
                  fontSize: '12px',
                  marginTop: '4px'
                }}
              >
                {jsonError || parsedDetails.error}
              </div>
            )}
          </div>

          {!built.valid && (
            <div
              style={{ color: '#b91c1c', fontSize: '12px', marginTop: '8px' }}
            >
              {built.errors.join(' • ')}
            </div>
          )}

          <button type="submit" style={styles.primaryBtn}>
            Sanitize & Append Preview Log
          </button>

          <div style={{ marginTop: '12px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '4px'
              }}
            >
              <label style={{ ...styles.label, marginBottom: 0 }}>
                Sanitized Payload Preview
              </label>
              <button
                type="button"
                style={styles.copyBtn}
                onClick={handleCopyPayload}
              >
                Copy JSON
              </button>
            </div>
            <pre style={styles.codeBox}>
              {JSON.stringify(built.data, null, 2)}
            </pre>
          </div>
        </form>

        <div style={styles.card}>
          <h3 style={styles.title}>Audit Trail ({filteredLogs.length})</h3>
          <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
            <input
              style={styles.input}
              placeholder="Filter by action, role, target, tag, or reason..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            {filterText && (
              <button
                type="button"
                style={styles.clearBtn}
                onClick={() => setFilterText('')}
              >
                Clear
              </button>
            )}
          </div>

          {filteredLogs.length === 0 ? (
            <p style={{ fontSize: '13px', color: '#64748b' }}>
              No matching audit logs found.
            </p>
          ) : (
            filteredLogs.map((log) => {
              const detailsObj = log.metadata?.extra?.details;
              const hasDetails =
                detailsObj &&
                typeof detailsObj === 'object' &&
                Object.keys(detailsObj).length > 0;

              return (
                <div key={log._id} style={styles.logItem}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: '8px',
                      alignItems: 'center'
                    }}
                  >
                    <strong>{log.action}</strong>
                    <span style={styles.roleBadge}>{log.actorRole}</span>
                  </div>
                  <div
                    style={{
                      fontSize: '12px',
                      color: '#475569',
                      marginTop: '4px'
                    }}
                  >
                    Target: <b>{log.targetModel}</b> ({log.targetId || 'system'})
                    • Retention:{' '}
                    <b>{log.metadata?.retention?.category || 'standard'}</b> (
                    {log.metadata?.retention?.archiveAfterDays ?? 365}d)
                  </div>
                  {log.metadata?.reason && (
                    <div
                      style={{
                        fontSize: '13px',
                        color: '#1e293b',
                        marginTop: '4px'
                      }}
                    >
                      {log.metadata.reason}
                    </div>
                  )}
                  {hasDetails && (
                    <pre style={styles.miniCode}>
                      {JSON.stringify(detailsObj, null, 2)}
                    </pre>
                  )}
                  {Array.isArray(log.metadata?.extra?.tags) &&
                    log.metadata.extra.tags.length > 0 && (
                      <div
                        style={{
                          display: 'flex',
                          gap: '6px',
                          flexWrap: 'wrap',
                          marginTop: '6px'
                        }}
                      >
                        {log.metadata.extra.tags.map((t) => (
                          <span key={t} style={styles.tag}>
                            #{t}
                          </span>
                        ))}
                      </div>
                    )}
                  {log.createdAt && (
                    <div
                      style={{
                        fontSize: '11px',
                        color: '#94a3b8',
                        marginTop: '6px'
                      }}
                    >
                      {new Date(log.createdAt).toLocaleString()}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}

const styles = {
  wrap: {
    fontFamily: 'system-ui, -apple-system, sans-serif',
    maxWidth: '1080px',
    margin: '0 auto',
    padding: '16px',
    color: '#0f172a'
  },
  topBar: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '10px',
    marginBottom: '14px'
  },
  presetBtn: {
    padding: '6px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    background: '#fff',
    color: '#334155',
    fontSize: '12px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  copyBtn: {
    padding: '3px 8px',
    borderRadius: '5px',
    border: '1px solid #cbd5e1',
    background: '#f8fafc',
    color: '#0f172a',
    fontSize: '11px',
    fontWeight: 600,
    cursor: 'pointer'
  },
  alert: {
    padding: '10px 14px',
    borderRadius: '8px',
    marginBottom: '12px',
    fontSize: '13px',
    fontWeight: 600
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))',
    gap: '16px'
  },
  card: {
    background: '#fff',
    border: '1px solid #e2e8f0',
    borderRadius: '12px',
    padding: '16px'
  },
  title: { marginTop: 0, marginBottom: '12px', fontSize: '16px' },
  formGrid: {
    display: 'grid',
    gridTemplateColumns: '1fr 1fr',
    gap: '10px'
  },
  label: {
    display: 'block',
    fontSize: '12px',
    fontWeight: 600,
    marginBottom: '4px',
    color: '#475569'
  },
  input: {
    width: '100%',
    padding: '8px 10px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    fontSize: '13px',
    boxSizing: 'border-box'
  },
  clearBtn: {
    padding: '8px 12px',
    borderRadius: '6px',
    border: '1px solid #cbd5e1',
    background: '#f8fafc',
    color: '#334155',
    fontWeight: 600,
    fontSize: '12px',
    cursor: 'pointer'
  },
  primaryBtn: {
    marginTop: '12px',
    width: '100%',
    padding: '10px',
    borderRadius: '8px',
    border: 'none',
    background: '#0f172a',
    color: '#fff',
    fontWeight: 700,
    cursor: 'pointer'
  },
  codeBox: {
    background: '#0f172a',
    color: '#e2e8f0',
    padding: '10px',
    borderRadius: '8px',
    fontSize: '11px',
    overflowX: 'auto',
    maxHeight: '240px',
    margin: 0
  },
  miniCode: {
    background: '#f1f5f9',
    color: '#0f172a',
    padding: '8px',
    borderRadius: '6px',
    fontSize: '11px',
    overflowX: 'auto',
    margin: '6px 0 0'
  },
  logItem: {
    padding: '10px',
    borderRadius: '8px',
    border: '1px solid #e2e8f0',
    background: '#f8fafc',
    marginBottom: '10px'
  },
  roleBadge: {
    fontSize: '11px',
    background: '#ede9fe',
    color: '#5b21b6',
    padding: '2px 8px',
    borderRadius: '999px',
    fontWeight: 700
  },
  tag: {
    fontSize: '11px',
    background: '#e2e8f0',
    color: '#334155',
    padding: '2px 7px',
    borderRadius: '999px'
  }
};
