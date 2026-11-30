/**
 * Frontend Admin API Client, RBAC Guard & Domain Formatters
 * Synced with Flutter Admin Portal & Backend Admin Endpoints
 */

const DEFAULT_API_URL =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL) ||
  'http://localhost:5000';

const DEFAULT_TENANT_ID =
  (typeof import.meta !== 'undefined' &&
    import.meta.env?.VITE_DEFAULT_TENANT_ID) ||
  'default-tenant';

export const AdminCapability = {
  VIEW_DASHBOARD: 'viewDashboard',
  MANAGE_PRODUCTS: 'manageProducts',
  DELETE_PRODUCTS: 'deleteProducts',
  VIEW_ORDERS: 'viewOrders',
  UPDATE_ORDERS: 'updateOrders',
  CANCEL_ORDERS: 'cancelOrders',
  VIEW_CUSTOMERS: 'viewCustomers',
  UPDATE_CUSTOMER_STATUS: 'updateCustomerStatus',
  VIEW_CREATORS: 'viewCreators',
  VERIFY_CREATOR: 'verifyCreator',
  TOGGLE_CREATOR_STATUS: 'toggleCreatorStatus',
  SETTLE_CREATOR_PAYOUT: 'settleCreatorPayout',
  VIEW_AUDIT_LOGS: 'viewAuditLogs',
  MANAGE_PLATFORM_SETTINGS: 'managePlatformSettings'
};

const SUPER_ADMIN_ONLY = new Set([
  AdminCapability.UPDATE_CUSTOMER_STATUS,
  AdminCapability.VIEW_CREATORS,
  AdminCapability.VERIFY_CREATOR,
  AdminCapability.TOGGLE_CREATOR_STATUS,
  AdminCapability.SETTLE_CREATOR_PAYOUT,
  AdminCapability.MANAGE_PLATFORM_SETTINGS
]);

const ADMIN_ALLOWED = new Set([
  AdminCapability.VIEW_DASHBOARD,
  AdminCapability.MANAGE_PRODUCTS,
  AdminCapability.DELETE_PRODUCTS,
  AdminCapability.VIEW_ORDERS,
  AdminCapability.UPDATE_ORDERS,
  AdminCapability.CANCEL_ORDERS,
  AdminCapability.VIEW_CUSTOMERS,
  AdminCapability.VIEW_AUDIT_LOGS
]);

export function normalizeTenantId(rawTenantId) {
  const source =
    rawTenantId !== undefined &&
    rawTenantId !== null &&
    String(rawTenantId).trim()
      ? String(rawTenantId)
      : String(DEFAULT_TENANT_ID);

  const cleaned = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64);

  return cleaned || 'default-tenant';
}

export function normalizeAdminRole(rawRole) {
  const value = String(rawRole || '').trim();
  if (!value) return '';
  const compact = value.replace(/[\s_-]+/g, '').toLowerCase();
  if (compact === 'superadmin') return 'SuperAdmin';
  if (compact === 'admin') return 'Admin';
  return '';
}

export const AdminRoleGuard = {
  can(role, capability) {
    const normalized = normalizeAdminRole(role);
    if (!normalized) return false;
    if (normalized === 'SuperAdmin') {
      return SUPER_ADMIN_ONLY.has(capability) || ADMIN_ALLOWED.has(capability);
    }
    return ADMIN_ALLOWED.has(capability);
  },

  denialMessage(capability) {
    switch (capability) {
      case AdminCapability.VERIFY_CREATOR:
        return 'Only SuperAdmin can verify creators.';
      case AdminCapability.TOGGLE_CREATOR_STATUS:
        return 'Only SuperAdmin can change creator account status.';
      case AdminCapability.SETTLE_CREATOR_PAYOUT:
        return 'Only SuperAdmin can settle creator payouts.';
      case AdminCapability.MANAGE_PLATFORM_SETTINGS:
        return 'Only SuperAdmin can update platform commission and delivery settings.';
      case AdminCapability.UPDATE_CUSTOMER_STATUS:
        return 'Only SuperAdmin can suspend, ban, or restore customer accounts.';
      default:
        return 'Insufficient role permissions for this action.';
    }
  }
};

export const OrderWorkflowRules = {
  nextStatusByCurrent: {
    Pending: 'Confirmed',
    Confirmed: 'Dispatched',
    Dispatched: 'Shipped',
    Shipped: 'Delivered'
  },
  selectableCurrentStatuses: ['Pending', 'Confirmed', 'Dispatched', 'Shipped'],
  nextStatusFor(currentStatus) {
    return this.nextStatusByCurrent[currentStatus] || 'Confirmed';
  },
  requiresCodCollection(targetStatus) {
    return targetStatus === 'Delivered';
  }
};

