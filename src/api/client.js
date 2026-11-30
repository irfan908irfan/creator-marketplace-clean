const API_BASE =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL) ||
  'http://localhost:5000';

const STORAGE_KEYS = {
  customerToken: 'saas_customer_token',
  staffToken: 'saas_staff_token',
  staffRole: 'saas_staff_role'
};

export const authStorage = {
  getCustomerToken: () => localStorage.getItem(STORAGE_KEYS.customerToken) || '',
  setCustomerToken: (t) =>
    t
      ? localStorage.setItem(STORAGE_KEYS.customerToken, t)
      : localStorage.removeItem(STORAGE_KEYS.customerToken),

  getStaffToken: () => localStorage.getItem(STORAGE_KEYS.staffToken) || '',
  setStaffToken: (t, role = '') => {
    if (t) {
      localStorage.setItem(STORAGE_KEYS.staffToken, t);
      if (role) localStorage.setItem(STORAGE_KEYS.staffRole, role);
    } else {
      localStorage.removeItem(STORAGE_KEYS.staffToken);
      localStorage.removeItem(STORAGE_KEYS.staffRole);
    }
  },
  getStaffRole: () => localStorage.getItem(STORAGE_KEYS.staffRole) || '',

  clearAll: () => {
    localStorage.removeItem(STORAGE_KEYS.customerToken);
    localStorage.removeItem(STORAGE_KEYS.staffToken);
    localStorage.removeItem(STORAGE_KEYS.staffRole);
  }
};

