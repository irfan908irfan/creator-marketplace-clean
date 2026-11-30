/**
 * Frontend Audit Log Sanitizer, Redactor & Payload Builder
 * Synced with AuditLog Mongoose Schema
 */

export const DEFAULT_TENANT_ID = 'default-tenant';

export const ALLOWED_ACTOR_MODELS = ['Creator', 'Customer', 'SystemActor'];
export const ALLOWED_ACTOR_ROLES = [
  'Creator',
  'Admin',
  'SuperAdmin',
  'Customer',
  'System'
];
export const ALLOWED_TARGET_MODELS = [
  'Creator',
  'Customer',
  'Order',
  'Product',
  'Coupon',
  'System'
];
export const ALLOWED_RETENTION_CATEGORIES = [
  'standard',
  'financial',
  'security',
  'compliance',
  'critical'
];

export const DEFAULT_RETENTION_DAYS = {
  standard: 365,
  financial: 730,
  security: 730,
  compliance: 1825,
  critical: 2555
};

export const ACTION_PATTERN =
  /^(?:[A-Z0-9]{2}|[A-Z0-9][A-Z0-9_.-]{0,98}[A-Z0-9])$/;

export const MAX_TAG_LENGTH = 50;
export const MAX_TAGS = 20;
export const MAX_FIELDS_CHANGED = 100;
export const MAX_DETAILS_DEPTH = 10;
export const MAX_KEYS_PER_OBJECT = 250;
export const MAX_ARRAY_ITEMS = 200;
export const MAX_STRING_LENGTH = 1000;

export const REDACTED_KEYS = new Set([
  'password',
  'passwordhash',
  'passwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'authorization',
  'cookie',
  'apikey',
  'api_key',
  'accesskey',
  'privatekey',
  'credential',
  'cardnumber',
  'cvv',
  'securitycode'
]);

const SENSITIVE_KEY_REGEX =
  /(?:password|passwd|token|secret|authorization|cookie|api.?key|access.?key|private.?key|refresh|credential|card.?number|cvv|security.?code)/i;

export function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function stripControlChars(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

export function normalizeTenantId(value) {
  if (typeof value !== 'string') return DEFAULT_TENANT_ID;
  const cleaned = stripControlChars(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);
  return cleaned || DEFAULT_TENANT_ID;
}

export function normalizeAction(value) {
  if (typeof value !== 'string') return '';
  return stripControlChars(value)
    .toUpperCase()
    .replace(/\s+/g, '_')
    .replace(/[^A-Z0-9_.-]/g, '')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 100);
}

export function sanitizeAuditTag(value) {
  if (typeof value !== 'string') return '';
  return stripControlChars(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_TAG_LENGTH);
}

export function isSensitiveKey(key) {
  if (typeof key !== 'string') return false;
  const lower = key.toLowerCase();
  return REDACTED_KEYS.has(lower) || SENSITIVE_KEY_REGEX.test(lower);
}

/**
 * Deeply sanitizes and redacts sensitive fields in audit details/changes.
 */
export function sanitizeDetails(input, depth = 0, seen = new WeakSet()) {
  if (input === null || input === undefined) return null;

  if (typeof input === 'string') {
    return stripControlChars(input).slice(0, MAX_STRING_LENGTH);
  }

  if (typeof input === 'number' || typeof input === 'boolean') {
    return input;
  }

  if (typeof input === 'bigint') {
    return input.toString();
  }

  if (typeof input === 'function') return '[FunctionOmitted]';
  if (typeof input === 'symbol') return '[SymbolOmitted]';

  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input.toISOString();
  }

  if (depth >= MAX_DETAILS_DEPTH) {
    return { _truncatedAtDepth: MAX_DETAILS_DEPTH };
  }

  if (typeof input !== 'object') return '[UnsupportedValue]';

  if (seen.has(input)) return '[CircularReference]';
  seen.add(input);

  if (Array.isArray(input)) {
    const sliced = input
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeDetails(item, depth + 1, seen));

    if (input.length > MAX_ARRAY_ITEMS) {
      sliced.push({ _truncatedArrayItems: input.length - MAX_ARRAY_ITEMS });
    }

    seen.delete(input);
    return sliced;
  }

  if (isPlainObject(input)) {
    const output = {};
    const entries = Object.entries(input);
    const limit = Math.min(entries.length, MAX_KEYS_PER_OBJECT);

    for (let i = 0; i < limit; i += 1) {
      const [rawKey, rawVal] = entries[i];
      const cleanKey = stripControlChars(String(rawKey)).slice(0, 80);

      if (!cleanKey || cleanKey.startsWith('$') || cleanKey.includes('.')) {
        continue;
      }

      if (isSensitiveKey(cleanKey)) {
        output[cleanKey] = '[REDACTED]';
        continue;
      }

      output[cleanKey] = sanitizeDetails(rawVal, depth + 1, seen);
    }

    if (entries.length > MAX_KEYS_PER_OBJECT) {
      output._truncatedKeysCount = entries.length - MAX_KEYS_PER_OBJECT;
    }

    seen.delete(input);
    return output;
  }

  seen.delete(input);
  return '[UnsupportedObject]';
}