export const OrderCancellationRules = {
  knownStages: ['Pending', 'Confirmed', 'Dispatched', 'Shipped', 'Delivered'],
  cancellableStages: ['Pending', 'Confirmed'],
  canCancelStage(stage) {
    return this.cancellableStages.includes(stage);
  }
};

export function formatPaisaAsPkr(amount) {
  let paisa = 0;
  if (typeof amount === 'number' && Number.isFinite(amount)) {
    paisa = Math.trunc(amount);
  } else if (amount !== null && amount !== undefined) {
    paisa = parseInt(String(amount).trim(), 10) || 0;
  }
  const negative = paisa < 0;
  const abs = Math.abs(paisa);
  const rupees = Math.trunc(abs / 100);
  const rem = String(abs % 100).padStart(2, '0');
  const grouped = String(rupees).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `Rs. ${negative ? '-' : ''}${grouped}.${rem}`;
}

export function priceRupeesToPaisa(input) {
  const trimmed = String(input || '').trim();
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(trimmed)) return null;
  const [rupeePart, paisaPart = ''] = trimmed.split('.');
  const rupees = parseInt(rupeePart, 10);
  const paisa = parseInt(paisaPart.padEnd(2, '0'), 10);
  if (!Number.isSafeInteger(rupees) || !Number.isSafeInteger(paisa)) return null;
  const total = rupees * 100 + paisa;
  return Number.isSafeInteger(total) ? total : null;
}

export function formatBpsAsPercent(bps) {
  const num = Number(bps);
  if (!Number.isFinite(num)) return '0.00%';
  return `${(num / 100).toFixed(2)}%`;
}

export function formatDateTime(raw) {
  if (!raw) return '—';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return String(raw);
  return parsed.toLocaleString();
}

export class ApiException extends Error {
  constructor(message, { statusCode = null, isUnauthorized = false } = {}) {
    super(message);
    this.name = 'ApiException';
    this.statusCode = statusCode;
    this.isUnauthorized = isUnauthorized;
  }
}

function buildEndpointUrl(path, queryParameters) {
  const base = String(DEFAULT_API_URL || 'http://localhost:5000').replace(
    /\/+$/,
    ''
  );
  const cleanPath = String(path || '/').startsWith('/') ? path : `/${path}`;
  const url = new URL(`${base}${cleanPath}`);

  if (queryParameters && typeof queryParameters === 'object') {
    Object.entries(queryParameters).forEach(([k, v]) => {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        url.searchParams.set(k, String(v).trim());
      }
    });
  }
  return url.toString();
}

let inflightRefreshPromise = null;

async function refreshOnce(onRefreshSession) {
  if (typeof onRefreshSession !== 'function') return null;
  if (inflightRefreshPromise) return inflightRefreshPromise;

  inflightRefreshPromise = (async () => {
    try {
      return await onRefreshSession();
    } catch {
      return null;
    } finally {
      inflightRefreshPromise = null;
    }
  })();

  return inflightRefreshPromise;
}

async function decodeJsonSafe(response) {
  const text = await response.text();
  if (!text || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw new ApiException('Server returned an invalid JSON response.', {
      statusCode: response.status
    });
  }
}

export async function adminRequest(
  method,
  path,
  {
    token = '',
    tenantId = DEFAULT_TENANT_ID,
    queryParameters = null,
    body = null,
    onRefreshSession = null,
    allowRefresh = true,
    timeoutMs = 20000
  } = {}
) {
  const sendWithToken = async (activeToken) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers = {
      Accept: 'application/json',
      'x-tenant-id': normalizeTenantId(tenantId)
    };

    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (activeToken && String(activeToken).trim()) {
      headers.Authorization = `Bearer ${String(activeToken).trim()}`;
    }

    try {
      const response = await fetch(buildEndpointUrl(path, queryParameters), {
        method,
        headers,
        body:
          body !== null && body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });
      return response;
    } finally {
      clearTimeout(timer);
    }
  };

  let response = await sendWithToken(token);

  if (
    allowRefresh &&
    response.status === 401 &&
    token &&
    String(token).trim() &&
    typeof onRefreshSession === 'function'
  ) {
    const refreshed = await refreshOnce(onRefreshSession);
    if (refreshed && refreshed.token) {
      response = await sendWithToken(refreshed.token);
    }
  }

  const decoded = await decodeJsonSafe(response);

  if (!response.ok) {
    const msg = (
      decoded.error ||
      decoded.message ||
      `Request failed (${response.status})`
    ).toString();
    throw new ApiException(msg, {
      statusCode: response.status,
      isUnauthorized: response.status === 401 || response.status === 403
    });
  }

  return decoded;
}

export const AdminApi = {
  get: (path, opts) => adminRequest('GET', path, opts),
  post: (path, opts) => adminRequest('POST', path, opts),
  patch: (path, opts) => adminRequest('PATCH', path, opts),
  delete: (path, opts) => adminRequest('DELETE', path, opts)
};
