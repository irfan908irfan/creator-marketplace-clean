'use strict';

const mongoose = require('mongoose');

// --------------------------------------------------
// 1. Constants & Validation Rules
// --------------------------------------------------

const DEFAULT_TENANT_ID = 'default-tenant';

const ALLOWED_ACTOR_MODELS = ['Creator', 'Customer', 'SystemActor'];
const ALLOWED_ACTOR_ROLES = ['Creator', 'Admin', 'SuperAdmin', 'Customer', 'System'];
const ALLOWED_TARGET_MODELS = ['Creator', 'Customer', 'Order', 'Product', 'Coupon', 'System'];
const ALLOWED_RETENTION_CATEGORIES = ['standard', 'financial', 'security', 'compliance', 'critical'];

const ACTION_PATTERN = /^(?:[A-Z0-9]{2}|[A-Z0-9][A-Z0-9_.-]{0,98}[A-Z0-9])$/;

const MAX_TAG_LENGTH = 50;
const MAX_TAGS = 20;
const MAX_FIELDS_CHANGED = 100;
const MAX_DETAILS_DEPTH = 10;
const MAX_KEYS_PER_OBJECT = 250;
const MAX_ARRAY_ITEMS = 200;
const MAX_STRING_LENGTH = 1000;

const REDACTED_KEYS = new Set([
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

const MUTATING_QUERY_OPS = [
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete'
];

// --------------------------------------------------
// 2. Helpers: Sanitization & Normalization
// --------------------------------------------------

function isPlainObject(value) {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function stripControlChars(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

function normalizeTenantId(value) {
  if (value === null || value === undefined || typeof value !== 'string') {
    return DEFAULT_TENANT_ID;
  }
  const cleaned = stripControlChars(value)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);

  return cleaned || DEFAULT_TENANT_ID;
}

function normalizeAction(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return stripControlChars(value)
    .toUpperCase()
    .replace(/\s+/g, '_')
    .replace(/[^A-Z0-9_.-]/g, '')
    .replace(/_{2,}/g, '_')
    .replace(/^[_.-]+|[_.-]+$/g, '')
    .slice(0, 100);
}

function sanitizeAuditTag(value) {
  if (typeof value !== 'string') {
    return '';
  }
  return stripControlChars(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_TAG_LENGTH);
}

function isSensitiveKey(key) {
  if (typeof key !== 'string') {
    return false;
  }
  const lower = key.toLowerCase();
  if (REDACTED_KEYS.has(lower)) {
    return true;
  }
  return /(?:password|passwd|token|secret|authorization|cookie|api.?key|access.?key|private.?key|refresh|credential|card.?number|cvv|security.?code)/i.test(
    lower
  );
}

function sanitizeDetails(input, depth = 0, seen = new WeakSet()) {
  if (input === null || input === undefined) {
    return null;
  }

  if (typeof input === 'string') {
    return stripControlChars(input).slice(0, MAX_STRING_LENGTH);
  }

  if (typeof input === 'number' || typeof input === 'boolean') {
    return input;
  }

  if (typeof input === 'bigint') {
    return input.toString();
  }

  if (typeof input === 'function') {
    return '[FunctionOmitted]';
  }

  if (typeof input === 'symbol') {
    return '[SymbolOmitted]';
  }

  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? null : input.toISOString();
  }

  if (input instanceof mongoose.Types.ObjectId) {
    return input.toString();
  }

  if (Buffer.isBuffer(input)) {
    return '[BinaryDataOmitted]';
  }

  if (depth >= MAX_DETAILS_DEPTH) {
    return { _truncatedAtDepth: MAX_DETAILS_DEPTH };
  }

  if (typeof input !== 'object') {
    return '[UnsupportedValue]';
  }

  if (seen.has(input)) {
    return '[CircularReference]';
  }

  seen.add(input);

  if (Array.isArray(input)) {
    const sliced = input
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => sanitizeDetails(item, depth + 1, seen));

    if (input.length > MAX_ARRAY_ITEMS) {
      sliced.push({
        _truncatedArrayItems: input.length - MAX_ARRAY_ITEMS
      });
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

function normalizeCreatorScope(doc) {
  if (doc.creatorId && mongoose.Types.ObjectId.isValid(doc.creatorId)) {
    return;
  }

  if (
    doc.targetModel === 'Creator' &&
    doc.targetId &&
    mongoose.Types.ObjectId.isValid(doc.targetId)
  ) {
    doc.creatorId = doc.targetId;
    return;
  }

  if (
    doc.actorRole === 'Creator' &&
    doc.actorId &&
    mongoose.Types.ObjectId.isValid(doc.actorId)
  ) {
    doc.creatorId = doc.actorId;
    return;
  }

  doc.creatorId = null;
}

function normalizeActorFields(doc) {
  if (doc.actorRole === 'System' || doc.actorId === 'SYSTEM') {
    doc.actorRole = 'System';
    doc.actorId = doc.actorId || 'SYSTEM';
    doc.actorModel = 'SystemActor';
    return;
  }

  if (!doc.actorId) {
    throw new Error('actorId is required for non-system audit events.');
  }

  if (doc.actorRole === 'Customer') {
    doc.actorModel = 'Customer';
    return;
  }

  if (
    doc.actorRole === 'Creator' ||
    doc.actorRole === 'Admin' ||
    doc.actorRole === 'SuperAdmin'
  ) {
    doc.actorModel = 'Creator';
    return;
  }

  throw new Error('Invalid audit actor role.');
}

function normalizeMetadata(doc) {
  if (!isPlainObject(doc.metadata)) {
    doc.metadata = {};
  }

  const metadata = doc.metadata;

  metadata.reason =
    typeof metadata.reason === 'string'
      ? stripControlChars(metadata.reason).slice(0, 300)
      : '';

  if (!isPlainObject(metadata.changes)) {
    metadata.changes = {};
  }

  metadata.changes.before = Object.prototype.hasOwnProperty.call(metadata.changes, 'before')
    ? sanitizeDetails(metadata.changes.before)
    : null;

  metadata.changes.after = Object.prototype.hasOwnProperty.call(metadata.changes, 'after')
    ? sanitizeDetails(metadata.changes.after)
    : null;

  if (!Array.isArray(metadata.changes.fields)) {
    metadata.changes.fields = [];
  } else {
    if (metadata.changes.fields.length > MAX_FIELDS_CHANGED) {
      throw new Error(`Maximum ${MAX_FIELDS_CHANGED} changed fields allowed per audit log.`);
    }

    metadata.changes.fields = metadata.changes.fields.map((entry) => {
      const safeEntry = isPlainObject(entry) ? entry : {};
      return {
        field:
          typeof safeEntry.field === 'string'
            ? stripControlChars(safeEntry.field).slice(0, 120)
            : '',
        oldValue: Object.prototype.hasOwnProperty.call(safeEntry, 'oldValue')
          ? sanitizeDetails(safeEntry.oldValue)
          : null,
        newValue: Object.prototype.hasOwnProperty.call(safeEntry, 'newValue')
          ? sanitizeDetails(safeEntry.newValue)
          : null
      };
    });
  }

  if (!isPlainObject(metadata.context)) {
    metadata.context = {};
  }

  metadata.context.requestId =
    typeof metadata.context.requestId === 'string'
      ? stripControlChars(metadata.context.requestId).slice(0, 120)
      : '';

  metadata.context.route =
    typeof metadata.context.route === 'string'
      ? stripControlChars(metadata.context.route).slice(0, 200)
      : '';

  metadata.context.method =
    typeof metadata.context.method === 'string'
      ? stripControlChars(metadata.context.method).toUpperCase().slice(0, 16)
      : '';

  if (!isPlainObject(metadata.context.client)) {
    metadata.context.client = {};
  }

  metadata.context.client.platform =
    typeof metadata.context.client.platform === 'string'
      ? stripControlChars(metadata.context.client.platform).slice(0, 50)
      : '';

  metadata.context.client.appVersion =
    typeof metadata.context.client.appVersion === 'string'
      ? stripControlChars(metadata.context.client.appVersion).slice(0, 30)
      : '';

  metadata.context.client.deviceId =
    typeof metadata.context.client.deviceId === 'string'
      ? stripControlChars(metadata.context.client.deviceId).slice(0, 120)
      : '';

  if (!isPlainObject(metadata.extra)) {
    metadata.extra = {};
  }

  if (!Array.isArray(metadata.extra.tags)) {
    metadata.extra.tags = [];
  } else {
    const cleanedTags = metadata.extra.tags
      .map(sanitizeAuditTag)
      .filter(Boolean);
    metadata.extra.tags = [...new Set(cleanedTags)].slice(0, MAX_TAGS);
  }

  metadata.extra.details = isPlainObject(metadata.extra.details)
    ? sanitizeDetails(metadata.extra.details)
    : {};

  if (!isPlainObject(metadata.retention)) {
    metadata.retention = {};
  }

  const rawCategory =
    typeof metadata.retention.category === 'string'
      ? stripControlChars(metadata.retention.category).toLowerCase()
      : 'standard';

  metadata.retention.category = ALLOWED_RETENTION_CATEGORIES.includes(rawCategory)
    ? rawCategory
    : 'standard';

  const rawArchiveDays = metadata.retention.archiveAfterDays;
  metadata.retention.archiveAfterDays =
    typeof rawArchiveDays === 'number' &&
    Number.isSafeInteger(rawArchiveDays) &&
    rawArchiveDays >= 1
      ? Math.min(rawArchiveDays, 3650)
      : 365;
}

function preventAuditMutation() {
  throw new Error(
    'AuditLog records are immutable and cannot be modified or deleted.'
  );
}

// --------------------------------------------------
// 3. Nested Metadata Sub-Schemas
// --------------------------------------------------

const auditChangeEntrySchema = new mongoose.Schema(
  {
    field: {
      type: String,
      trim: true,
      maxlength: 120,
      set: stripControlChars,
      default: ''
    },
    oldValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
    newValue: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    }
  },
  { _id: false, strict: 'throw' }
);

const auditClientContextSchema = new mongoose.Schema(
  {
    platform: {
      type: String,
      trim: true,
      maxlength: 50,
      set: stripControlChars,
      default: ''
    },
    appVersion: {
      type: String,
      trim: true,
      maxlength: 30,
      set: stripControlChars,
      default: ''
    },
    deviceId: {
      type: String,
      trim: true,
      maxlength: 120,
      set: stripControlChars,
      default: ''
    }
  },
  { _id: false, strict: 'throw' }
);

const auditRequestContextSchema = new mongoose.Schema(
  {
    requestId: {
      type: String,
      trim: true,
      maxlength: 120,
      set: stripControlChars,
      default: ''
    },
    route: {
      type: String,
      trim: true,
      maxlength: 200,
      set: stripControlChars,
      default: ''
    },
    method: {
      type: String,
      trim: true,
      uppercase: true,
      maxlength: 16,
      set: (value) => stripControlChars(value).toUpperCase(),
      default: ''
    },
    client: {
      type: auditClientContextSchema,
      default: () => ({})
    }
  },
  { _id: false, strict: 'throw' }
);

const auditChangesSchema = new mongoose.Schema(
  {
    before: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
    after: {
      type: mongoose.Schema.Types.Mixed,
      default: null
    },
    fields: {
      type: [auditChangeEntrySchema],
      default: []
    }
  },
  { _id: false, strict: 'throw' }
);

const auditRetentionSchema = new mongoose.Schema(
  {
    category: {
      type: String,
      trim: true,
      lowercase: true,
      enum: ALLOWED_RETENTION_CATEGORIES,
      default: 'standard'
    },
    archiveAfterDays: {
      type: Number,
      min: 1,
      max: 3650,
      default: 365,
      validate: {
        validator: Number.isSafeInteger,
        message: 'Retention days must be a safe integer.'
      }
    }
  },
  { _id: false, strict: 'throw' }
);

const auditExtraSchema = new mongoose.Schema(
  {
    tags: {
      type: [
        {
          type: String,
          trim: true,
          maxlength: MAX_TAG_LENGTH,
          set: sanitizeAuditTag
        }
      ],
      default: []
    },
    details: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    }
  },
  { _id: false, strict: 'throw' }
);

const auditLogMetadataSchema = new mongoose.Schema(
  {
    reason: {
      type: String,
      trim: true,
      maxlength: 300,
      set: stripControlChars,
      default: ''
    },
    changes: {
      type: auditChangesSchema,
      default: () => ({})
    },
    context: {
      type: auditRequestContextSchema,
      default: () => ({})
    },
    extra: {
      type: auditExtraSchema,
      default: () => ({})
    },
    retention: {
      type: auditRetentionSchema,
      default: () => ({})
    }
  },
  { _id: false, strict: 'throw' }
);

// --------------------------------------------------
// 4. Main AuditLog Schema
// --------------------------------------------------

const auditLogSchema = new mongoose.Schema(
  {
    tenantId: {
      type: String,
      required: true,
      default: DEFAULT_TENANT_ID,
      trim: true,
      minlength: 1,
      maxlength: 64,
      set: normalizeTenantId,
      index: true
    },
    creatorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Creator',
      default: null
    },
    actorId: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
      required: function () {
        return this.actorRole !== 'System';
      }
    },
    actorModel: {
      type: String,
      enum: ALLOWED_ACTOR_MODELS,
      default: function () {
        if (this.actorRole === 'Customer') return 'Customer';
        if (this.actorRole === 'System') return 'SystemActor';
        return 'Creator';
      }
    },
    actorRole: {
      type: String,
      required: true,
      trim: true,
      enum: ALLOWED_ACTOR_ROLES,
      default: 'Creator'
    },
    action: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      minlength: 2,
      maxlength: 100,
      set: normalizeAction,
      match: [ACTION_PATTERN, 'Invalid audit action format.']
    },
    targetModel: {
      type: String,
      required: true,
      enum: ALLOWED_TARGET_MODELS
    },
    targetId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      required: function () {
        return this.targetModel !== 'System';
      }
    },
    ipAddress: {
      type: String,
      trim: true,
      maxlength: 64,
      set: stripControlChars,
      default: ''
    },
    userAgent: {
      type: String,
      trim: true,
      maxlength: 500,
      set: stripControlChars,
      default: ''
    },
    metadata: {
      type: auditLogMetadataSchema,
      default: () => ({})
    }
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    strict: 'throw'
  }
);