export function inferActorModel(actorRole, explicitModel) {
  if (explicitModel && ALLOWED_ACTOR_MODELS.includes(explicitModel)) {
    return explicitModel;
  }
  if (actorRole === 'Customer') return 'Customer';
  if (actorRole === 'System') return 'SystemActor';
  return 'Creator';
}

export function normalizeAuditMetadata(rawMetadata = {}) {
  const meta = isPlainObject(rawMetadata) ? rawMetadata : {};
  const changes = isPlainObject(meta.changes) ? meta.changes : {};
  const context = isPlainObject(meta.context) ? meta.context : {};
  const client = isPlainObject(context.client) ? context.client : {};
  const extra = isPlainObject(meta.extra) ? meta.extra : {};
  const retention = isPlainObject(meta.retention) ? meta.retention : {};

  const rawFields = Array.isArray(changes.fields)
    ? changes.fields.slice(0, MAX_FIELDS_CHANGED)
    : [];

  const fields = rawFields.map((entry) => {
    const item = isPlainObject(entry) ? entry : {};
    return {
      field:
        typeof item.field === 'string'
          ? stripControlChars(item.field).slice(0, 120)
          : '',
      oldValue: sanitizeDetails(item.oldValue ?? null),
      newValue: sanitizeDetails(item.newValue ?? null)
    };
  });

  const tags = Array.isArray(extra.tags)
    ? [...new Set(extra.tags.map(sanitizeAuditTag).filter(Boolean))].slice(
        0,
        MAX_TAGS
      )
    : [];

  const rawCat =
    typeof retention.category === 'string'
      ? stripControlChars(retention.category).toLowerCase()
      : 'standard';

  const category = ALLOWED_RETENTION_CATEGORIES.includes(rawCat)
    ? rawCat
    : 'standard';

  const fallbackDays = DEFAULT_RETENTION_DAYS[category] || 365;
  const rawDays = Number(retention.archiveAfterDays);
  const archiveAfterDays =
    Number.isSafeInteger(rawDays) && rawDays >= 1
      ? Math.min(rawDays, 3650)
      : fallbackDays;

  return {
    reason:
      typeof meta.reason === 'string'
        ? stripControlChars(meta.reason).slice(0, 300)
        : '',
    changes: {
      before: sanitizeDetails(changes.before ?? null),
      after: sanitizeDetails(changes.after ?? null),
      fields
    },
    context: {
      requestId:
        typeof context.requestId === 'string'
          ? stripControlChars(context.requestId).slice(0, 120)
          : '',
      route:
        typeof context.route === 'string'
          ? stripControlChars(context.route).slice(0, 200)
          : '',
      method:
        typeof context.method === 'string'
          ? stripControlChars(context.method).toUpperCase().slice(0, 16)
          : '',
      client: {
        platform:
          typeof client.platform === 'string'
            ? stripControlChars(client.platform).slice(0, 50)
            : '',
        appVersion:
          typeof client.appVersion === 'string'
            ? stripControlChars(client.appVersion).slice(0, 30)
            : '',
        deviceId:
          typeof client.deviceId === 'string'
            ? stripControlChars(client.deviceId).slice(0, 120)
            : ''
      }
    },
    extra: {
      tags,
      details: isPlainObject(extra.details)
        ? sanitizeDetails(extra.details)
        : {}
    },
    retention: {
      category,
      archiveAfterDays
    }
  };
}

/**
 * Builds a clean, validated, and redacted AuditLog payload for backend submission.
 */
export function buildAuditLogPayload(payload = {}) {
  const actorRole = ALLOWED_ACTOR_ROLES.includes(payload.actorRole)
    ? payload.actorRole
    : payload.actorId
      ? 'Creator'
      : 'System';

  const actorId =
    actorRole === 'System'
      ? (payload.actorId || '').trim() || 'SYSTEM'
      : (payload.actorId || '').trim();

  const action = normalizeAction(payload.action || '');
  const targetModel = ALLOWED_TARGET_MODELS.includes(payload.targetModel)
    ? payload.targetModel
    : 'System';

  const targetId =
    targetModel === 'System' ? null : (payload.targetId || '').trim() || null;

  const metadata = isPlainObject(payload.metadata)
    ? normalizeAuditMetadata(payload.metadata)
    : normalizeAuditMetadata({
        reason: payload.reason || '',
        changes: payload.changes || {},
        context: payload.context || {},
        extra: {
          tags: payload.tags || [],
          details: payload.details || {}
        },
        retention: payload.retention || {}
      });

  const errors = [];
  if (!action || !ACTION_PATTERN.test(action)) {
    errors.push(
      'Valid audit action (2-100 chars, A-Z, 0-9, _, ., -) is required.'
    );
  }
  if (actorRole !== 'System' && !actorId) {
    errors.push('actorId is required for non-system audit events.');
  }
  if (targetModel !== 'System' && !targetId) {
    errors.push('targetId is required when targetModel is not System.');
  }

  return {
    valid: errors.length === 0,
    errors,
    data: {
      tenantId: normalizeTenantId(payload.tenantId),
      creatorId: payload.creatorId || null,
      actorId,
      actorModel: inferActorModel(actorRole, payload.actorModel),
      actorRole,
      action,
      targetModel,
      targetId,
      ipAddress: stripControlChars(payload.ipAddress || '').slice(0, 64),
      userAgent: stripControlChars(payload.userAgent || '').slice(0, 500),
      metadata
    }
  };
}