export async function apiRequest(
  path,
  { method = 'GET', body, token = '', headers = {}, timeoutMs = 12000 } = {}
) {
  const reqHeaders = {
    'Content-Type': 'application/json',
    ...headers
  };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: reqHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'include',
      signal: controller.signal
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(
        data.error || data.message || `Request failed (${res.status})`
      );
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') {
      throw new Error('Request timed out. Please check your connection.');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  // Health & Public Storefront
  health: () => apiRequest('/health'),
  getStoreBySlug: (slug, page = 1, limit = 20, category = '') =>
    apiRequest(
      `/api/store/${encodeURIComponent(slug)}?page=${page}&limit=${limit}${
        category ? `&category=${encodeURIComponent(category)}` : ''
      }`
    ),
  getProducts: ({ page = 1, limit = 20, creatorId = '', category = '' } = {}) => {
    const params = new URLSearchParams({ page, limit });
    if (creatorId) params.set('creatorId', creatorId);
    if (category) params.set('category', category);
    return apiRequest(`/api/products?${params.toString()}`);
  },
  getProductReviews: (productId, page = 1, limit = 10) =>
    apiRequest(`/api/products/${productId}/reviews?page=${page}&limit=${limit}`),
  getSubscriptionPlans: () => apiRequest('/api/subscription/plans'),

  // Auth & Password Reset
  customerSignup: (payload) =>
    apiRequest('/api/customer/signup', { method: 'POST', body: payload }),
  customerLogin: (payload) =>
    apiRequest('/api/customer/login', { method: 'POST', body: payload }),
  customerLogout: (token) =>
    apiRequest('/api/customer/logout', { method: 'POST', token }),

  creatorSignup: (payload) =>
    apiRequest('/api/creator/signup', { method: 'POST', body: payload }),
  creatorLogin: (payload) =>
    apiRequest('/api/creator/login', { method: 'POST', body: payload }),
  adminLogin: (payload) =>
    apiRequest('/api/admin/login', { method: 'POST', body: payload }),
  staffLogout: (token) =>
    apiRequest('/api/auth/logout', { method: 'POST', token }),

  forgotPassword: (payload) =>
    apiRequest('/api/auth/forgot-password', { method: 'POST', body: payload }),
  resetPassword: (payload) =>
    apiRequest('/api/auth/reset-password', { method: 'POST', body: payload }),

  // Customer Profile, Addresses, Coupons, Orders & Reviews
  updateCustomerProfile: (token, payload) =>
    apiRequest('/api/customer/profile', { method: 'PATCH', token, body: payload }),
  getAddresses: (token) => apiRequest('/api/customer/addresses', { token }),
  addAddress: (token, payload) =>
    apiRequest('/api/customer/addresses', { method: 'POST', token, body: payload }),
  updateAddress: (token, addressId, payload) =>
    apiRequest(`/api/customer/addresses/${addressId}`, {
      method: 'PATCH',
      token,
      body: payload
    }),
  deleteAddress: (token, addressId) =>
    apiRequest(`/api/customer/addresses/${addressId}`, {
      method: 'DELETE',
      token
    }),

  verifyCoupon: (token, payload) =>
    apiRequest('/api/coupons/verify', { method: 'POST', token, body: payload }),
  createOrder: (token, payload) =>
    apiRequest('/api/orders', { method: 'POST', token, body: payload }),
  getMyOrders: (token, page = 1, limit = 20, checkoutGroupId = '') =>
    apiRequest(
      `/api/orders/my?page=${page}&limit=${limit}${
        checkoutGroupId ? `&checkoutGroupId=${encodeURIComponent(checkoutGroupId)}` : ''
      }`,
      { token }
    ),
  trackOrder: (token, orderId) =>
    apiRequest(`/api/orders/${orderId}/track`, { token }),
  getOrderById: (token, orderId) => apiRequest(`/api/orders/${orderId}`, { token }),
  cancelOrder: (token, orderId, cancellationReason = '') =>
    apiRequest(`/api/orders/${orderId}/cancel`, {
      method: 'POST',
      token,
      body: { cancellationReason }
    }),
  submitProductReview: (token, productId, payload) =>
    apiRequest(`/api/products/${productId}/reviews`, {
      method: 'POST',
      token,
      body: payload
    }),

  // Creator Products, Subscription & Payouts
  createProduct: (token, payload) =>
    apiRequest('/api/products', { method: 'POST', token, body: payload }),
  updateProduct: (token, productId, payload) =>
    apiRequest(`/api/products/${productId}`, {
      method: 'PATCH',
      token,
      body: payload
    }),
  deleteProduct: (token, productId) =>
    apiRequest(`/api/products/${productId}`, { method: 'DELETE', token }),

  getMySubscription: (token) =>
    apiRequest('/api/creator/subscription', { token }),
  subscribePlan: (token, payload) =>
    apiRequest('/api/creator/subscription/subscribe', {
      method: 'POST',
      token,
      body: payload
    }),

  updatePayoutMethod: (token, payload) =>
    apiRequest('/api/creator/payout-method', {
      method: 'PUT',
      token,
      body: payload
    }),
  requestPayout: (token, amount) =>
    apiRequest('/api/creator/payouts', {
      method: 'POST',
      token,
      body: { amount }
    }),
  getMyPayouts: (token, page = 1, limit = 20, status = '') =>
    apiRequest(
      `/api/creator/payouts?page=${page}&limit=${limit}${
        status ? `&status=${encodeURIComponent(status)}` : ''
      }`,
      { token }
    ),

  getCreatorOrders: (token, paramsObj = {}) => {
    const q = new URLSearchParams(paramsObj).toString();
    return apiRequest(`/api/creator/orders${q ? `?${q}` : ''}`, { token });
  },
  updateCreatorOrderStatus: (token, orderId, payload) =>
    apiRequest(`/api/creator/orders/${orderId}/status`, {
      method: 'PATCH',
      token,
      body: payload
    }),

  // Admin & SuperAdmin Controls
  getAdminStats: (token, startDate = '', endDate = '') => {
    const params = new URLSearchParams();
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    const qs = params.toString();
    return apiRequest(`/api/admin/dashboard-stats${qs ? `?${qs}` : ''}`, {
      token
    });
  },
  updateAdminOrderStatus: (token, orderId, payload) =>
    apiRequest(`/api/admin/orders/${orderId}/status`, {
      method: 'PATCH',
      token,
      body: payload
    }),
  getAdminPayouts: (token, page = 1, limit = 20, status = '', creatorId = '') => {
    const params = new URLSearchParams({ page, limit });
    if (status) params.set('status', status);
    if (creatorId) params.set('creatorId', creatorId);
    return apiRequest(`/api/admin/payouts?${params.toString()}`, { token });
  },
  decidePayout: (token, payoutId, payload) =>
    apiRequest(`/api/admin/payouts/${payoutId}`, {
      method: 'PATCH',
      token,
      body: payload
    }),
  refundOrder: (token, orderId, payload) =>
    apiRequest(`/api/orders/${orderId}/refund`, {
      method: 'POST',
      token,
      body: payload
    }),

  // SuperAdmin Exclusive Endpoints
  verifyCreator: (token, creatorId) =>
    apiRequest(`/api/admin/creators/${creatorId}/verify`, {
      method: 'PATCH',
      token
    }),
  setCreatorSubscription: (token, creatorId, payload) =>
    apiRequest(`/api/admin/creators/${creatorId}/subscription`, {
      method: 'PATCH',
      token,
      body: payload
    }),
  createAdmin: (token, payload) =>
    apiRequest('/api/superadmin/admins', { method: 'POST', token, body: payload }),
  changeUserRole: (token, userId, role) =>
    apiRequest(`/api/superadmin/users/${userId}/role`, {
      method: 'PATCH',
      token,
      body: { role }
    }),
  removeAdmin: (token, adminId) =>
    apiRequest(`/api/superadmin/admins/${adminId}`, {
      method: 'DELETE',
      token
    }),
  setUserBlockStatus: (token, userId, payload) =>
    apiRequest(`/api/superadmin/users/${userId}/block-status`, {
      method: 'PATCH',
      token,
      body: payload
    }),
  adjustLedger: (token, payload) =>
    apiRequest('/api/superadmin/ledger/adjust', {
      method: 'POST',
      token,
      body: payload
    }),
  recoverOrder: (token, orderId, payload) =>
    apiRequest(`/api/superadmin/orders/${orderId}/recover`, {
      method: 'POST',
      token,
      body: payload
    }),
  getAuditLogs: (token, paramsObj = {}) => {
    const clean = Object.fromEntries(
      Object.entries(paramsObj).filter(([, v]) => v !== '' && v != null)
    );
    const qs = new URLSearchParams(clean).toString();
    return apiRequest(`/api/admin/audit-logs${qs ? `?${qs}` : ''}`, { token });
  }
};