// --------------------------------------------------
// 5. Hooks & Immutability Guards
// --------------------------------------------------

auditLogSchema.pre('validate', async function () {
  this.tenantId = normalizeTenantId(this.tenantId);
  normalizeActorFields(this);
  normalizeCreatorScope(this);

  if (this.action) {
    this.action = normalizeAction(this.action);
  }
  if (this.ipAddress) {
    this.ipAddress = stripControlChars(this.ipAddress);
  }
  if (this.userAgent) {
    this.userAgent = stripControlChars(this.userAgent);
  }

  normalizeMetadata(this);
});

auditLogSchema.pre(MUTATING_QUERY_OPS, preventAuditMutation);

auditLogSchema.pre(
  'deleteOne',
  { document: true, query: false },
  preventAuditMutation
);

auditLogSchema.pre('bulkWrite', preventAuditMutation);

auditLogSchema.pre('aggregate', function () {
  const pipeline = this.pipeline() || [];
  const mutatingStage = pipeline.find(
    (stage) =>
      stage &&
      (Object.prototype.hasOwnProperty.call(stage, '$out') ||
        Object.prototype.hasOwnProperty.call(stage, '$merge'))
  );
  if (mutatingStage) {
    throw new Error('AuditLog cannot be mutated via $out or $merge aggregation stages.');
  }
});

// --------------------------------------------------
// 6. Indexes
// --------------------------------------------------

auditLogSchema.index({ tenantId: 1, creatorId: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, actorId: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, targetModel: 1, targetId: 1, createdAt: -1 });
auditLogSchema.index({ tenantId: 1, action: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

// --------------------------------------------------
// 7. Model & Transactional Helper
// --------------------------------------------------

const AuditLog =
  mongoose.models.AuditLog ||
  mongoose.model('AuditLog', auditLogSchema);

async function recordAuditLog(payload = {}, options = {}) {
  const { session = null } = options || {};

  const doc = {
    tenantId: normalizeTenantId(payload.tenantId),
    creatorId: payload.creatorId || null,
    actorId: payload.actorId !== undefined ? payload.actorId : 'SYSTEM',
    actorModel: payload.actorModel,
    actorRole: payload.actorRole || (payload.actorId ? 'Creator' : 'System'),
    action: payload.action,
    targetModel: payload.targetModel,
    targetId: payload.targetId !== undefined ? payload.targetId : null,
    ipAddress: payload.ipAddress || '',
    userAgent: payload.userAgent || '',
    metadata: isPlainObject(payload.metadata)
      ? payload.metadata
      : {
          reason: payload.reason || '',
          changes: payload.changes || {},
          context: payload.context || {},
          extra: {
            tags: payload.tags || [],
            details: payload.details || {}
          },
          retention: payload.retention || {}
        }
  };

  const createOptions = session ? { session } : undefined;
  const created = await AuditLog.create([doc], createOptions);
  return created[0];
}

module.exports = {
  AuditLog,
  sanitizeDetails,
  recordAuditLog
};
